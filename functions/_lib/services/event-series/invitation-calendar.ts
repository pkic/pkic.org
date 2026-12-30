/** The same bounded recurring calendar snapshot for manual and automatic delivery. */
import { MEETING_CALENDAR_OCCURRENCE_LIMIT } from "../../../../assets/shared/meeting-calendar-policy";
import { batchFirst, batchRows } from "../../db/pagination";
import { AppError } from "../../errors";
import type { DatabaseLike, D1StatementResult } from "../../types";
import { CALENDAR_OCCURRENCE_WINDOW_SQL } from "./calendar-schedule";
import type { SeriesCalendar, SeriesCalendarOccurrence } from "./series-calendar";

export function prepareInvitationCalendar(db: DatabaseLike, seriesId: string, now: string) {
  const series = db
    .prepare(
      `SELECT series.id,series.active,series.event_id,event.owner_group_id,owner.slug AS owner_group_slug,
 event.name AS event_name,series.starts_at,series.recurrence_rule,series.duration_minutes,series.timezone,series.location,
 series.calendar_revision,series.calendar_through FROM event_series series JOIN events event ON event.id=series.event_id
 JOIN groups owner ON owner.id=event.owner_group_id WHERE series.id=?`,
    )
    .bind(seriesId);
  const occurrences = db
    .prepare(
      `SELECT occurrence.id,occurrence.starts_at,occurrence.updated_at,
 COALESCE(occurrence.recurrence_id,occurrence.starts_at) AS recurrence_id,occurrence.ends_at,occurrence.status,
 COALESCE(occurrence.location_override,series.location) AS location FROM event_occurrences occurrence
 JOIN event_series series ON series.id=occurrence.series_id WHERE series.id=? AND ${CALENDAR_OCCURRENCE_WINDOW_SQL}
 ORDER BY recurrence_id LIMIT ?`,
    )
    .bind(seriesId, new Date(Date.parse(now) - 30 * 86400_000).toISOString(), MEETING_CALENDAR_OCCURRENCE_LIMIT + 1);
  return {
    statements: [series, occurrences],
    decode(results: D1StatementResult[]) {
      const row = batchFirst<SeriesCalendar & { active: number }>(results[0]);
      if (!row) throw new AppError(404, "EVENT_SERIES_NOT_FOUND", "Meeting series not found");
      const dates = batchRows<SeriesCalendarOccurrence & { updated_at: string }>(results[1]);
      if (dates.length > MEETING_CALENDAR_OCCURRENCE_LIMIT)
        throw new AppError(422, "MEETING_CALENDAR_TOO_LARGE", "The calendar exceeds the supported occurrence horizon");
      return { series: row, occurrences: dates };
    },
  };
}
export async function loadInvitationCalendar(db: DatabaseLike, seriesId: string, now: string) {
  const read = prepareInvitationCalendar(db, seriesId, now);
  return read.decode(await db.batch(read.statements));
}
