import {
  RSVP_FAR_ACTION_DELAY_HOURS,
  RSVP_FAR_EVENT_LEAD_HOURS,
  RSVP_MID_ACTION_DELAY_HOURS,
  RSVP_NEAR_ACTION_DELAY_HOURS,
  RSVP_NEAR_EVENT_LEAD_HOURS,
  RSVP_WARNING_DELAY_HOURS,
} from "../../../../assets/shared/constants/rsvp-enforcement";
import { eventDayOptionAccessSql } from "../event-attendance-option-sql";
import { prepareQueueEmailStatement } from "../../email/outbox";
import type { DatabaseLike, Env, StatementLike } from "../../types";
import { nowIso } from "../../utils/time";
import { isAuditChangeGuardFailure, prepareAuditLogAfterOneChange } from "../audit";
import { registrationManagementEmailData } from "../registrations/capability-urls";
import type { RsvpEnforcementCandidate } from "./candidates";
import { HAS_NEWER_ACCEPT_SQL, rsvpOutboxId, rsvpOutboxKey } from "../../db/calendar-rsvp-policy";
import { resolveAppBaseUrl } from "../../config";
import { first } from "../../db/queries";

async function managementEmailData(candidate: RsvpEnforcementCandidate, env: Env) {
  return registrationManagementEmailData(
    resolveAppBaseUrl(env),
    {
      slug: candidate.event_slug,
      base_path: candidate.event_base_path,
      starts_at: candidate.event_starts_at,
      settings_json: candidate.event_settings_json,
      visibility: candidate.event_visibility,
    },
    { id: candidate.registration_id, user_id: candidate.user_id, manage_link_secret: candidate.manage_link_secret },
    candidate.user_email,
  );
}

function actionDueAt(candidate: RsvpEnforcementCandidate, warningSentAt: string): string {
  const warningTime = Date.parse(warningSentAt);
  const dayStart = candidate.day_starts_at ? Date.parse(candidate.day_starts_at) : Number.NaN;
  const leadHours = Number.isFinite(dayStart) ? (dayStart - warningTime) / 3_600_000 : 0;
  const delayHours =
    leadHours > RSVP_FAR_EVENT_LEAD_HOURS
      ? RSVP_FAR_ACTION_DELAY_HOURS
      : leadHours > RSVP_NEAR_EVENT_LEAD_HOURS
        ? RSVP_MID_ACTION_DELAY_HOURS
        : RSVP_NEAR_ACTION_DELAY_HOURS;
  return new Date(warningTime + delayHours * 3_600_000).toISOString();
}

export async function ignoreRsvpCandidate(
  db: DatabaseLike,
  candidate: RsvpEnforcementCandidate,
  reason: "ignored_newer_accept" | "ignored_unresolved_day" | "ignored_no_longer_in_person",
): Promise<boolean> {
  let extraPredicate = "1 = 1";
  if (reason === "ignored_newer_accept") extraPredicate = `EXISTS (${HAS_NEWER_ACCEPT_SQL})`;
  if (reason === "ignored_unresolved_day") {
    extraPredicate = `(
      event_day_id IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM event_days ed
        WHERE ed.id = calendar_rsvp_events.event_day_id AND ed.starts_at IS NOT NULL
      )
    )`;
  }
  if (reason === "ignored_no_longer_in_person") {
    extraPredicate = `event_day_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM registration_day_attendance rda JOIN event_days ed ON ed.id=rda.event_day_id
      WHERE rda.registration_id = calendar_rsvp_events.registration_id
        AND rda.event_day_id = calendar_rsvp_events.event_day_id
        AND ${eventDayOptionAccessSql("ed", "rda.attendance_type")} = 'physical'
    )`;
  }
  const at = nowIso();
  const bindings =
    reason === "ignored_newer_accept" ? [at, reason, at, candidate.id, candidate.id] : [at, reason, at, candidate.id];
  try {
    await db.batch([
      db
        .prepare(
          `UPDATE calendar_rsvp_events
           SET action_executed_at = ?, action_taken = ?, updated_at = ?
           WHERE id = ? AND action_executed_at IS NULL AND ${extraPredicate}`,
        )
        .bind(...bindings),
      prepareAuditLogAfterOneChange(
        db,
        "system",
        null,
        "rsvp_candidate_ignored",
        "calendar_rsvp_event",
        candidate.id,
        {
          registration_id: candidate.registration_id,
          event_day_id: candidate.event_day_id,
          reason,
        },
        at,
      ),
    ]);
    return true;
  } catch (error) {
    if (isAuditChangeGuardFailure(error)) return false;
    throw error;
  }
}

