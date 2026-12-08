import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AppError } from "../functions/_lib/errors";
import {
  failedLiveSocket,
  limitLiveSocketAdmissions,
  LIVE_SOCKET_RETRY_SECONDS,
} from "../functions/_lib/routes/live-socket-handshake";
import { signLiveOverlayToken } from "../functions/_lib/auth/live-session-overlay-token";
import { USER_SESSION_COOKIE_NAME } from "../functions/_lib/auth/session-cookies";
import { signUserSessionToken } from "../functions/_lib/auth/user-session-token";
import type { Env } from "../functions/_lib/types";
import {
  LIVE_OVERLAY_PROTOCOL_PREFIX,
  LIVE_ROOM_FAULT_CLOSE_CODE,
  liveRoomRefusalFromClose,
} from "../assets/shared/schemas/live-session-room";
import { LIVE_ROOM_RETRY_CLOSE_CODE, liveRoomRetryAfterFromClose } from "../assets/shared/live-room-retry-close";
import { validationFaultFields } from "../functions/_lib/logging";

const upgrade = new Request("https://pkic.org/api/v1/events/sample/agenda/occurrences/sample/live", {
  headers: { upgrade: "websocket", "cf-ray": "ray-1" },
});

function parseFailure() {
  const schema = z.object({ ticker: z.object({ theme: z.string() }).strict() });
  const result = schema.safeParse({ ticker: { style: "gradient" } });
  if (result.success) throw new Error("expected a failed parse");
  return result.error;
}

afterEach(() => vi.restoreAllMocks());

