import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { LIVE_ROOM_PROTOCOL, liveRoomRefusalCloseCode } from "../assets/shared/schemas/live-session-room";
import { assertLiveOccurrenceKnown, liveEventId } from "../functions/_lib/services/live-session/live-event-id";
import { liveRoomSessionRecordForJoin } from "../functions/_lib/services/live-session/room-session-record";
import { callApi } from "./helpers/app";
import { createLiveRoomFixture } from "./helpers/live-session-room";
import { installLiveRoomD1Profile, liveRoomD1Profile } from "./helpers/live-room-d1-profile";

const f = createLiveRoomFixture();
beforeEach(() => f.setup());

/** The reads that decide people's access: one statement on the sign-in sessions per shared read. */
const accessReads = (queries: readonly { sql: string }[]) =>
  queries.filter(({ sql }) => sql.includes("FROM json_each(?) requested JOIN sessions")).length;

describe("a signed-in person joins through the room", () => {
  it("decides everyone who joins together in shared reads, and each gets their own role", async () => {
    // The first join opens the room; the rest then arrive together, as after a room restart.
    await f.connect({ person: "operator" });
    await installLiveRoomD1Profile(f.room(), 40);
    const people = ["attendee", "secondAttendee", "speaker"] as const;
    const joined = await Promise.all(people.map((person) => f.connect({ person })));
    expect(joined.map((client) => client.received[0]?.type)).toEqual(people.map(() => "room.snapshot"));
    expect(
      joined.map((client) => (client.received[0]?.type === "room.snapshot" ? client.received[0].viewer.role : null)),
    ).toEqual(["attendee", "attendee", "speaker"]);
    const profile = await liveRoomD1Profile(f.room());
    // One read for whoever asked first, one for everyone who asked while it ran: never one each.
    expect(accessReads(profile.queries)).toBeLessThan(people.length);
  });

  it("reads D1 in the Worker only for the event's id, and not again for the next socket", async () => {
    const upgrade = (budget: number) =>
      callApi(
        env,
        f.path(),
        {
          headers: {
            upgrade: "websocket",
            origin: "https://app.test",
            "sec-websocket-protocol": LIVE_ROOM_PROTOCOL,
            authorization: `Bearer ${f.tokens.attendee}`,
          },
        },
        { maxRoundTrips: budget, mode: "fail" },
      );
    // The fixture's slug names a new event in each test, so the first socket reads its id.
    const first = await upgrade(2);
    expect(first.status).toBe(101);
    first.webSocket!.accept();
    const second = await upgrade(0);
    expect(second.status).toBe(101);
    second.webSocket!.accept();
  });

  it("refuses a caller who is not signed in without reading D1 or reaching the room", async () => {
    const response = await callApi(
      env,
      f.path(),
      { headers: { upgrade: "websocket", origin: "https://app.test", "sec-websocket-protocol": LIVE_ROOM_PROTOCOL } },
      { maxRoundTrips: 0, mode: "fail" },
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      socket.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason })),
    );
    socket.accept();
    expect(await closed).toEqual({ code: liveRoomRefusalCloseCode(401), reason: "AUTH_REQUIRED" });
  });

  it("refuses in the room a signed-in person without access, and one whose sign-in was revoked", async () => {
    expect(await f.refusal({ person: "outsider" })).toMatchObject({
      code: liveRoomRefusalCloseCode(403),
      reason: "LIVE_SESSION_ACCESS_REQUIRED",
    });
    await env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE user_id=?")
      .bind(new Date().toISOString(), f.users.attendee)
      .run();
    expect((await f.refusal({ person: "attendee" })).code).toBe(liveRoomRefusalCloseCode(401));
  });

  it("refuses a session the approved agenda does not hold", async () => {
    expect(await f.refusal({ person: "attendee" }, crypto.randomUUID())).toMatchObject({
      code: liveRoomRefusalCloseCode(404),
      reason: "LIVE_SESSION_NOT_FOUND",
    });
  });

  it("joins a location's chat with one Worker read for the location, and refuses a signed-out caller with none", async () => {
    const upgrade = (budget: number, authorization?: string) =>
      callApi(
        env,
        f.chatPath(),
        {
          headers: {
            upgrade: "websocket",
            origin: "https://app.test",
            "sec-websocket-protocol": LIVE_ROOM_PROTOCOL,
            ...(authorization ? { authorization } : {}),
          },
        },
        { maxRoundTrips: budget, mode: "fail" },
      );
    // The event's id and the location: the id is then kept, the location names the chat's room by day.
    const first = await upgrade(3, `Bearer ${f.tokens.attendee}`);
    expect(first.status).toBe(101);
    first.webSocket!.accept();
    const second = await upgrade(1, `Bearer ${f.tokens.secondAttendee}`);
    expect(second.status).toBe(101);
    second.webSocket!.accept();

    const signedOut = await upgrade(0);
    const socket = signedOut.webSocket!;
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      socket.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason })),
    );
    socket.accept();
    expect(await closed).toEqual({ code: liveRoomRefusalCloseCode(401), reason: "AUTH_REQUIRED" });
  });

  it("keeps the bookmark of the read that found a session, for the sockets that read nothing themselves", async () => {
    let reads = 0;
    const reading = (bookmark: string) => ({
      prepare: (query: string) => (reads++, env.DB.prepare(query)),
      batch: (statements: Parameters<typeof env.DB.batch>[0]) => env.DB.batch(statements),
      getBookmark: () => bookmark,
    });
    const first = await assertLiveOccurrenceKnown(reading("found-here"), f.eventId, f.occurrenceId);
    expect(first).toBe("found-here");
    const after = reads;
    // A later request carries only its own, possibly older, bookmark: the room must still see the session.
    expect(await assertLiveOccurrenceKnown(reading("older"), f.eventId, f.occurrenceId)).toBe("found-here");
    expect(reads).toBe(after);
    // After the minute, the sockets that arrive together read once between them, not once each.
    vi.setSystemTime(Date.now() + 61_000);
    try {
      await Promise.all(
        [1, 2, 3, 4].map(() => assertLiveOccurrenceKnown(reading("renewed"), f.eventId, f.occurrenceId)),
      );
      expect(reads).toBe(after + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a session its lagging cursor misses once more from the bookmark of the Worker's read", async () => {
    // A replica behind the agenda's last publication: it does not hold the session yet.
    const lagging = {
      prepare: (query: string) =>
        env.DB.prepare(query.replace("WHERE state.event_id=?", "WHERE 0 AND state.event_id=?")),
      batch: (statements: Parameters<typeof env.DB.batch>[0]) => env.DB.batch(statements),
    };
    const room = {};
    await expect(liveRoomSessionRecordForJoin(room, lagging, f.eventId, f.occurrenceId, null)).rejects.toMatchObject({
      code: "LIVE_SESSION_NOT_FOUND",
    });
    // The join's access read then uses the session that found it; the room's own cursor is left alone.
    const found = await liveRoomSessionRecordForJoin(room, lagging, f.eventId, f.occurrenceId, () => env.DB);
    expect(found.record.session.occurrenceId).toBe(f.occurrenceId);
    expect(found.from).toBe(env.DB);
    // A read by the room's own cursor that holds the session names no other session to decide from.
    expect(
      (await liveRoomSessionRecordForJoin(room, env.DB, f.eventId, f.occurrenceId, () => lagging)).from,
    ).toBeNull();
    // A session the Worker's bookmark does not hold either is refused.
    await expect(
      liveRoomSessionRecordForJoin(room, lagging, f.eventId, f.occurrenceId, () => lagging),
    ).rejects.toMatchObject({ code: "LIVE_SESSION_NOT_FOUND" });
  });

  it("keeps the event's id through a failed read, and reads again after the retry delay", async () => {
    const slug = new URL(`https://app.test${f.path()}`).pathname.split("/")[4]!;
    let reads = 0;
    let failing = false;
    const db = {
      prepare: (query: string) => {
        reads++;
        if (failing) throw new Error("D1_ERROR: overloaded");
        return env.DB.prepare(query);
      },
      batch: (statements: Parameters<typeof env.DB.batch>[0]) => env.DB.batch(statements),
    };
    const first = await liveEventId(db, slug, { fresh: true });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      failing = true;
      await expect(liveEventId(db, slug)).rejects.toThrow("overloaded");
      // The sockets right behind it keep the id they had, without reading a failing D1 again.
      expect(await liveEventId(db, slug)).toEqual({ id: first.id, kept: true });
      expect(reads).toBe(2);
      vi.setSystemTime(Date.now() + 21_000);
      failing = false;
      expect(await liveEventId(db, slug)).toEqual({ id: first.id, kept: false });
      expect(reads).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
