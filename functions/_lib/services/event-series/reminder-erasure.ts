import type { DatabaseLike, StatementLike } from "../../types";
import { MEETING_REMINDER_TEMPLATE_KEY } from "../../../../assets/shared/schemas/meeting-reminders";
import { primaryEmailProofMayAuthenticateSql } from "../../auth/email-sign-in-policy";
import { prepareStateGuard } from "../../db/authorization-guard";

/** A receipt may belong to an account directly or through its guest identity. */
function reminderReceiptDirectOwnerSql(alias: string, userId: string): string {
  return `(${alias}.user_id=${userId} OR (${alias}.user_id IS NULL AND ${alias}.guest_id IN (
    SELECT id FROM event_occurrence_guests WHERE user_id=${userId})))`;
}

/** Unproved alias claims cannot erase another guest; proved and previously delivered addresses remain erasable after retirement. */
export function meetingReminderErasedAddressesSql(userId: string): string {
  return `SELECT erased_person.normalized_email FROM users erased_person WHERE erased_person.id=${userId}
      AND ${primaryEmailProofMayAuthenticateSql("erased_person")}
    UNION SELECT normalized_email FROM user_emails WHERE user_id=${userId} AND verified_at IS NOT NULL
    UNION SELECT lower(owned_receipt.recipient_email) FROM meeting_occurrence_reminders owned_receipt
      WHERE ${reminderReceiptDirectOwnerSql("owned_receipt", userId)}
    UNION SELECT normalized_email FROM event_occurrence_guests WHERE user_id=${userId}`;
}

export function meetingReminderReceiptOwnedSql(alias: string, userId: string): string {
  return `(${reminderReceiptDirectOwnerSql(alias, userId)}
    OR (${alias}.user_id IS NULL AND lower(${alias}.recipient_email) IN (${meetingReminderErasedAddressesSql(userId)})
      AND NOT EXISTS (SELECT 1 FROM event_occurrence_guests guest_owner WHERE guest_owner.id=${alias}.guest_id
        AND guest_owner.user_id IS NOT NULL AND guest_owner.user_id<>${userId})))`;
}

export function meetingOccurrenceRsvpOwnedSql(alias: string, userId: string): string {
  return `(${alias}.user_id=${userId} OR (${alias}.user_id IS NULL
    AND lower(${alias}.attendee_email) IN (${meetingReminderErasedAddressesSql(userId)})))`;
}

export function meetingSeriesRsvpOwnedSql(alias: string, userId: string): string {
  return `lower(${alias}.attendee_email) IN (${meetingReminderErasedAddressesSql(userId)})`;
}

/** Concrete ownership takes precedence over a historical address match. */
function reminderAddressHasOtherOwnerSql(outboxId: string, email: string, userId: string): string {
  return `EXISTS (SELECT 1 FROM meeting_occurrence_reminders address_owner
    LEFT JOIN event_occurrence_guests guest_owner ON guest_owner.id=address_owner.guest_id
    WHERE address_owner.outbox_id=${outboxId} AND lower(address_owner.recipient_email)=${email}
      AND COALESCE(address_owner.user_id,guest_owner.user_id) IS NOT NULL
      AND COALESCE(address_owner.user_id,guest_owner.user_id)<>${userId})`;
}

/** Historical BCC envelopes can outlive their receipt links; unassigned ownership also follows addresses. */
export function meetingReminderOutboxOwnedSql(alias: string, userId: string): string {
  const addresses = meetingReminderErasedAddressesSql(userId);
  return `(${alias}.recipient_user_id=${userId} OR (${alias}.recipient_user_id IS NULL AND (
    ${alias}.id IN (SELECT owned_receipt.outbox_id FROM meeting_occurrence_reminders owned_receipt
      WHERE ${reminderReceiptDirectOwnerSql("owned_receipt", userId)})
    OR (lower(${alias}.recipient_email) IN (${addresses})
      AND NOT ${reminderAddressHasOtherOwnerSql(`${alias}.id`, `lower(${alias}.recipient_email)`, userId)})
    OR EXISTS (SELECT 1 FROM json_each(${alias}.payload_json,'$.__bccRecipients') address
      WHERE address.type='text' AND lower(address.value) IN (${addresses})
        AND NOT ${reminderAddressHasOtherOwnerSql(`${alias}.id`, "lower(address.value)", userId)}))))`;
}

