import { LIVE_ROOM_PROTOCOL } from "../../../../assets/shared/schemas/live-session-room";
import { liveRoomPurgeAt } from "../../../../assets/shared/live-session-policy";
import type { LiveRoomAccessLease } from "./room-access-lease";
import {
  LIVE_ROOM_ADMISSION_HEADER,
  LIVE_ROOM_JOIN_HEADER,
  LIVE_ROOM_REFUSAL_HEADER,
  liveRoomAdmissionSchema,
  liveRoomJoinSchema,
  liveRoomRefusalSchema,
  type LiveRoomAdmissionMessage,
  type LiveRoomParticipant,
} from "./room-admission";
import { liveRoomSessionRecord } from "./room-session-record";
import { AppError } from "../../errors";
import type { LiveRoomBroadcast } from "./room-broadcast";
import { refreshLiveCreditCopies } from "./room-credit-refresh";
import type { LiveRoomDatabaseSession } from "./room-database-session";
import type { LiveRoomGraphics } from "./room-graphics";
import type { LiveRoomPresence } from "./room-presence";
import type { LiveRoomStore } from "./room-store";
import { LIVE_TICKER_REFRESH_MS } from "./room-ticker";
import { validationFaultFields } from "../../logging";

interface LiveOccurrenceConnection {
  ctx: DurableObjectState;
  store: LiveRoomStore;
  access: LiveRoomAccessLease;
  broadcast: LiveRoomBroadcast;
  graphics: LiveRoomGraphics;
  presence: LiveRoomPresence;
  databaseSession: LiveRoomDatabaseSession;
  scheduleAlarm(at: number): Promise<void>;
}

/**
 * Opens the occurrence socket and sends its first authorized snapshot. A
 * validation fault is logged with the fields it rejected before it leaves the
 * room: the Worker only receives a bare "ZodError".
 */
export async function connectLiveOccurrence(request: Request, parts: LiveOccurrenceConnection): Promise<Response> {
  try {
    return await openLiveOccurrence(request, parts);
  } catch (error) {
    const fields = validationFaultFields(error);
    if (fields) console.error("[live room] Connect failed on stored or admitted data:", JSON.stringify(fields));
    throw error;
  }
}

/** The admission of a join the Worker only verified the sign-in token of, or the refusal for it to close with. */
type DecidedAdmission = Omit<LiveRoomAdmissionMessage, "participant"> & { participant: LiveRoomParticipant };

/**
 * A signed-in person asking to join. The room reads its session record, kept for a short while, and decides
 * the person in the lease's shared read: no socket is opened, and nothing of the room is sent, before that.
 */
async function decideLiveOccurrenceJoin(
  asked: string,
  parts: LiveOccurrenceConnection,
): Promise<DecidedAdmission | Response> {
  const join = liveRoomJoinSchema.parse(JSON.parse(asked));
  parts.databaseSession.seedBookmark(join.sessionClaims.state);
  try {
    const record = await liveRoomSessionRecord(parts.store, parts.databaseSession, join.eventId, join.occurrenceId);
    const decision = await parts.access.join(
      { eventId: join.eventId, session: { occurrenceId: join.occurrenceId } },
      { role: "attendee", userId: join.sessionClaims.sub, name: null, sessionClaims: join.sessionClaims },
    );
    if (!decision.ok) throw decision.error;
    return {
      eventId: join.eventId,
      session: record.session,
      roomIds: record.roomIds,
      participant: decision.participant,
    };
  } catch (error) {
    if (!(error instanceof AppError) || error.status < 400 || error.status >= 500) throw error;
    const refusal = liveRoomRefusalSchema.parse({ status: error.status, code: error.code, message: error.message });
    return Response.json(refusal, { status: error.status, headers: { [LIVE_ROOM_REFUSAL_HEADER]: "1" } });
  }
}

async function openLiveOccurrence(request: Request, parts: LiveOccurrenceConnection): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return new Response("Expected a WebSocket upgrade", { status: 426 });
  const asked = request.headers.get(LIVE_ROOM_JOIN_HEADER);
  const admission =
    asked === null
      ? liveRoomAdmissionSchema.parse(JSON.parse(request.headers.get(LIVE_ROOM_ADMISSION_HEADER) ?? ""))
      : await decideLiveOccurrenceJoin(asked, parts);
  if (admission instanceof Response) return admission;
  parts.databaseSession.seedBookmark(admission.readBookmark ?? admission.participant.sessionClaims?.state);
  parts.store.saveSession(admission.eventId, admission.session, admission.roomIds);
  for (const message of refreshLiveCreditCopies(parts.store, admission.session)) await parts.broadcast.all(message);
  await parts.graphics.initialize();
  await parts.scheduleAlarm(Math.min(liveRoomPurgeAt(admission.session.endAt), Date.now() + LIVE_TICKER_REFRESH_MS));
  const { 0: client, 1: server } = new WebSocketPair();
  parts.ctx.acceptWebSocket(server, [admission.participant.role]);
  server.serializeAttachment(admission.participant);
  await parts.access.admit(server);
  const refreshAt = parts.access.nextRefreshAt();
  if (refreshAt !== null) await parts.scheduleAlarm(refreshAt);
  const snapshot = await parts.broadcast.snapshot(server, admission.session);
  if (snapshot !== null && server.readyState === WebSocket.OPEN) server.send(snapshot);
  if (admission.participant.role === "operator") await parts.broadcast.operatorsChanged();
  parts.presence.joined(server, admission.participant);
  if (admission.participant.role === "overlay") await parts.broadcast.sourcesChanged();
  return new Response(null, {
    status: 101,
    webSocket: client,
    headers: { "sec-websocket-protocol": LIVE_ROOM_PROTOCOL },
  });
}
