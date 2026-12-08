import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { callApi } from "./helpers/app";
import { queryAll } from "./helpers/context";
import { createLiveRoomFixture } from "./helpers/live-session-room";
import { runLiveRoomAlarmDue } from "./helpers/live-room-alarm";

const f = createLiveRoomFixture();
/** A session in its last minutes, when its rating is open on schedule. */
const ENDING = { startOffsetMinutes: -57, durationMinutes: 60 };
/** A session that ended on schedule and whose rating is still open. */
const ENDED = { startOffsetMinutes: -120, durationMinutes: 60 };

const headers = () => ({
  authorization: `Bearer ${f.tokens.operator}`,
  origin: "https://app.test",
  "content-type": "application/json",
});
const load = (occurrenceId: string | null, expectedRevision: number) =>
  callApi(env, f.programPath("/program"), {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ occurrenceId, expectedRevision }),
  });
const download = (resource: string, token = f.tokens.operator) =>
  callApi(env, `/api/v1/events/${f.eventSlug}/agenda/${resource}/exports`, {
    headers: { authorization: `Bearer ${token}`, origin: "https://app.test" },
  });
const feedback = (answers: Record<string, string>) =>
  ({ type: "rating.feedback", operationId: crypto.randomUUID(), answers }) as const;
const copied = () =>
  queryAll(
    env.DB,
    "SELECT score,vote_count FROM event_session_rating_tallies WHERE event_id=? AND vote_count>0 ORDER BY score",
    [f.eventId],
  );

