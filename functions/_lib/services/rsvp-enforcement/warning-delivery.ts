import { rsvpOutboxKeySql } from "../../db/calendar-rsvp-policy";

/** The same owned warning and full response window must hold at selection and commit. */
export function rsvpWarningReceiptSql(rsvp = "calendar_rsvp_events"): string {
  const key = rsvpOutboxKeySql("warning", `${rsvp}.id`, `${rsvp}.warning_sent_at`);
  const legacyKey = rsvpOutboxKeySql("warning", `${rsvp}.id`);
  return `EXISTS (
    SELECT 1 FROM email_outbox warning
    JOIN registrations warned_registration ON warned_registration.id = ${rsvp}.registration_id
    WHERE warning.idempotency_key IN (${key}, ${legacyKey})
      AND warning.created_at = ${rsvp}.warning_sent_at
      AND warning.template_key = 'rsvp_warning'
      AND warning.event_id = warned_registration.event_id
      AND warning.recipient_user_id = warned_registration.user_id
      AND warning.status IN ('sent', 'delivered')
      AND warning.sent_at IS NOT NULL
      AND julianday(${rsvp}.action_due_at) > julianday(${rsvp}.warning_sent_at)
      AND julianday(warning.sent_at) + julianday(${rsvp}.action_due_at) - julianday(${rsvp}.warning_sent_at) <= julianday('now')
  )`;
}
