import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AppError } from "../functions/_lib/errors";
import {
  failedLiveSocket,
  limitLiveSocketAdmissions,
  LIVE_SOCKET_RETRY_SECONDS,
} from "../functions/_lib/routes/live-socket-handshake";
import { USER_SESSION_COOKIE_NAME } from "../functions/_lib/auth/session-cookies";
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

  it("limits admissions per credential, so people behind one address do not share a limit", async () => {
    const keys: string[] = [];
    const env = {
      IP_RATE_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          return { success: keys.filter((seen) => seen === key).length <= 1 };
        },
      },
    } as unknown as Env;
    const from = (cookie: string) =>
      new Request(upgrade.url, { headers: { upgrade: "websocket", cookie, "cf-connecting-ip": "203.0.113.7" } });
    await limitLiveSocketAdmissions(from(`${USER_SESSION_COOKIE_NAME}=first`), env, "chat");
    await limitLiveSocketAdmissions(from(`${USER_SESSION_COOKIE_NAME}=second`), env, "chat");
    await limitLiveSocketAdmissions(from(`${USER_SESSION_COOKIE_NAME}=first`), env, "session");
    expect(new Set(keys).size).toBe(3);
    await expect(
      limitLiveSocketAdmissions(from(`${USER_SESSION_COOKIE_NAME}=first`), env, "chat"),
    ).rejects.toMatchObject({
      status: 429,
    });
    // A room's browser sources share one access link and reconnect together: they are never sent away.
    const source = new Request(upgrade.url, {
      headers: { upgrade: "websocket", "sec-websocket-protocol": `pkic-live.v1, ${LIVE_OVERLAY_PROTOCOL_PREFIX}token` },
    });
    const counted = keys.length;
    await limitLiveSocketAdmissions(source, env, "session");
    await limitLiveSocketAdmissions(source, env, "session");
    expect(keys).toHaveLength(counted);
  });
});