export function meetingReminderSendingOwnedSql(alias: string, userId: string): string {
  return `(${alias}.template_key='${MEETING_REMINDER_TEMPLATE_KEY}' AND ${alias}.status='sending'
    AND ${meetingReminderOutboxOwnedSql(alias, userId)})`;
}

export function meetingReminderPersonalOwnedSql(alias: string, userId: string): string {
  return `(${alias}.template_key='${MEETING_REMINDER_TEMPLATE_KEY}'
    AND json_type(${alias}.payload_json,'$.__bccRecipients') IS NOT 'array'
    AND ${meetingReminderOutboxOwnedSql(alias, userId)})`;
}

/** Revoke the source as well as the queued work, so reconciliation cannot recreate erased guests. */
export function prepareMeetingGuestRedaction(db: DatabaseLike, userId: string, at: string): StatementLike {
  return db
    .prepare(`UPDATE event_occurrence_guests SET
    normalized_email='redacted-' || id || '@anonymized.invalid',name='Redacted',affiliation=NULL,
    invitation_secret=lower(hex(randomblob(32))),invitation_version=invitation_version+1,
    revoked_at=COALESCE(revoked_at,?2),updated_at=?2
    WHERE user_id=?1 OR (user_id IS NULL AND normalized_email IN (${meetingReminderErasedAddressesSql("?1")}))`)
    .bind(userId, at);
}

/** Remove reminder PII atomically, before account addresses are overwritten. */
export function prepareMeetingReminderAnonymization(db: DatabaseLike, userId: string, at: string): StatementLike[] {
  return [
    prepareStateGuard(db, {
      sql: `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM email_outbox outbox
        WHERE ${meetingReminderSendingOwnedSql("outbox", "?2")})`,
      bindings: [userId],
    }),
    prepareMeetingReminderAddressErasure(db, userId, at),
    db
      .prepare(`DELETE FROM event_occurrence_rsvps AS reply
      WHERE ${meetingOccurrenceRsvpOwnedSql("reply", "?1")}`)
      .bind(userId),
    db
      .prepare(`DELETE FROM event_series_rsvps AS reply WHERE ${meetingSeriesRsvpOwnedSql("reply", "?1")}`)
      .bind(userId),
    db
      .prepare(`DELETE FROM email_outbox AS outbox WHERE status<>'sending'
      AND ${meetingReminderPersonalOwnedSql("outbox", "?1")}`)
      .bind(userId),
    prepareMeetingGuestRedaction(db, userId, at),
    db
      .prepare(`DELETE FROM meeting_occurrence_reminders AS receipt
      WHERE ${meetingReminderReceiptOwnedSql("receipt", "?1")}`)
      .bind(userId),
  ];
}

/** Shared envelopes keep unrelated recipients and never change while the provider owns a send. */
export function prepareMeetingReminderAddressErasure(db: DatabaseLike, userId: string, at: string): StatementLike {
  return db
    .prepare(`WITH erased_addresses AS MATERIALIZED (${meetingReminderErasedAddressesSql("?1")})
    UPDATE email_outbox SET
    payload_json=json_set(payload_json,'$.__bccRecipients',json((
      SELECT json_group_array(address.value) FROM json_each(email_outbox.payload_json,'$.__bccRecipients') address
      WHERE lower(address.value) NOT IN (SELECT normalized_email FROM erased_addresses)
        OR ${reminderAddressHasOtherOwnerSql("email_outbox.id", "lower(address.value)", "?1")}
    ))),
    status=CASE WHEN status IN ('queued','retrying') THEN 'cancelled' ELSE status END,
    last_error=CASE WHEN status IN ('queued','retrying') THEN 'CAPABILITY_RESOURCE_STALE: Reminder recipient erased' ELSE last_error END,
    updated_at=?2
    WHERE template_key=?3 AND status<>'sending' AND json_type(payload_json,'$.__bccRecipients')='array'
      AND EXISTS (SELECT 1 FROM json_each(email_outbox.payload_json,'$.__bccRecipients') address
        WHERE lower(address.value) IN (SELECT normalized_email FROM erased_addresses)
          AND NOT ${reminderAddressHasOtherOwnerSql("email_outbox.id", "lower(address.value)", "?1")})`)
    .bind(userId, at, MEETING_REMINDER_TEMPLATE_KEY);
}
