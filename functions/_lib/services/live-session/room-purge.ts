import { eventLiveChatSettings, liveChatKeptUntil } from "../../../../assets/shared/live-chat-retention";
import { first } from "../../db/queries";
import type { DatabaseLike } from "../../types";
import { parseJsonSafe } from "../../utils/json";
import { anonymizedLiveParticipantIds } from "./room-erasure";
import { liveRoomPeople } from "./room-participant-activity";
import type { LiveRoomSql } from "./room-sql";

/** How often a room kept past its week checks the event's setting again, so a shorter choice applies within a day. */
const LIVE_ROOM_RECHECK_MS = 24 * 60 * 60 * 1000;

/** When the room erases its storage under the event's current setting, as epoch milliseconds. */
async function readLiveRoomKeptUntil(db: DatabaseLike, eventId: string, endAt: string): Promise<number> {
  const row = await first<{ settings_json: string | null }>(db, "SELECT settings_json FROM events WHERE id=?", [
    eventId,
  ]);
  const settings = parseJsonSafe<Record<string, unknown>>(row?.settings_json ?? null, {});
  return liveChatKeptUntil(endAt, eventLiveChatSettings(settings).keepDays);
}

/**
 * A room's session is a week over: everyone still connected is let go, and
 * the room erases its storage. When its event keeps live sessions longer, the
 * room keeps everything it holds and checks the setting again daily until that
 * time is up. Each check also forgets everyone anonymized since: a vote or a
 * ballot never reaches D1, so no erasure request names the rooms that hold it.
 * Answers whether the room erased everything.
 */
export async function purgeLiveRoom(
  ctx: Pick<DurableObjectState, "getWebSockets" | "storage">,
  db: DatabaseLike,
  room: { eventId: string; endAt: string } | null,
  sql: LiveRoomSql,
  forget: (userId: string) => Promise<void>,
): Promise<boolean> {
  for (const socket of ctx.getWebSockets()) {
    try {
      socket.close(1001, "This session's room has closed");
    } catch {
      // Already closed.
    }
  }
  const keepUntil = room ? await readLiveRoomKeptUntil(db, room.eventId, room.endAt) : 0;
  if (Date.now() < keepUntil) {
    // Set before forgetting, which brings the alarm forward when it leaves changes to copy.
    await ctx.storage.setAlarm(Math.min(keepUntil, Date.now() + LIVE_ROOM_RECHECK_MS));
    for (const userId of await anonymizedLiveParticipantIds(db, liveRoomPeople(sql))) await forget(userId);
    return false;
  }
  await ctx.storage.deleteAll();
  sql.erased();
  return true;
}

/** Whether a room's chat may be erased: never while it is still open on schedule. */
export function liveChatErasable(scope: { closesAt: number } | null): boolean {
  return !scope || Date.now() >= scope.closesAt;
}
