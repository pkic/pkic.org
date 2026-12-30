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

const upcomingInvitationDatesSql = `SELECT id, invitations_round, calendar_sequence FROM event_occurrences
  WHERE series_id = ? AND status = 'scheduled' AND ends_at > ? ORDER BY id`;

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
  // Preserve date identity and monotonic recipient and calendar revisions.
  // Counts and round totals can collide when an invited date is replaced.
  const upcoming = await first<{ count: number; invitation_snapshot: string }>(
    db,
    `SELECT COUNT(*) AS count, json_group_array(json_array(id, invitations_round, calendar_sequence)) AS invitation_snapshot
       FROM (${upcomingInvitationDatesSql})`,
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
                 AND (SELECT json_group_array(json_array(id, invitations_round, calendar_sequence))
                        FROM (${upcomingInvitationDatesSql})) = ?`,
        bindings: [seriesId, expectedUpdatedAt, seriesId, now, upcoming?.invitation_snapshot ?? "[]"],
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
