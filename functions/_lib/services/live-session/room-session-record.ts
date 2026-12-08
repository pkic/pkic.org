import { isAppError } from "../../errors";
import type { DatabaseLike } from "../../types";
import { readLiveRoomSession, type LiveRoomSessionRecord } from "./room-session";

const reading = new WeakMap<object, { key: string; record: Promise<LiveRoomSessionRecord> }>();

/**
 * A room's own session record, as D1 has it now. People who join while a read is in flight share it, so a
 * room whose pages all return together reads its record a few times, not once per page; a join after that
 * reads again, so a change to the agenda or a credit shows at the next join, as before. The record is the
 * same for every caller and holds no one's access: the room's access lease decides each person.
 */
export function liveRoomSessionRecord(
  room: object,
  db: DatabaseLike,
  eventId: string,
  occurrenceId: string,
): Promise<LiveRoomSessionRecord> {
  const key = `${eventId}:${occurrenceId}`;
  const running = reading.get(room);
  if (running?.key === key) return running.record;
  const entry = { key, record: readLiveRoomSession(db, eventId, occurrenceId, { people: true }) };
  reading.set(room, entry);
  const done = () => {
    if (reading.get(room) === entry) reading.delete(room);
  };
  entry.record.then(done, done);
  return entry.record;
}

/**
 * The record for a join the Worker found the session for. A room that restarts keeps its stored D1 cursor,
 * which may be older than the Worker's read: a session taken off the agenda and published again could then
 * be missing in the room's read alone. Such a miss is read once more from the bookmark of the Worker's read.
 */
export async function liveRoomSessionRecordForJoin(
  room: object,
  db: DatabaseLike,
  eventId: string,
  occurrenceId: string,
  found: (() => DatabaseLike) | null,
): Promise<LiveRoomSessionRecord> {
  try {
    return await liveRoomSessionRecord(room, db, eventId, occurrenceId);
  } catch (error) {
    if (!found || !isAppError(error) || error.status !== 404) throw error;
    return readLiveRoomSession(found(), eventId, occurrenceId, { people: true });
  }
}
