import { LIVE_ROOM_PROTOCOL } from "../../../../assets/shared/schemas/live-session-room";
import { liveRoomPurgeAt } from "../../../../assets/shared/live-session-policy";
import type { LiveRoomAccessLease } from "./room-access-lease";
import { liveRoomAdmissionSchema } from "./room-admission";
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
export async function connectLiveOccurrence(admitted: unknown, parts: LiveOccurrenceConnection): Promise<Response> {
  try {
    return await openLiveOccurrence(admitted, parts);
  } catch (error) {
    const fields = validationFaultFields(error);
    if (fields) console.error("[live room] Connect failed on stored or admitted data:", JSON.stringify(fields));
    throw error;
  }
}

async function openLiveOccurrence(admitted: unknown, parts: LiveOccurrenceConnection): Promise<Response> {
  const admission = liveRoomAdmissionSchema.parse(admitted);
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