/** Records an unauthenticated email-delivery signal without changing attendance. */
export async function recordRsvpDeliveryBounce(
  db: DatabaseLike,
  candidate: RsvpEnforcementCandidate,
): Promise<boolean> {
  const at = nowIso();
  try {
    await db.batch([
      db
        .prepare(
          `UPDATE calendar_rsvp_events
           SET action_executed_at = ?, action_taken = 'recorded_delivery_bounce', updated_at = ?
           WHERE id = ? AND response_status = 'bounced' AND action_executed_at IS NULL`,
        )
        .bind(at, at, candidate.id),
      prepareAuditLogAfterOneChange(
        db,
        "system",
        null,
        "rsvp_delivery_bounce_recorded",
        "calendar_rsvp_event",
        candidate.id,
        {
          registration_id: candidate.registration_id,
          event_day_id: candidate.event_day_id,
          attendance_changed: false,
        },
        at,
      ),
    ]);
    return true;
  } catch (error) {
    if (isAuditChangeGuardFailure(error)) return false;
    throw error;
  }
}

export async function sendRsvpWarning(
  db: DatabaseLike,
  env: Env,
  candidate: RsvpEnforcementCandidate,
): Promise<boolean> {
  // Persist a distinct cycle even when provider corrections arrive within the same millisecond.
  const prefix = rsvpOutboxKey("warning", candidate.id);
  const previous = await first<{ created_at: string }>(
    db,
    `SELECT created_at FROM email_outbox
     WHERE idempotency_key >= ? AND idempotency_key < ?
     ORDER BY idempotency_key DESC LIMIT 1`,
    [prefix, `${prefix};`],
  );
  const at = new Date(Math.max(Date.now(), previous ? Date.parse(previous.created_at) + 1 : 0)).toISOString();
  const dueAt = actionDueAt(candidate, at);
  const management = await managementEmailData(candidate, env);
  const queued = prepareQueueEmailStatement(
    db,
    {
      outboxId: await rsvpOutboxId("warning", candidate.id, at),
      idempotencyKey: rsvpOutboxKey("warning", candidate.id, at),
      templateKey: "rsvp_warning",
      eventId: candidate.event_id,
      recipientUserId: candidate.user_id,
      recipientEmail: candidate.user_email,
      data: {
        firstName: candidate.first_name ?? "",
        event_name: candidate.event_name,
        event_day: candidate.day_label ?? candidate.day_date ?? "",
        ...management,
        __rsvpWarning: { id: candidate.id, warningSentAt: at },
        manage_url: management.manageUrl,
      },
      messageType: "transactional",
    },
    at,
  );
  const statements: StatementLike[] = [
    db
      .prepare(
        `UPDATE calendar_rsvp_events
         SET warning_sent_at = ?, action_due_at = ?, updated_at = ?
         WHERE id = ?
           AND action_executed_at IS NULL
           AND warning_sent_at IS NULL
           AND received_at = ? AND response_status = ? AND event_day_id = ?
           AND event_day_id IS NOT NULL
           AND response_status IN ('declined', 'tentative')
           AND julianday(received_at) <= julianday('now', '-' || ? || ' hours')
           AND NOT EXISTS (${HAS_NEWER_ACCEPT_SQL})`,
      )
      .bind(
        at,
        dueAt,
        at,
        candidate.id,
        candidate.received_at,
        candidate.response_status,
        candidate.event_day_id,
        RSVP_WARNING_DELAY_HOURS,
        candidate.id,
      ),
    prepareAuditLogAfterOneChange(
      db,
      "system",
      null,
      "rsvp_warning_sent",
      "calendar_rsvp_event",
      candidate.id,
      { registration_id: candidate.registration_id, event_day_id: candidate.event_day_id },
      at,
    ),
    queued.statement,
  ];
  try {
    await db.batch(statements);
    return true;
  } catch (error) {
    if (isAuditChangeGuardFailure(error)) return false;
    throw error;
  }
}
