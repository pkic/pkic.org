import { AppError, isAppError } from "../../errors";
import type { DatabaseLike } from "../../types";
import { readLiveRoomSession } from "./room-session";

/** How long one isolate trusts the event id it read for a slug before it reads it again. */
const KEPT_MILLISECONDS = 60_000;
/** How soon a read that failed is tried again; the kept answer stands until then. */
const RETRY_MILLISECONDS = 20_000;
const KEPT_MAX = 64;

/**
 * One socket reads a kept answer again while the sockets arriving meanwhile keep it: one read a minute, not
 * one each. A Worker request cannot wait on another request's read, so the kept answer stands in for it. A
 * read that fails is tried again by a next socket after the retry delay, not by every socket at once: a D1
 * that is failing must not be read harder for it.
 */
async function renewing<Row>(entry: { at: number } | undefined, read: () => Promise<Row>): Promise<Row> {
  if (entry) entry.at = Date.now();
  try {
    return await read();
  } catch (error) {
    if (entry) entry.at = Date.now() - KEPT_MILLISECONDS + RETRY_MILLISECONDS;
    throw error;
  }
}
const kept = new Map<string, { id: string; at: number }>();

/**
 * The id of the event a live socket's address names. A slug is for people and for links; rooms are named by
 * id. Each isolate keeps the answer for a minute, so the sockets of one event do not each read D1 for it. A
 * kept id that the room no longer knows is read again by the caller with `fresh`.
 */
export async function liveEventId(
  db: DatabaseLike,
  slug: string,
  options: { fresh?: boolean } = {},
): Promise<{ id: string; kept: boolean }> {
  const known = kept.get(slug);
  if (!options.fresh && known && Date.now() - known.at < KEPT_MILLISECONDS) return { id: known.id, kept: true };
  const row = await renewing(known, () =>
    db.prepare("SELECT id FROM events WHERE slug = ?").bind(slug).first<{ id: string }>(),
  );
  if (!row) {
    kept.delete(slug);
    throw new AppError(404, "EVENT_NOT_FOUND", `Event '${slug}' not found`);
  }
  if (kept.size >= KEPT_MAX) kept.clear();
  kept.set(slug, { id: row.id, at: Date.now() });
  return { id: row.id, kept: false };
}

const KNOWN_MAX = 1024;
const known = new Map<string, { bookmark: string | null; at: number }>();

/**
 * Refuses a session the event's approved agenda does not hold, before a room is named for it: a room named
 * for a made-up session would be created and keep its storage. Each isolate reads a session once a minute
 * and remembers meanwhile that it exists. Answers the bookmark of the read that found the session, kept
 * with it: a new room reading from that bookmark sees the session too, also when this request read nothing
 * itself.
 */
export async function assertLiveOccurrenceKnown(
  db: DatabaseLike,
  eventId: string,
  occurrenceId: string,
): Promise<string | null> {
  const key = `${eventId}:${occurrenceId}`;
  const found = known.get(key);
  if (found && Date.now() - found.at < KEPT_MILLISECONDS) return found.bookmark;
  try {
    await renewing(found, () => readLiveRoomSession(db, eventId, occurrenceId));
  } catch (error) {
    // Only an agenda that no longer holds the session ends what is kept; a failed read does not.
    if (isAppError(error) && error.status === 404) known.delete(key);
    throw error;
  }
  const bookmark = db.getBookmark?.() ?? null;
  if (known.size >= KNOWN_MAX) known.clear();
  known.set(key, { bookmark, at: Date.now() });
  return bookmark;
}

/**
 * Forgets a session the room did not find, so the next socket reads it again instead of trusting what is
 * kept: the session was withdrawn, or the room's read is behind the Worker's.
 */
export function forgetLiveOccurrence(eventId: string, occurrenceId: string): void {
  known.delete(`${eventId}:${occurrenceId}`);
}
