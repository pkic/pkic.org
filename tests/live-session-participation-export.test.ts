import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { callApi } from "./helpers/app";
import { queryAll } from "./helpers/context";
import { sumLiveRoomActivity } from "../functions/_lib/services/live-session/participation-export";
import { createLiveRoomFixture } from "./helpers/live-session-room";

const f = createLiveRoomFixture();

function download(token = f.tokens.operator) {
  return callApi(env, `/api/v1/events/${f.eventSlug}/agenda/participation/exports`, {
    headers: { authorization: `Bearer ${token}`, origin: "https://app.test" },
  });
}

/** Rows keyed by session and person, without the header; the download holds one row for each. */
function rowsByPerson(csv: string) {
  const [header, ...rows] = csv
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(","));
  const keyed = new Map(
    rows.map((row) => [`${row[header.indexOf("Session")]}:${row[header.indexOf("User ID")]}`, row]),
  );
  expect(keyed.size).toBe(rows.length);
  const byPerson = new Map(rows.map((row) => [row[header.indexOf("User ID")], row]));
  expect(byPerson.size).toBe(rows.length);
  return { header, rows: byPerson };
}

describe("live participation download", () => {
  beforeEach(() => f.setup());

  it("counts who chatted, reacted, asked and voted in each session, and nothing they wrote", async () => {
    const author = await f.connectChat("attendee");
    const reader = await f.connectChat("secondAttendee");
    author.send({ type: "chat.send", text: "Hello from home" });
    const { message } = await reader.next("chat.message", (m) => m.message.text === "Hello from home");
    reader.send({ type: "chat.react", messageId: message.id, reaction: "thumbs_up", on: true });
    await author.next("chat.reactions");

    const operator = await f.connect({ person: "operator" });
    const asker = await f.connect({ person: "attendee" });
    const voter = await f.connect({ person: "secondAttendee" });
    asker.send({ type: "question.ask", text: "Which algorithms come first?", anonymous: false });
    const asked = await operator.next("question.changed", (m) => m.question.text === "Which algorithms come first?");
    operator.send({ type: "question.moderate", questionId: asked.question.id, status: "approved" });
    await operator.next("question.changed", (m) => m.question.status === "approved");
    voter.send({ type: "question.vote", questionId: asked.question.id, voted: true });
    await operator.next("question.changed", (m) => m.question.votes === 1);

    expect((await download(f.tokens.outsider)).status).toBe(403);
    const response = await download();
    expect(response.status).toBe(200);
    const csv = await response.text();
    expect(csv).not.toContain("Hello from home");
    expect(csv).not.toContain("Which algorithms");
    const { header, rows } = rowsByPerson(csv);
    const counts = (userId: string) =>
      ["Chat messages", "Chat reactions", "Questions", "Question votes", "Poll answers"].map(
        (name) => rows.get(userId)?.[header.indexOf(name)],
      );
    expect(rows.size).toBe(2);
    expect(counts(f.users.attendee)).toEqual(["1", "0", "1", "0", "0"]);
    expect(counts(f.users.secondAttendee)).toEqual(["0", "1", "0", "1", "0"]);
    expect(rows.get(f.users.attendee)?.[header.indexOf("Email")]).toBe("attendee@example.test");
    expect(
      await queryAll(env.DB, "SELECT action FROM audit_log WHERE action='live_session.participation.exported'"),
    ).toHaveLength(1);
  });
});

describe("summing live room activity", () => {
  const row = (occurrence_id: string | null, user_id: string, chat_messages: number) => ({
    occurrence_id,
    user_id,
    chat_messages,
    chat_reactions: 0,
    questions: 0,
    question_votes: 0,
    poll_answers: 0,
    session_ratings: 0,
  });

  it("keeps one person's chat between sessions apart per day, and sums a session across rooms", () => {
    const totals = sumLiveRoomActivity(
      [
        { day: "2026-12-01", rows: [row(null, "ada", 2), row("keynote", "ada", 1)] },
        { day: "2026-12-02", rows: [row(null, "ada", 3)] },
        { day: "", rows: [row("keynote", "ada", 4)] },
      ],
      (occurrenceId) => (occurrenceId === "keynote" ? "2026-12-01" : ""),
    );
    expect(totals.map(({ occurrence_id, day, chat_messages }) => [occurrence_id, day, chat_messages])).toEqual([
      [null, "2026-12-01", 2],
      ["keynote", "2026-12-01", 5],
      [null, "2026-12-02", 3],
    ]);
  });
});
