import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { callApi } from "./helpers/app";
import { queryAll } from "./helpers/context";
import { createLiveRoomFixture } from "./helpers/live-session-room";

const f = createLiveRoomFixture();
const AT = "2026-12-01T09:00:00.000Z";

function download(token = f.tokens.operator) {
  return callApi(env, `/api/v1/events/${f.eventSlug}/agenda/questions/exports`, {
    headers: { authorization: `Bearer ${token}`, origin: "https://app.test" },
  });
}

async function question(
  id: string,
  author: string,
  values: { anonymous?: number; status?: string; minute: number; redactedAt?: string },
) {
  await env.DB.prepare(
    `INSERT INTO event_session_questions(id,event_id,occurrence_id,author_user_id,anonymous,body,status,vote_count,asked_at,redacted_at,copied_at)
     VALUES(?,?,?,?,?,?,?,3,?,?,?)`,
  )
    .bind(
      id,
      f.eventId,
      f.occurrenceId,
      author,
      values.anonymous ?? 0,
      `Text of ${id}`,
      values.status ?? "approved",
      `2026-12-01T09:0${values.minute}:00.000Z`,
      values.redactedAt ?? null,
      AT,
    )
    .run();
}

async function answer(id: string, questionId: string, author: string) {
  await env.DB.prepare(
    `INSERT INTO event_session_question_answers(id,event_id,occurrence_id,question_id,author_user_id,body,created_at,copied_at)
     VALUES(?,?,?,?,?,?,?,?)`,
  )
    .bind(id, f.eventId, f.occurrenceId, questionId, author, `Text of ${id}`, "2026-12-01T09:08:00.000Z", AT)
    .run();
}

describe("live questions download", () => {
  beforeEach(() => f.setup());

  it("lists each question followed by its answers, and never names who asked anonymously", async () => {
    await question("q-named", f.users.attendee, { minute: 1 });
    await question("q-anonymous", f.users.secondAttendee, { anonymous: 1, status: "hidden", minute: 2 });
    await question("q-redacted", f.users.attendee, { minute: 3, redactedAt: AT });
    await answer("a-named", "q-named", f.users.speaker);
    await answer("a-own", "q-anonymous", f.users.secondAttendee);

    expect((await download(f.tokens.outsider)).status).toBe(403);
    const response = await download();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain(`${f.eventSlug}-live-questions.csv`);
    const [header, ...rows] = (await response.text()).split("\r\n").map((line) => line.split(","));
    const column = (name: string) => rows.map((row) => row[header.indexOf(name)]);
    expect(column("Text")).toEqual(["Text of q-named", "Text of a-named", "Text of q-anonymous", "Text of a-own"]);
    expect(column("Type")).toEqual(["Question", "Answer", "Question", "Answer"]);
    expect(column("Status")).toEqual(["Approved", "Shown", "Hidden", "Shown"]);
    const authors = column("Author");
    expect(authors.slice(2)).toEqual(["Anonymous", "Anonymous"]);
    expect(authors.slice(0, 2)).not.toContain("Anonymous");
    expect(column("Session").every(Boolean)).toBe(true);
    expect(
      await queryAll(env.DB, "SELECT action FROM audit_log WHERE action='live_session.questions.exported'"),
    ).toHaveLength(1);
  });
});
