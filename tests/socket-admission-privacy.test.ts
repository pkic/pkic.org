import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SCREEN_MONITOR_PROTOCOL } from "../assets/shared/schemas/event-screen-monitor";
import { LIVE_PROGRAM_PROTOCOL } from "../assets/shared/schemas/live-room-program";
import { LIVE_ROOM_PROTOCOL } from "../assets/shared/schemas/live-session-room";
import { SOCKET_ADMISSION_TICKET_HEADER } from "../functions/_lib/socket-admission";
import { signScreenSessionToken } from "../functions/_lib/auth/screen-session";
import type { Env, SocketAdmissionRpc } from "../functions/_lib/types";
import { callApi } from "./helpers/app";
import { createLiveRoomFixture } from "./helpers/live-session-room";

const f = createLiveRoomFixture();
const testEnv = env as Env;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** A namespace whose objects record every request the Worker sends them, as Workers Logs would. */
function recorded<T extends SocketAdmissionRpc>(namespace: DurableObjectNamespace<T>, requests: Request[]) {
  return new Proxy(namespace, {
    get(target, key) {
      if (key !== "getByName") return Reflect.get(target, key);
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, member) {
            if (member === "fetch")
              return (request: Request) => {
                requests.push(new Request(request.url, { headers: request.headers }));
                return stub.fetch(request.url, { headers: request.headers });
              };
            // A stub turns any property into a remote call, so a method is called on the stub itself.
            return (...args: unknown[]) =>
              (stub as unknown as Record<PropertyKey, (...args: unknown[]) => unknown>)[member]!(...args);
          },
        });
    },
  });
}

/** Opens a socket through its route and returns the requests that reached a Durable Object. */
async function requestsOf(path: string, protocol: string, credential: Record<string, string>) {
  const requests: Request[] = [];
  const response = await callApi(
    {
      ...testEnv,
      LIVE_SESSION_ROOMS: recorded(testEnv.LIVE_SESSION_ROOMS!, requests),
      EVENT_SCREEN_MONITORS: recorded(testEnv.EVENT_SCREEN_MONITORS!, requests),
    },
    path,
    {
      headers: { upgrade: "websocket", origin: "https://app.test", "sec-websocket-protocol": protocol, ...credential },
    },
  );
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  socket.accept();
  onTestFinished(() => socket.close(1000, "Test complete"));
  return requests;
}

/** A paired screen's cookie. */
async function screenCredential(screenId: string) {
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  const sessionId = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO screens (id,name,event_id,created_by,created_at) VALUES (?,'Screen',?,?,?)")
    .bind(screenId, f.eventId, f.users.operator, now)
    .run();
  await env.DB.prepare(
    "INSERT INTO screen_sessions (id,screen_id,token_hash,approved_by,created_at,activated_at,expires_at) VALUES (?,?,'x',?,?,?,?)",
  )
    .bind(sessionId, screenId, f.users.operator, now, now, expiresAt)
    .run();
  const token = await signScreenSessionToken(testEnv.INTERNAL_SIGNING_SECRET!, { screenId, sessionId, expiresAt });
  return { cookie: `pkic_screen_session=${token}` };
}

describe("what Workers Logs can record of a socket's admission", () => {
  beforeEach(async () => {
    await f.setup();
    // A name outside ASCII also made the runtime print the header that carried it.
    await env.DB.prepare("UPDATE users SET first_name='Zoë',last_name='Łukasz' WHERE id=?")
      .bind(f.users.attendee)
      .run();
  });

  it("sends a room, a chat, a program or a screen monitor only a random ticket", async () => {
    const attendee = { authorization: `Bearer ${f.tokens.attendee}` };
    const operator = { authorization: `Bearer ${f.tokens.operator}` };
    const opened = {
      "https://live-session-room/connect": await requestsOf(f.path(), LIVE_ROOM_PROTOCOL, attendee),
      "https://live-session-room/chat/connect": await requestsOf(f.chatPath(), LIVE_ROOM_PROTOCOL, attendee),
      "https://live-session-room/program/connect": await requestsOf(
        f.programPath("/program"),
        LIVE_PROGRAM_PROTOCOL,
        operator,
      ),
      "https://event-screen-monitor/connect": [
        ...(await requestsOf(`/api/v1/events/${f.eventSlug}/screens/live`, SCREEN_MONITOR_PROTOCOL, operator)),
        ...(await requestsOf("/api/v1/screens/ABC234/live", SCREEN_MONITOR_PROTOCOL, await screenCredential("ABC234"))),
      ],
    };
    for (const [url, requests] of Object.entries(opened)) {
      expect(requests.length).toBeGreaterThan(0);
      for (const request of requests) {
        // The whole URL and every header: anything added here is recorded for each person who connects.
        expect(request.url).toBe(url);
        expect(Object.fromEntries(request.headers)).toEqual({
          upgrade: "websocket",
          [SOCKET_ADMISSION_TICKET_HEADER]: expect.stringMatching(UUID),
        });
      }
    }
  });

  it("opens one socket per ticket and none without one", async () => {
    const [used] = await requestsOf(f.path(), LIVE_ROOM_PROTOCOL, { authorization: `Bearer ${f.tokens.attendee}` });
    await expect(f.room().fetch(used!)).rejects.toThrow("no current admission");
    await expect(
      f.room().fetch(new Request("https://live-session-room/connect", { headers: { upgrade: "websocket" } })),
    ).rejects.toThrow("no current admission");
  });

  it("refuses a ticket after 30 seconds", async () => {
    const ticket = await f.room().holdSocketAdmission("{}");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 30_000);
    onTestFinished(() => clock.mockRestore());
    const headers = { upgrade: "websocket", [SOCKET_ADMISSION_TICKET_HEADER]: ticket };
    await expect(f.room().fetch(new Request("https://live-session-room/connect", { headers }))).rejects.toThrow(
      "no current admission",
    );
  });
});
