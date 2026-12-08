import { AppError } from "../../errors";
import type { DatabaseLike } from "../../types";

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