describe("session rating", () => {
  it("takes one changeable rating per person near the end and shows only operators the counts", async () => {
    await f.setup(ENDING);
    const operator = await f.connect({ person: "operator" });
    const attendee = await f.connect({ person: "attendee" });
    const phone = await f.connect({ person: "attendee" });
    const other = await f.connect({ person: "secondAttendee" });
    expect((await attendee.next("room.snapshot")).rating).toEqual({
      mode: "scheduled",
      asked: true,
      onProgram: false,
      leftAt: null,
      myScore: null,
      feedbackSent: false,
      results: null,
    });

    attendee.send({ type: "rating.give", score: 3 });
    expect((await attendee.next("rating.changed")).rating).toMatchObject({ myScore: 3, results: null });
    // The person's other open page learns it too, so it does not ask again.
    await phone.next("rating.changed", (message) => message.rating.myScore === 3);
    attendee.send({ type: "rating.give", score: 5 });
    other.send({ type: "rating.give", score: 4 });
    const counted = await operator.next(
      "rating.changed",
      (message) => message.rating.results?.scores[4].votes === 1 && message.rating.results.scores[3].votes === 1,
    );
    expect(counted.rating.results?.scores.map((entry) => entry.votes)).toEqual([0, 0, 0, 1, 1]);
    expect(other.received.filter((message) => message.type === "rating.changed")).toSatisfy(
      (messages: Array<{ rating: { myScore: number | null; results: unknown } }>) =>
        messages.every((message) => message.rating.myScore === 4 && message.rating.results === null),
    );

    await runLiveRoomAlarmDue(f.room());
    expect(await copied()).toEqual([
      { score: 4, vote_count: 1 },
      { score: 5, vote_count: 1 },
    ]);
  });

  it("opens early or stays off when an operator says so, and only then", async () => {
    await f.setup();
    const operator = await f.connect({ person: "operator" });
    const attendee = await f.connect({ person: "attendee" });
    attendee.send({ type: "rating.give", score: 4 });
    expect(await attendee.next("room.refused")).toMatchObject({ code: "LIVE_RATING_NOT_OPEN" });
    attendee.send({ type: "rating.mode", mode: "open" });
    await attendee.next("room.refused", (message) => message.code === "LIVE_ROOM_OPERATOR_REQUIRED");

    operator.send({ type: "rating.mode", mode: "open" });
    await attendee.next("rating.changed", (message) => message.rating.mode === "open");
    attendee.send({ type: "rating.give", score: 4 });
    await attendee.next("rating.changed", (message) => message.rating.myScore === 4);

    operator.send({ type: "rating.mode", mode: "off" });
    await attendee.next("rating.changed", (message) => message.rating.mode === "off");
    const before = attendee.received.length;
    attendee.send({ type: "rating.give", score: 1 });
    await attendee.next("room.refused", (message) => message.code === "LIVE_RATING_NOT_OPEN", { after: before });

    await runLiveRoomAlarmDue(f.room());
    expect(
      await queryAll(env.DB, "SELECT details_json FROM audit_log WHERE action='live_session.rating' ORDER BY rowid"),
    ).toHaveLength(2);
  });

  it("does not ask the people credited on the session, nor take a blocked person's rating", async () => {
    await f.setup(ENDING);
    await env.DB.prepare(
      `UPDATE event_agenda_published_occurrences SET payload_json=json_insert(payload_json,'$.speakers[#]',
         json_set(json_extract(payload_json,'$.speakers[0]'),'$.userId',?)) WHERE occurrence_id=?`,
    )
      .bind(f.users.operator, f.occurrenceId)
      .run();
    const speaker = await f.connect({ person: "speaker" });
    expect((await speaker.next("room.snapshot")).rating).toBeNull();
    speaker.send({ type: "rating.give", score: 5 });
    expect(await speaker.next("room.refused")).toMatchObject({ code: "LIVE_RATING_OWN_SESSION" });

    // Operating the session does not make someone credited on it part of its audience.
    const operator = await f.connect({ person: "operator" });
    expect((await operator.next("room.snapshot")).rating).toMatchObject({ asked: false, results: {} });
    operator.send({ type: "rating.give", score: 5 });
    await operator.next("room.refused", (message) => message.code === "LIVE_RATING_OWN_SESSION");

    const attendee = await f.connect({ person: "attendee" });
    await runInDurableObject(f.room(), (_room, state) => {
      state.storage.sql.exec(
        "INSERT INTO room_participation_blocks(user_id,block,reason,until,by_user_id,by_name,at) VALUES(?,'session','conduct',NULL,?,'Olga Operator',?)",
        f.users.attendee,
        f.users.operator,
        new Date().toISOString(),
      );
    });
    attendee.send({ type: "rating.give", score: 5 });
    await attendee.next("room.refused");
    attendee.send(feedback({ worked_well: "Everything" }));
    await runLiveRoomAlarmDue(f.room());
    expect(await copied()).toEqual([]);
  });

  it("ends when the studio moves on, and runs again when the studio comes back", async () => {
    // Twelve minutes left: too early for the schedule, near enough for the studio.
    await f.setup({ startOffsetMinutes: -48, durationMinutes: 60 });
    const next = await f.addSession();
    const attendee = await f.connect({ person: "attendee" });
    expect((await load(f.occurrenceId, 0)).status).toBe(200);
    await attendee.next("rating.changed", (message) => message.rating.onProgram);
    attendee.send({ type: "rating.give", score: 5 });
    await attendee.next("room.refused", (message) => message.code === "LIVE_RATING_NOT_OPEN");

    expect((await load(next, 1)).status).toBe(200);
    const moved = await attendee.next("room.moved.changed");
    const left = await attendee.next("rating.changed", (message) => message.rating.leftAt !== null);
    expect(left.rating.onProgram).toBe(false);
    // Whoever follows the studio away must already know the session ended.
    expect(attendee.received.indexOf(left)).toBeLessThan(attendee.received.indexOf(moved));
    attendee.send({ type: "rating.give", score: 5 });
    await attendee.next("rating.changed", (message) => message.rating.myScore === 5);

    expect((await load(f.occurrenceId, 2)).status).toBe(200);
    await attendee.next("rating.changed", (message) => message.rating.onProgram && message.rating.leftAt === null);
  });

  it("runs until the last of the rooms it is held in moves on", async () => {
    await f.setup(ENDING);
    const attendee = await f.connect({ person: "attendee" });
    await f.room().enterProgram("main-hall");
    await f.room().enterProgram("overflow");
    await f.room().endProgramSources("overflow", null);
    await f.room().endProgramSources("main-hall", null);
    const { rating } = await attendee.next("rating.changed", (message) => message.rating.leftAt !== null);
    expect(rating.onProgram).toBe(false);
    expect(
      attendee.received.flatMap((message) => (message.type === "rating.changed" ? message.rating.onProgram : [])),
    ).toEqual([true, true, true, false]);
  });

  it("gives organizers the counts and unnamed comments, and withdraws an anonymized person's", async () => {
    await f.setup(ENDED);
    const attendee = await f.connect({ person: "attendee" });
    const other = await f.connect({ person: "secondAttendee" });
    attendee.send(feedback({ worked_well: "Too soon" }));
    await attendee.next("room.refused", (message) => message.code === "LIVE_RATING_REQUIRED");
    attendee.send({ type: "rating.give", score: 4 });
    other.send({ type: "rating.give", score: 2 });
    await other.next("rating.changed", (message) => message.rating.myScore === 2);
    attendee.send(feedback({ worked_well: "The live demo" }));
    await attendee.next("rating.changed", (message) => message.rating.feedbackSent);
    other.send(feedback({ worked_well: " ", could_be_better: "" }));
    await other.next("room.refused", (message) => message.code === "LIVE_RATING_FEEDBACK_REFUSED");
    other.send(feedback({ could_be_better: "Larger slides" }));
    await other.next("rating.changed", (message) => message.rating.feedbackSent);
    await runLiveRoomAlarmDue(f.room());

    expect((await download("ratings", f.tokens.outsider)).status).toBe(403);
    const response = await download("ratings");
    expect(response.status).toBe(200);
    const csv = await response.text();
    const [header, ...rows] = csv.trim().split(/\r?\n/);
    expect(header).toBe(
      "Session,Session start (UTC),Room,Type,Ratings,Average stars,5 stars,4 stars,3 stars,2 stars,1 star,Stars given,What worked well?,What could be better?",
    );
    expect(rows.map((row) => row.split(",").slice(2).join(","))).toEqual([
      "Physical room,Session,2,3,0,1,0,1,0,,,",
      "Physical room,Comment,,,,,,,,4,The live demo,",
      "Physical room,Comment,,,,,,,,2,,Larger slides",
    ]);
    for (const person of ["attendee", "secondAttendee"] as const) expect(csv).not.toContain(f.users[person]);
    // Naming who rated beside the unnamed comments would name a lone commenter.
    expect(await (await download("participation")).text()).not.toContain(f.users.attendee);

    const anonymized = await callApi(env, `/api/v1/users/${f.users.attendee}/anonymize`, {
      method: "POST",
      headers: headers(),
    });
    expect(anonymized.status).toBe(200);
    const after = await (await download("ratings")).text();
    expect(after).not.toContain("The live demo");
    expect(after).toContain("Physical room,Session,1,2,0,0,0,1,0,,,");
    // The durable counts follow by themselves, not at the room's next chore.
    expect(await runInDurableObject(f.room(), (_room, state) => state.storage.getAlarm())).toBeLessThan(
      Date.now() + 5 * 60_000,
    );
    expect(
      await runInDurableObject(f.room(), (_room, state) =>
        state.storage.sql.exec("SELECT user_id FROM session_ratings").toArray(),
      ),
    ).toEqual([{ user_id: f.users.secondAttendee }]);
    await runLiveRoomAlarmDue(f.room());
    expect(await copied()).toEqual([{ score: 2, vote_count: 1 }]);
  });
});
