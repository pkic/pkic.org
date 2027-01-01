/**
 * One short reminder before a meeting starts, to everyone who accepted it.
 *
 * It is the same message with the same sign-in link for everybody, so it goes out as a few BCC envelopes rather
 * than one email per person. The outbox is the only record: its idempotency key names the start time and the
 * date, which is what keeps a reminder from being queued twice and what lets a moved meeting be reminded again.
 */
import { meetingEntryUrl } from "../../../../assets/shared/meeting-entry-navigation";
import {
  DEFAULT_MEETING_REMINDER_POLICY,
  MEETING_REMINDER_TEMPLATE_KEY,
} from "../../../../assets/shared/schemas/meeting-reminders";
import { accountAddressSignsInSql } from "../../auth/email-sign-in-policy";
import { batchRows } from "../../db/pagination";
import { all } from "../../db/queries";
import { hasD1QueryCapacity, type D1QueryBudget } from "../../db/query-budget";
import { outboundEmailSender, type OutboundEmailSenderConfig } from "../../email/outbound-message";
import { prepareBulkQueueEmailChunkStatements } from "../../email/outbox-queue";
import { emailInstant, emailPlainText } from "../../email/plain-text";
import type { DatabaseLike } from "../../types";
import { uuid } from "../../utils/ids";
import { nowIso } from "../../utils/time";
import { invitedSubjectSql } from "./invitation-access";

/** Cloudflare permits 50 combined recipients; one is the visible sender address. */
const BCC_CHUNK_SIZE = 49;
const MEETINGS_PER_PASS = 20;
const DAY_MS = 86_400_000;
const KEY_PREFIX = `${MEETING_REMINDER_TEMPLATE_KEY}:`;

interface DueMeeting {
  id: string;
  starts_at: string;
  event_id: string;
  event_name: string;
  timezone: string;
}

/** The latest answer for this date is an acceptance, and the person may still attend and still owns the address. */
const ACCEPTED_SQL = `SELECT accepted.email FROM (
    SELECT rsvp.occurrence_id, rsvp.attendee_email AS email, rsvp.user_id
      FROM event_occurrence_rsvps rsvp
     WHERE rsvp.occurrence_id = ?1 AND rsvp.response_status = 'accepted'
    UNION
    SELECT occurrence.id, series_rsvp.attendee_email, delivery.user_id
      FROM event_occurrences occurrence
      JOIN event_series_rsvps series_rsvp ON series_rsvp.series_id = occurrence.series_id
       AND series_rsvp.response_status = 'accepted'
      JOIN event_series_calendar_deliveries delivery ON delivery.series_id = occurrence.series_id
       AND delivery.recipient_email = series_rsvp.attendee_email AND delivery.cancelled = 0
     WHERE occurrence.id = ?1 AND NOT EXISTS (
       SELECT 1 FROM event_occurrence_rsvps rsvp
        WHERE rsvp.occurrence_id = ?1 AND rsvp.attendee_email = series_rsvp.attendee_email)
  ) accepted
  WHERE accepted.user_id IN (
      SELECT user_id FROM current_event_occurrence_subject_eligibility WHERE occurrence_id = ?1)
    AND ${invitedSubjectSql("accepted.occurrence_id", "accepted.user_id")}
    AND ${accountAddressSignsInSql("accepted.user_id", "accepted.email")}
  ORDER BY accepted.email`;

export async function runMeetingReminders(
  db: DatabaseLike,
  env: OutboundEmailSenderConfig,
  baseUrl: string,
  budget?: D1QueryBudget,
): Promise<{ queued: number }> {
  if (!hasD1QueryCapacity(budget, MEETINGS_PER_PASS + 10)) return { queued: 0 };
  const now = nowIso();
  const due = await all<DueMeeting>(
    db,
    `SELECT occurrence.id, occurrence.starts_at, event.id AS event_id, event.name AS event_name, series.timezone
       FROM event_occurrences occurrence
       JOIN event_series series ON series.id = occurrence.series_id AND series.active = 1
       JOIN events event ON event.id = series.event_id
      WHERE occurrence.status = 'scheduled' AND occurrence.starts_at > ? AND occurrence.starts_at <= ?
        AND COALESCE(json_extract(event.settings_json, '$.meetingReminderPolicy.enabled'), ?) = 1
        AND unixepoch(occurrence.starts_at) <= unixepoch(?)
          + 60 * COALESCE(json_extract(event.settings_json, '$.meetingReminderPolicy.minutesBefore'), ?)
        AND (EXISTS (SELECT 1 FROM event_occurrence_rsvps rsvp
              WHERE rsvp.occurrence_id = occurrence.id AND rsvp.response_status = 'accepted')
          OR EXISTS (SELECT 1 FROM event_series_rsvps rsvp
              WHERE rsvp.series_id = series.id AND rsvp.response_status = 'accepted'))
        AND NOT EXISTS (SELECT 1 FROM email_outbox reminder
              WHERE reminder.idempotency_key = ? || occurrence.starts_at || ':' || occurrence.id || ':0')
      ORDER BY occurrence.starts_at, occurrence.id LIMIT ?`,
    [
      now,
      new Date(Date.parse(now) + DAY_MS).toISOString(),
      DEFAULT_MEETING_REMINDER_POLICY.enabled ? 1 : 0,
      now,
      DEFAULT_MEETING_REMINDER_POLICY.minutesBefore,
      KEY_PREFIX,
      MEETINGS_PER_PASS,
    ],
  );
  const accepted = due.length ? await db.batch(due.map((meeting) => db.prepare(ACCEPTED_SQL).bind(meeting.id))) : [];
  const sender = outboundEmailSender(env, {}).email;
  let queued = 0;
  const envelopes = due.flatMap((meeting, index) => {
    const addresses = batchRows<{ email: string }>(accepted[index]).map((row) => row.email);
    queued += addresses.length;
    return Array.from({ length: Math.ceil(addresses.length / BCC_CHUNK_SIZE) }, (_, chunk) => ({
      outboxId: uuid(),
      idempotencyKey: `${KEY_PREFIX}${meeting.starts_at}:${meeting.id}:${String(chunk)}`,
      eventId: meeting.event_id,
      templateKey: MEETING_REMINDER_TEMPLATE_KEY,
      recipientEmail: sender,
      subject: null,
      messageType: "transactional" as const,
      data: {
        eventName: emailPlainText(meeting.event_name),
        startsAt: emailInstant(meeting.starts_at, meeting.timezone),
        joinUrl: new URL(meetingEntryUrl(meeting.id), baseUrl).href,
        __bccRecipients: addresses.slice(chunk * BCC_CHUNK_SIZE, (chunk + 1) * BCC_CHUNK_SIZE),
      },
    }));
  });
  await db.batch([
    ...prepareBulkQueueEmailChunkStatements(db, envelopes, now).map((chunk) => chunk.statement),
    // Too late to be a reminder. The key starts with the meeting's start time, so both sweeps are index ranges.
    db
      .prepare(
        `UPDATE email_outbox SET status = 'cancelled', last_error = 'The meeting has started', updated_at = ?
          WHERE idempotency_key >= ? AND idempotency_key < ? AND status IN ('queued', 'retrying')`,
      )
      .bind(now, KEY_PREFIX, `${KEY_PREFIX}${now}`),
    // Nobody needs the recipient list once the meeting is over.
    db
      .prepare("DELETE FROM email_outbox WHERE idempotency_key >= ? AND idempotency_key < ?")
      .bind(KEY_PREFIX, `${KEY_PREFIX}${new Date(Date.parse(now) - DAY_MS).toISOString()}`),
  ]);
  return { queued };
}
