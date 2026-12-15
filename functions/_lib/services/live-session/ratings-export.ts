import {
  LIVE_RATING_FEEDBACK_FIELDS,
  LIVE_RATING_SCORES,
  liveRatingSummary,
} from "../../../../assets/shared/live-session-rating";
import { LIVE_RATINGS_MAX_BYTES } from "../../../../assets/shared/schemas/event-live-ratings";
import { boundedCsvWriter } from "../../csv";
import { all } from "../../db/queries";
import { AppError } from "../../errors";
import type { AuthAdmin, DatabaseLike, Env } from "../../types";
import { nowIso } from "../../utils/time";
import { prepareScopedAuditLog } from "../audit";
import { liveRooms } from "./chat-archive";
import { LIVE_PARTICIPATION_MAX_ROOMS } from "./participation-export";
import { liveRoomName } from "./room-admission";

interface TallyRow {
  occurrence_id: string;
  session: string;
  start_at: string | null;
  room: string | null;
  score: number;
  vote_count: number;
}

/** Five stars first, as people read a rating. */
const SCORES = [...LIVE_RATING_SCORES].reverse();

/**
 * How attendees rated each session, one CSV row per session, followed by a row per comment. Both are read from the
 * session's room; once it erased its live session data, only the counts remain, in the durable copy in D1. A
 * comment carries its stars and never its author.
 */
export async function exportEventLiveRatings(
  db: DatabaseLike,
  env: Pick<Env, "LIVE_SESSION_ROOMS">,
  actor: AuthAdmin,
  eventId: string,
): Promise<string> {
  const namespace = liveRooms(env);
  const rows = await all<TallyRow>(
    db,
    `SELECT tally.occurrence_id, session.title AS session, session.start_at, room.name AS room, tally.score, tally.vote_count
     FROM event_session_rating_tallies tally
     JOIN event_agenda_occurrences session ON session.id = tally.occurrence_id AND session.event_id = tally.event_id
     LEFT JOIN event_agenda_rooms room ON room.id = session.room_id
     WHERE tally.event_id = ? AND tally.vote_count > 0
     ORDER BY session.start_at, tally.occurrence_id, tally.score`,
    [eventId],
  );
  const sessions = new Map<string, TallyRow[]>();
  for (const row of rows) sessions.set(row.occurrence_id, [...(sessions.get(row.occurrence_id) ?? []), row]);
  // One room is read per rated session; more than one request handles is refused whole.
  if (sessions.size > LIVE_PARTICIPATION_MAX_ROOMS)
    throw new AppError(413, "LIVE_RATINGS_TOO_MANY_ROOMS", "This event has too many rated sessions for one download.");
  const csv = boundedCsvWriter(LIVE_RATINGS_MAX_BYTES);
  csv.push([
    "Session",
    "Session start (UTC)",
    "Room",
    "Type",
    "Ratings",
    "Average stars",
    ...SCORES.map((score) => (score === 1 ? "1 star" : `${score} stars`)),
    "Stars given",
    ...LIVE_RATING_FEEDBACK_FIELDS.map((field) => field.label),
  ]);
  let comments = 0;
  for (const [occurrenceId, tallies] of sessions) {
    const { session, start_at, room } = tallies[0];
    const place = [session, start_at ?? "", room ?? ""];
    const held = await namespace.getByName(liveRoomName(eventId, occurrenceId)).ratings();
    const scores = held?.scores ?? tallies.map((row) => ({ score: row.score, votes: row.vote_count }));
    const { ratings, average } = liveRatingSummary(scores);
    if (!ratings) continue;
    csv.push([
      ...place,
      "Session",
      String(ratings),
      String(average ?? ""),
      ...SCORES.map((score) => String(scores.find((entry) => entry.score === score)?.votes ?? 0)),
      "",
      ...LIVE_RATING_FEEDBACK_FIELDS.map(() => ""),
    ]);
    for (const comment of held?.feedback ?? []) {
      const answers = JSON.parse(comment.answers_json) as Record<string, string | undefined>;
      comments += 1;
      csv.push([
        ...place,
        "Comment",
        "",
        "",
        ...SCORES.map(() => ""),
        String(comment.score),
        ...LIVE_RATING_FEEDBACK_FIELDS.map((field) => answers[field.key] ?? ""),
      ]);
    }
  }
  await db.batch([
    prepareScopedAuditLog(
      db,
      { type: "event", id: eventId },
      "user",
      actor.id,
      "live_session.ratings.exported",
      "event",
      eventId,
      { sessions: sessions.size, comments },
      nowIso(),
    ),
  ]);
  return csv.toString();
}
