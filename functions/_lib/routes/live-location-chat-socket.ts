import { LIVE_ROOM_PROTOCOL } from "../../../assets/shared/schemas/live-session-room";
import { liveProgramParamsSchema } from "../../../assets/shared/schemas/live-room-program";
import { AppError, isAppError } from "../errors";
import type { Env } from "../types";
import {
  LIVE_LOCATION_CHAT_JOIN_HEADER,
  liveLocationChatJoinSchema,
  liveLocationChatScope,
  readLiveLocationChat,
} from "../services/live-session/location-chat-admission";
import { liveEventId } from "../services/live-session/live-event-id";
import { offeredOverlayToken } from "../services/live-session/room-access";
import { liveLocationChatName, liveRoomJoinAnswer } from "../services/live-session/room-admission";
import {
  assertLiveSocketHandshake,
  failedLiveSocket,
  limitLiveSocketAdmissions,
  liveSocketSignIn,
  refusedLiveSocket,
} from "./live-socket-handshake";

const PATH = /^\/api\/v1\/events\/([^/]+)\/agenda\/rooms\/([^/]+)\/live\/chat\/?$/;

export function isLiveLocationChatSocketPath(request: Request): boolean {
  return PATH.test(new URL(request.url).pathname);
}

/**
 * A location's chat socket: `GET /api/v1/events/:eventSlug/agenda/rooms/:roomId/live/chat` with
 * `Upgrade: websocket`. It speaks the live room protocol, chat and moderation only. The route verifies the
 * caller's sign-in token, reads the location's current event day to find its chat, and hands the socket to
 * that chat, which decides who joins.
 */
export async function liveLocationChatSocketRequest(request: Request, env: Env): Promise<Response> {
  try {
    const match = PATH.exec(new URL(request.url).pathname);
    if (!match) throw new AppError(404, "NOT_FOUND", "Not found");
    const params = liveProgramParamsSchema.safeParse({
      eventSlug: decodeURIComponent(match[1]),
      roomId: decodeURIComponent(match[2]),
    });
    if (!params.success)
      throw new AppError(404, "LIVE_LOCATION_CHAT_NOT_FOUND", "This location has no sessions on the approved agenda.");
    assertLiveSocketHandshake(request, LIVE_ROOM_PROTOCOL);
    await limitLiveSocketAdmissions(request, env, "chat");
    const rooms = env.LIVE_SESSION_ROOMS;
    if (!rooms) throw new AppError(503, "LIVE_ROOMS_UNAVAILABLE", "Live session rooms are not available.");
    try {
      if (offeredOverlayToken(request) !== null)
        throw new AppError(403, "LIVE_LOCATION_CHAT_SOURCE", "A browser source cannot join a location's chat.");
      const sessionClaims = await liveSocketSignIn(request, env);
      const ask = async (eventId: string) => {
        const record = await readLiveLocationChat(env.DB, eventId, params.data.roomId);
        const join = liveLocationChatJoinSchema.parse({
          eventId,
          scope: liveLocationChatScope(record),
          sessionClaims,
          readBookmark: env.DB.getBookmark?.() ?? sessionClaims.state,
        });
        return rooms.getByName(liveLocationChatName(eventId, record.roomId, record.day)).fetch(
          new Request("https://live-session-room/chat/connect", {
            headers: { upgrade: "websocket", [LIVE_LOCATION_CHAT_JOIN_HEADER]: JSON.stringify(join) },
          }),
        );
      };
      const event = await liveEventId(env.DB, params.data.eventSlug);
      try {
        return await liveRoomJoinAnswer(await ask(event.id));
      } catch (error) {
        // An event id kept from an earlier socket is read again once when the location is not found under it.
        if (!event.kept || !isAppError(error) || error.status !== 404) throw error;
        const current = await liveEventId(env.DB, params.data.eventSlug, { fresh: true });
        if (current.id === event.id) throw error;
        return await liveRoomJoinAnswer(await ask(current.id));
      }
    } catch (error) {
      if (isAppError(error) && error.status >= 400 && error.status < 500)
        return refusedLiveSocket(error, LIVE_ROOM_PROTOCOL);
      throw error;
    }
  } catch (error) {
    return failedLiveSocket(request, error, LIVE_ROOM_PROTOCOL);
  }
}
