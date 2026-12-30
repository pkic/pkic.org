import { AppError, isAppError } from "../errors";
import { handleError } from "../http";
import { validationFaultFields } from "../logging";
import { assertSameOriginRequest } from "../request-origin";
import { rateLimitErrorDetailsSchema } from "../../../assets/shared/schemas/api-common";
import { LIVE_ROOM_FAULT_CLOSE_CODE, liveRoomRefusalCloseCode } from "../../../assets/shared/schemas/live-session-room";
import { LIVE_ROOM_RETRY_CLOSE_CODE } from "../../../assets/shared/live-room-retry-close";
import { isSignedLiveOverlayToken } from "../auth/live-session-overlay-token";
import { verifyUserSessionRequest } from "../auth/user-session-request";
import { getUserSessionToken, verifyUserSessionToken, type UserSessionTokenClaims } from "../auth/user-session-token";
import { isTransientD1Failure } from "../dependency-failure";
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

/**
 * The sign-in a socket carries, verified by its signature alone. The Worker reads no D1 for it: whether the
 * sign-in is still valid, and what the person may join, is the room's decision.
 */
export async function liveSocketSignIn(
  request: Request,
  env: Pick<Env, "INTERNAL_SIGNING_SECRET">,
): Promise<UserSessionTokenClaims> {
  if (!getUserSessionToken(request)) throw new AppError(401, "AUTH_REQUIRED", "Sign in to join this session.");
  return verifyUserSessionRequest(request, env);
}

/**
 * How long a page is asked to wait when the room's data is overloaded, when it opened too many sockets
 * itself, and when more pages are opening sockets at once than the room's data can admit.
 */
export const LIVE_SOCKET_RETRY_SECONDS = { overloaded: 20, rateLimited: 60, busy: 5 } as const;

/** A socket opened only to close at once, so the page reads why: a browser never sees a handshake's status. */
function closedLiveSocket(code: number, reason: string, protocol: string): Response {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client, headers: { "sec-websocket-protocol": protocol } });
}

/** A socket that asks its page to come back after some seconds, without refusing it. */
export function laterLiveSocket(seconds: number, protocol: string): Response {
  return closedLiveSocket(LIVE_ROOM_RETRY_CLOSE_CODE, String(seconds), protocol);
}

export function refusedLiveSocket(error: AppError, protocol: string): Response {
  return closedLiveSocket(liveRoomRefusalCloseCode(error.status), error.code, protocol);
}

/**
 * Who a socket admission counts against, or null for a caller that is not counted. A credential counts only
 * once its signature verifies, so sending a new made-up cookie or access token does not start a new count:
 * anything unverified counts against the address. A signed-in caller is its session, whatever token it
 * was last issued, so the people behind one office address do not share a limit. A room's browser sources
 * share one access link and all reconnect together when the room changes session, so they are not counted:
 * a limit there would take the room's graphics off the stream.
 */
async function admissionCaller(request: Request, env: Env): Promise<string | null> {
  const secret = env.INTERNAL_SIGNING_SECRET;
  const overlay = offeredOverlayToken(request);
  if (overlay !== null && (await isSignedLiveOverlayToken(secret, overlay))) return null;
  const token = overlay === null ? getUserSessionToken(request) : null;
  if (token && secret) {
    const session = await verifyUserSessionToken(secret, token);
    if (session.ok) return `session:${session.claims.sid}`;
  }
  return `address:${getClientIp(request) ?? "unknown"}`;
}

/**
 * Socket admissions are limited before any of them reads D1: first per caller and kind of socket, then
 * all callers together. The shared count is what protects D1 when a room restarts or a venue's network
 * returns and every page opens its sockets again in the same second: the pages over the count are asked
 * to come back a few seconds later, and nothing is held open for them meanwhile. A caller over its own
 * limit does not use up the shared count. The count's size is set with the binding, from what one
 * admission costs D1.
 */
export async function limitLiveSocketAdmissions(request: Request, env: Env, kind: string): Promise<void> {
  const caller = await admissionCaller(request, env);
  if (caller === null) return;
  if (env.IP_RATE_LIMITER)
    await enforceRateLimit({
      binding: env.IP_RATE_LIMITER,
      namespace: `live-socket-${kind}`,
      key: caller,
      retryAfterSeconds: LIVE_SOCKET_RETRY_SECONDS.rateLimited,
    });
  if (env.LIVE_ADMISSION_RATE_LIMITER)
    await enforceRateLimit({
      binding: env.LIVE_ADMISSION_RATE_LIMITER,
      namespace: "live-socket-admissions",
      key: "all",
      retryAfterSeconds: LIVE_SOCKET_RETRY_SECONDS.busy,
    });
}

/** The seconds a rate limit asks its caller to wait. */
function rateLimitRetrySeconds(error: AppError): number {
  const details = rateLimitErrorDetailsSchema.safeParse(error.details);
  return details.success ? details.data.retryAfter : LIVE_SOCKET_RETRY_SECONDS.rateLimited;
}

/**
 * A live socket that failed. A refusal or a malformed handshake answers over HTTP as before. A caller over
 * an admission limit, and a room whose data is overloaded, close the socket with the seconds to wait, so
 * the page comes back later instead of asking again at once. Any other fault on our side closes it with the
 * fault code and a reference that the logged fault carries; without that, the page could not tell a server
 * fault from a lost connection.
 */
export function failedLiveSocket(request: Request, error: unknown, protocol: string): Response {
  const upgrade = request.method === "GET" && request.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (upgrade && isAppError(error) && error.status === 429)
    return closedLiveSocket(LIVE_ROOM_RETRY_CLOSE_CODE, String(rateLimitRetrySeconds(error)), protocol);
  if (!upgrade || (isAppError(error) && error.status < 500)) return handleError(error);
  const reference = request.headers.get("cf-ray") ?? crypto.randomUUID();
  const fields = validationFaultFields(error);
  if (fields) console.error(`[live socket] Fault, reference ${reference}:`, error, JSON.stringify(fields));
  else console.error(`[live socket] Fault, reference ${reference}:`, error);
  if (isTransientD1Failure(error))
    return closedLiveSocket(LIVE_ROOM_RETRY_CLOSE_CODE, String(LIVE_SOCKET_RETRY_SECONDS.overloaded), protocol);
  return closedLiveSocket(LIVE_ROOM_FAULT_CLOSE_CODE, reference, protocol);
}
