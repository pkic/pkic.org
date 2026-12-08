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
