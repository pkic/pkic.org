import { AppError } from "../../errors";
import type { DatabaseLike } from "../../types";
import { readLiveRoomSession } from "./room-session";

/** How long one isolate trusts the event id it read for a slug before it reads it again. */
const KEPT_MILLISECONDS = 60_000;
const KEPT_MAX = 64;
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
  const row = await db.prepare("SELECT id FROM events WHERE slug = ?").bind(slug).first<{ id: string }>();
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
 * and remembers meanwhile that it exists; a session withdrawn since is refused by its room. Answers the
 * bookmark of the read that found the session, kept with it: a room reading from that bookmark sees the
 * session too, also when this request read nothing itself.
 */
export async function assertLiveOccurrenceKnown(
  db: DatabaseLike,
  eventId: string,
  occurrenceId: string,
): Promise<string | null> {
  const key = `${eventId}:${occurrenceId}`;
  const found = known.get(key);
  if (found && Date.now() - found.at < KEPT_MILLISECONDS) return found.bookmark;
  known.delete(key);
  await readLiveRoomSession(db, eventId, occurrenceId);
  const bookmark = db.getBookmark?.() ?? null;
  if (known.size >= KNOWN_MAX) known.clear();
  known.set(key, { bookmark, at: Date.now() });
  return bookmark;
}
