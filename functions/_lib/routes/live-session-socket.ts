import {
  LIVE_ROOM_PROTOCOL,
  liveRoomParamsSchema,
  liveRoomSocketQuerySchema,
} from "../../../assets/shared/schemas/live-session-room";
import { AppError, isAppError } from "../errors";
import {
  assertLiveSocketHandshake,
  failedLiveSocket,
  LIVE_SOCKET_RETRY_SECONDS,
  laterLiveSocket,
  limitLiveSocketAdmissions,
  liveSocketSignIn,
  refusedLiveSocket,
} from "./live-socket-handshake";
import { isLiveProgramSocketPath, liveProgramSocketRequest } from "./live-program-socket";
import { isLiveLocationChatSocketPath, liveLocationChatSocketRequest } from "./live-location-chat-socket";
import { assertLiveOccurrenceKnown, forgetLiveOccurrence, liveEventId } from "../services/live-session/live-event-id";
import { admitLiveRoomParticipant, offeredOverlayToken } from "../services/live-session/room-access";
import {
  LIVE_ROOM_ADMISSION_HEADER,
  LIVE_ROOM_JOIN_HEADER,
  liveRoomAdmissionSchema,
  liveRoomJoinAnswer,
  liveRoomJoinSchema,
  liveRoomName,
} from "../services/live-session/room-admission";
import type { Env } from "../types";

const LIVE_ROOM_PATH = /^\/api\/v1\/events\/([^/]+)\/agenda\/occurrences\/([^/]+)\/live\/?$/;

/**
 * The live room socket: `GET /api/v1/events/:eventSlug/agenda/occurrences/:occurrenceId/live`
 * with `Upgrade: websocket`. It is dispatched before the HTTP router because
 * a 101 response must reach the runtime untouched by response middleware.
 * The route validates the shared params and hands the socket to the session's
 * room. For a signed-in caller it verifies only the sign-in token: the room
 * decides the rest in a read it shares among everyone joining at that moment,
 * so a room's pages returning together do not each read D1 here. A room's
 * browser source is still admitted here by its signed access. A refusal closes
 * the socket with the refusal's code. The caller checks `isLiveRoomSocketPath`
 * first, so no other request opens a database session here.
 */
export function isLiveRoomSocketPath(request: Request): boolean {
  return (
    LIVE_ROOM_PATH.test(new URL(request.url).pathname) ||
    isLiveProgramSocketPath(request) ||
    isLiveLocationChatSocketPath(request)
  );
}

export async function liveRoomSocketRequest(request: Request, env: Env): Promise<Response> {
  if (isLiveProgramSocketPath(request)) return liveProgramSocketRequest(request, env);
  if (isLiveLocationChatSocketPath(request)) return liveLocationChatSocketRequest(request, env);
  try {
    const match = LIVE_ROOM_PATH.exec(new URL(request.url).pathname);
    if (!match) throw new AppError(404, "NOT_FOUND", "Not found");
    const params = liveRoomParamsSchema.safeParse({
      eventSlug: decodeURIComponent(match[1]),
      occurrenceId: decodeURIComponent(match[2]),
    });
    if (!params.success)
      throw new AppError(404, "LIVE_SESSION_NOT_FOUND", "This session is not on the approved agenda.");
    const query = liveRoomSocketQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!query.success) throw new AppError(400, "LIVE_ROOM_INVALID_OUTPUT", "This output is not one a room draws.");
    assertLiveSocketHandshake(request, LIVE_ROOM_PROTOCOL);
    await limitLiveSocketAdmissions(request, env, "session");
    const rooms = env.LIVE_SESSION_ROOMS;
    if (!rooms) throw new AppError(503, "LIVE_ROOMS_UNAVAILABLE", "Live session rooms are not available.");
    if (offeredOverlayToken(request) === null) return await joinLiveRoom(request, env, rooms, params.data);
    let admission;
    try {
      admission = await admitLiveRoomParticipant(env.DB, env, request, { ...params.data, ...query.data });
    } catch (error) {
      if (isAppError(error) && error.status >= 400 && error.status < 500)
        return refusedLiveSocket(error, LIVE_ROOM_PROTOCOL);
      throw error;
    }
    const message = liveRoomAdmissionSchema.parse({
      eventId: admission.eventId,
      session: admission.session,
      roomIds: admission.roomIds,
      participant: admission.participant,
      readBookmark: env.DB.getBookmark?.() ?? admission.participant.sessionClaims?.state,
    });
    return await rooms.getByName(liveRoomName(admission.eventId, params.data.occurrenceId)).fetch(
      new Request("https://live-session-room/connect", {
        headers: { upgrade: "websocket", [LIVE_ROOM_ADMISSION_HEADER]: JSON.stringify(message) },
      }),
    );
  } catch (error) {
    return failedLiveSocket(request, error, LIVE_ROOM_PROTOCOL);
  }
}

/**
 * Hands a signed-in caller's socket to the room, which admits or refuses it. A session the agenda
 * does not hold is refused before a room is named for it; an event id kept from an earlier socket is read
 * again once when the session is not found under it.
 */
async function joinLiveRoom(
  request: Request,
  env: Env,
  rooms: NonNullable<Env["LIVE_SESSION_ROOMS"]>,
  params: { eventSlug: string; occurrenceId: string },
): Promise<Response> {
  try {
    const sessionClaims = await liveSocketSignIn(request, env);
    const ask = async (eventId: string, found: string | null) =>
      rooms.getByName(liveRoomName(eventId, params.occurrenceId)).fetch(
        new Request("https://live-session-room/connect", {
          headers: {
            upgrade: "websocket",
            [LIVE_ROOM_JOIN_HEADER]: JSON.stringify(
              liveRoomJoinSchema.parse({
                eventId,
                occurrenceId: params.occurrenceId,
                sessionClaims,
                // The read that found the session, also when an earlier socket made it: the room then sees it too.
                readBookmark: found ?? env.DB.getBookmark?.() ?? sessionClaims.state,
              }),
            ),
          },
        }),
      );
    let event = await liveEventId(env.DB, params.eventSlug);
    let found: string | null;
    try {
      found = await assertLiveOccurrenceKnown(env.DB, event.id, params.occurrenceId);
    } catch (error) {
      if (!event.kept || !isAppError(error) || error.status !== 404) throw error;
      const current = await liveEventId(env.DB, params.eventSlug, { fresh: true });
      if (current.id === event.id) throw error;
      found = await assertLiveOccurrenceKnown(env.DB, current.id, params.occurrenceId);
      event = current;
    }
    try {
      return await liveRoomJoinAnswer(await ask(event.id, found));
    } catch (error) {
      if (!isAppError(error) || error.code !== "LIVE_SESSION_NOT_FOUND") throw error;
      // The Worker's read holds the session and the room's does not, and neither can tell which is behind:
      // a withdrawal the room has seen, or a publication it has not. The room's answer is never overridden.
      // The page comes back shortly and the Worker reads again: then it is refused for good, or let in.
      forgetLiveOccurrence(event.id, params.occurrenceId);
      return laterLiveSocket(LIVE_SOCKET_RETRY_SECONDS.busy, LIVE_ROOM_PROTOCOL);
    }
  } catch (error) {
    if (isAppError(error) && error.status >= 400 && error.status < 500)
      return refusedLiveSocket(error, LIVE_ROOM_PROTOCOL);
    throw error;
  }
}
