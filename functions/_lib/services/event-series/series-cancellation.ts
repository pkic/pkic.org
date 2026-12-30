/** Cancel a series and notify the exact invitation snapshot in one guarded command. */
import type { EventSeries } from "../../../../assets/shared/schemas/event-series";
import { isAuthorizationGuardFailure, prepareAuthorizationGuard } from "../../db/authorization-guard";
import { first } from "../../db/queries";
import { AppError } from "../../errors";
import type { AuthAdmin, DatabaseLike } from "../../types";
import { nowIso } from "../../utils/time";
import { isAuditChangeGuardFailure, prepareScopedAuditLogAfterOneChange } from "../audit";
import { prepareMeetingAgendaSchedule, rethrowMeetingAgendaScheduleFailure } from "./agenda-intervals";
import { prepareCalendarRevision } from "./calendar-schedule";
import { commitEventResourceManagementBatch } from "./management";
import { prepareSeriesCancellationNotifications, type OccurrenceNotificationOptions } from "./occurrence-notifications";
import { getEventSeriesById } from "./record";
import { getManagedGroupEventSeries } from "./series";

export async function cancelGroupEventSeries(
  db: DatabaseLike,
  actor: AuthAdmin,
  groupIdOrSlug: string,
  seriesId: string,
  expectedUpdatedAt: string,
  notify?: OccurrenceNotificationOptions,
): Promise<{ series: EventSeries; cancelledOccurrences: number }> {
  const { series: existing, context } = await getManagedGroupEventSeries(db, actor, groupIdOrSlug, seriesId);
  if (existing.updatedAt !== expectedUpdatedAt) {
    throw new AppError(409, "EVENT_SERIES_CHANGED", "The meeting series changed; reload before cancelling");
  }
  const now = nowIso();
  // Capture monotonic recipient revisions before preparing the cancellation notices.
  const upcoming = await first<{ count: number; invitation_rounds: number }>(
    db,
    "SELECT COUNT(*) AS count, COALESCE(SUM(invitations_round), 0) AS invitation_rounds FROM event_occurrences WHERE series_id = ? AND status = 'scheduled' AND ends_at > ?",
    [seriesId, now],
  );
  const cancelledOccurrences = upcoming?.count ?? 0;
  const notifications = notify
    ? await prepareSeriesCancellationNotifications(db, seriesId, existing.eventId, existing.eventName, now, notify)
    : [];
  try {
    await commitEventResourceManagementBatch(db, actor, context, "manage", [
      prepareAuthorizationGuard(db, {
        sql: `SELECT 1
                FROM event_series guarded_series
                JOIN events guarded_event ON guarded_event.id = guarded_series.event_id
               WHERE guarded_series.id = ?
                 AND MAX(guarded_series.updated_at, guarded_event.updated_at) = ?
                 AND EXISTS (
                   SELECT COUNT(*) FROM event_occurrences guarded_occurrence
                    WHERE guarded_occurrence.series_id = guarded_series.id
                      AND guarded_occurrence.status = 'scheduled' AND guarded_occurrence.ends_at > ?
                   HAVING COUNT(*) = ? AND COALESCE(SUM(guarded_occurrence.invitations_round), 0) = ?
                 )`,
        bindings: [seriesId, expectedUpdatedAt, now, cancelledOccurrences, upcoming?.invitation_rounds ?? 0],
      }),
      db
        .prepare(
          `UPDATE event_occurrences
              SET status = 'cancelled', calendar_sequence = calendar_sequence + 1, updated_at = ?
            WHERE series_id = ? AND status = 'scheduled' AND ends_at > ?`,
        )
        .bind(now, seriesId, now),
      db.prepare("UPDATE event_series SET active = 0, updated_at = ? WHERE id = ?").bind(now, seriesId),
      db
        .prepare(
          `UPDATE events SET
             starts_at = (SELECT MIN(starts_at) FROM event_occurrences WHERE series_id = ? AND status != 'cancelled'),
             ends_at = (SELECT MAX(ends_at) FROM event_occurrences WHERE series_id = ? AND status != 'cancelled'),
             updated_at = ? WHERE id = ?`,
        )
        .bind(seriesId, seriesId, now, existing.eventId),
      prepareScopedAuditLogAfterOneChange(
        db,
        { type: "group", id: context.groupId },
        "admin",
        actor.id,
        "event_series_cancelled",
        "event_series",
        seriesId,
        { cancelledOccurrences },
      ),
      ...notifications,
      ...prepareCalendarRevision(db, seriesId),
      ...prepareMeetingAgendaSchedule(db, existing.eventId, seriesId),
    ]);
  } catch (error) {
    rethrowMeetingAgendaScheduleFailure(error);
    if (isAuthorizationGuardFailure(error) || isAuditChangeGuardFailure(error)) {
      throw new AppError(409, "EVENT_SERIES_CHANGED", "The meeting series changed while it was being cancelled");
    }
    throw error;
  }
  const updated = await getEventSeriesById(db, seriesId);
  if (!updated) throw new AppError(404, "EVENT_SERIES_NOT_FOUND", "Meeting series not found");
  return { series: updated, cancelledOccurrences };
}
