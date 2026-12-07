import { AppError, isAppError } from "../errors";
import { handleError } from "../http";
import { validationFaultFields } from "../logging";
import { assertSameOriginRequest } from "../request-origin";
import { LIVE_ROOM_FAULT_CLOSE_CODE, liveRoomRefusalCloseCode } from "../../../assets/shared/schemas/live-session-room";
import { LIVE_ROOM_RETRY_CLOSE_CODE } from "../../../assets/shared/live-room-retry-close";
import { DEPENDENCY_ERROR_CODE } from "../../../assets/shared/schemas/dependency-failure";
import { getUserSessionToken } from "../auth/user-session-token";
import { enforceRateLimit } from "../rate-limit";
import { getClientIp } from "../request";
import { offeredOverlayToken } from "../services/live-session/room-access";
import type { Env } from "../types";
export function assertLiveSocketHandshake(request: Request, protocol: string): void {
  if (request.method !== "GET") throw new AppError(405, "METHOD_NOT_ALLOWED", "Open the live room with GET.");
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    throw new AppError(426, "UPGRADE_REQUIRED", "A WebSocket upgrade is required.");
  const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((value) => value.trim());
  if (!offered.includes(protocol))
    throw new AppError(400, "LIVE_ROOM_PROTOCOL_REQUIRED", `Offer the ${protocol} subprotocol.`);
  assertSameOriginRequest(request, new URL(request.url).origin, "live_session_room");
}

/** How long a page is asked to wait when the room's data is overloaded, and when it opened too many sockets. */
export const LIVE_SOCKET_RETRY_SECONDS = { overloaded: 20, rateLimited: 60 } as const;

/** A socket opened only to close at once, so the page reads why: a browser never sees a handshake's status. */
function closedLiveSocket(code: number, reason: string, protocol: string): Response {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client, headers: { "sec-websocket-protocol": protocol } });
}

export function refusedLiveSocket(error: AppError, protocol: string): Response {
  return closedLiveSocket(liveRoomRefusalCloseCode(error.status), error.code, protocol);
}

/**
 * One caller's socket admissions are limited per kind of socket, before any of them reads D1: a page that
 * reconnects in a loop must not keep the database busy. The caller is the session it signed in with, so the
 * people behind one office address do not share a limit; without a session it is the address. A room's
 * browser sources share one access link and all reconnect together when the room changes session, so they
 * are not counted: a limit there would take the room's graphics off the stream.
 */
export async function limitLiveSocketAdmissions(request: Request, env: Env, kind: string): Promise<void> {
  if (!env.IP_RATE_LIMITER || offeredOverlayToken(request) !== null) return;
  await enforceRateLimit({
    binding: env.IP_RATE_LIMITER,
    namespace: `live-socket-${kind}`,
    key: getUserSessionToken(request) ?? getClientIp(request),
    retryAfterSeconds: LIVE_SOCKET_RETRY_SECONDS.rateLimited,
  });
}

/** D1 refused or lost the read: the room is not at fault and the page only has to come back later. */
function dataUnavailable(error: unknown): boolean {
  if (isAppError(error)) return error.code === DEPENDENCY_ERROR_CODE;
  return error instanceof Error && /Online data is temporarily unavailable|D1_ERROR|D1 DB/.test(error.message);
}

/**
 * A live socket that failed. A refusal or a malformed handshake answers over HTTP as before. A caller over
 * its admission limit, and a room whose data is overloaded, close the socket with the seconds to wait, so
 * the page comes back later instead of asking again at once. Any other fault on our side closes it with the
 * fault code and a reference that the logged fault carries; without that, the page could not tell a server
 * fault from a lost connection.
 */
export function failedLiveSocket(request: Request, error: unknown, protocol: string): Response {
  const upgrade = request.method === "GET" && request.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (upgrade && isAppError(error) && error.status === 429)
    return closedLiveSocket(LIVE_ROOM_RETRY_CLOSE_CODE, String(LIVE_SOCKET_RETRY_SECONDS.rateLimited), protocol);
  if (!upgrade || (isAppError(error) && error.status < 500)) return handleError(error);
  const reference = request.headers.get("cf-ray") ?? crypto.randomUUID();
  const fields = validationFaultFields(error);
  if (fields) console.error(`[live socket] Fault, reference ${reference}:`, error, JSON.stringify(fields));
  else console.error(`[live socket] Fault, reference ${reference}:`, error);
  if (dataUnavailable(error))
    return closedLiveSocket(LIVE_ROOM_RETRY_CLOSE_CODE, String(LIVE_SOCKET_RETRY_SECONDS.overloaded), protocol);
  return closedLiveSocket(LIVE_ROOM_FAULT_CLOSE_CODE, reference, protocol);
}