describe("live socket fault log", () => {
  it("names the fields a parse rejected, without their values", () => {
    expect(validationFaultFields(parseFailure())).toEqual([
      { field: "ticker.theme", code: "invalid_type" },
      { field: "ticker", code: "unrecognized_keys" },
    ]);
    expect(validationFaultFields(new Error("other"))).toBeNull();
  });

  it("logs the rejected fields with the reference the closed socket carries", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = failedLiveSocket(upgrade, parseFailure(), "pkic-live.v1");
    expect(response.status).toBe(101);
    const [message, , fields] = log.mock.calls[0]!;
    expect(message).toContain("reference ray-1");
    expect(fields).toContain('"field":"ticker.theme"');
    expect(String(fields)).not.toContain("gradient");
  });

  async function closeOf(response: Response) {
    const client = response.webSocket!;
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      client.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason })),
    );
    client.accept();
    return closed;
  }

  it("tells the page when to come back, instead of reporting a fault, when the room's data is overloaded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const overloaded = new Error(
      "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.",
    );
    const close = await closeOf(failedLiveSocket(upgrade, overloaded, "pkic-live.v1"));
    expect(close).toEqual({ code: LIVE_ROOM_RETRY_CLOSE_CODE, reason: String(LIVE_SOCKET_RETRY_SECONDS.overloaded) });
    expect(liveRoomRetryAfterFromClose(close.code, close.reason)).toBe(LIVE_SOCKET_RETRY_SECONDS.overloaded * 1000);
  });

  it("sends a caller over its admission limit away for longer, and still lets the page retry", async () => {
    const limited = new AppError(429, "RATE_LIMITED", "Too many requests. Please try again later.");
    const close = await closeOf(failedLiveSocket(upgrade, limited, "pkic-live.v1"));
    expect(close).toEqual({ code: LIVE_ROOM_RETRY_CLOSE_CODE, reason: String(LIVE_SOCKET_RETRY_SECONDS.rateLimited) });
    // Not a refusal: a refusal would end the page's attempts.
    expect(liveRoomRefusalFromClose(close.code, close.reason)).toBeNull();
  });

  it("asks for only a few seconds when all callers together are over the shared admission count", async () => {
    const admitted: string[] = [];
    const env = {
      LIVE_ADMISSION_RATE_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          admitted.push(key);
          return { success: admitted.length <= 2 };
        },
      },
    } as unknown as Env;
    const from = (address: string) =>
      new Request(upgrade.url, { headers: { upgrade: "websocket", "cf-connecting-ip": address } });
    await limitLiveSocketAdmissions(from("203.0.113.1"), env, "session");
    await limitLiveSocketAdmissions(from("203.0.113.2"), env, "chat");
    // Different callers and kinds of socket share one count.
    expect(new Set(admitted).size).toBe(1);
    const busy = await limitLiveSocketAdmissions(from("203.0.113.3"), env, "session").catch((error) => error);
    expect(busy).toMatchObject({ status: 429 });
    const close = await closeOf(failedLiveSocket(upgrade, busy, "pkic-live.v1"));
    expect(close).toEqual({ code: LIVE_ROOM_RETRY_CLOSE_CODE, reason: String(LIVE_SOCKET_RETRY_SECONDS.busy) });
    expect(LIVE_SOCKET_RETRY_SECONDS.busy).toBeLessThan(LIVE_SOCKET_RETRY_SECONDS.overloaded);
  });

  it("does not spend the shared count on a caller over its own limit", async () => {
    let shared = 0;
    const env = {
      IP_RATE_LIMITER: { limit: async () => ({ success: false }) },
      LIVE_ADMISSION_RATE_LIMITER: {
        limit: async () => {
          shared += 1;
          return { success: true };
        },
      },
    } as unknown as Env;
    const request = new Request(upgrade.url, { headers: { upgrade: "websocket", "cf-connecting-ip": "203.0.113.9" } });
    await expect(limitLiveSocketAdmissions(request, env, "session")).rejects.toMatchObject({ status: 429 });
    expect(shared).toBe(0);
  });

  it("closes at once with the fault code for any other fault on our side", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const close = await closeOf(failedLiveSocket(upgrade, new Error("unexpected"), "pkic-live.v1"));
    expect(close).toEqual({ code: LIVE_ROOM_FAULT_CLOSE_CODE, reason: "ray-1" });
  });

  it("reads a wait only from the retry close code and a sane number of seconds", () => {
    expect(liveRoomRetryAfterFromClose(LIVE_ROOM_RETRY_CLOSE_CODE, "20")).toBe(20_000);
    expect(liveRoomRetryAfterFromClose(LIVE_ROOM_RETRY_CLOSE_CODE, "0")).toBeNull();
    expect(liveRoomRetryAfterFromClose(LIVE_ROOM_RETRY_CLOSE_CODE, "301")).toBeNull();
    expect(liveRoomRetryAfterFromClose(LIVE_ROOM_RETRY_CLOSE_CODE, "soon")).toBeNull();
    expect(liveRoomRetryAfterFromClose(LIVE_ROOM_FAULT_CLOSE_CODE, "20")).toBeNull();
  });

  it("keeps a deterministic D1 error on the fault path, with its reference", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const message of [
      "D1_ERROR: no such table: event_agenda_state: SQLITE_ERROR",
      // A transient word inside rejected SQL does not make the error transient.
      "D1_ERROR: no such column: timeout: SQLITE_ERROR",
    ]) {
      const close = await closeOf(failedLiveSocket(upgrade, new Error(message), "pkic-live.v1"));
      expect(close).toEqual({ code: LIVE_ROOM_FAULT_CLOSE_CODE, reason: "ray-1" });
    }
  });

  describe("admission limit", () => {
    const SECRET = "synthetic-signing-secret";
    function limiter() {
      const keys: string[] = [];
      const env = {
        INTERNAL_SIGNING_SECRET: SECRET,
        IP_RATE_LIMITER: {
          limit: async ({ key }: { key: string }) => {
            keys.push(key);
            return { success: keys.filter((seen) => seen === key).length <= 1 };
          },
        },
      } as unknown as Env;
      return { keys, env };
    }
    const from = (headers: Record<string, string>) =>
      new Request(upgrade.url, { headers: { upgrade: "websocket", "cf-connecting-ip": "203.0.113.7", ...headers } });
    const session = (sid: string, lastActivityAt: number) =>
      signUserSessionToken(SECRET, {
        sub: "synthetic-user",
        sid,
        exp: Math.floor(Date.now() / 1000) + 3600,
        lastActivityAt,
      });
    const cookie = (token: string) => from({ cookie: `${USER_SESSION_COOKIE_NAME}=${token}` });

    it("counts a signed-in caller by its session, whichever token it was last issued", async () => {
      const { keys, env } = limiter();
      await limitLiveSocketAdmissions(cookie(await session("first", 1)), env, "chat");
      await limitLiveSocketAdmissions(cookie(await session("second", 1)), env, "chat");
      await limitLiveSocketAdmissions(cookie(await session("first", 1)), env, "session");
      expect(new Set(keys).size).toBe(3);
      // A refreshed token of the same session is the same caller.
      await expect(limitLiveSocketAdmissions(cookie(await session("first", 2)), env, "chat")).rejects.toMatchObject({
        status: 429,
      });
    });

    it("counts made-up credentials against the address, so a new one does not start a new count", async () => {
      const { keys, env } = limiter();
      await limitLiveSocketAdmissions(cookie("made-up-one"), env, "chat");
      await expect(limitLiveSocketAdmissions(cookie("made-up-two"), env, "chat")).rejects.toMatchObject({
        status: 429,
      });
      const forged = from({ "sec-websocket-protocol": `pkic-live.v1, ${LIVE_OVERLAY_PROTOCOL_PREFIX}forged` });
      await expect(limitLiveSocketAdmissions(forged, env, "chat")).rejects.toMatchObject({ status: 429 });
      expect(new Set(keys).size).toBe(1);
    });

    it("never sends a room's browser sources away: they share one access link and reconnect together", async () => {
      const { keys, env } = limiter();
      const token = await signLiveOverlayToken(SECRET, {
        eventId: "synthetic-event",
        roomId: "synthetic-room",
        issuedBy: "room",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      const source = from({ "sec-websocket-protocol": `pkic-live.v1, ${LIVE_OVERLAY_PROTOCOL_PREFIX}${token}` });
      await limitLiveSocketAdmissions(source, env, "session");
      await limitLiveSocketAdmissions(source, env, "session");
      expect(keys).toEqual([]);
    });
  });
});
