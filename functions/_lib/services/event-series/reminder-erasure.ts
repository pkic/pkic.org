import type { DatabaseLike, StatementLike } from "../../types";
import { MEETING_REMINDER_TEMPLATE_KEY } from "../../../../assets/shared/schemas/meeting-reminders";
import { primaryEmailProofMayAuthenticateSql } from "../../auth/email-sign-in-policy";
import { prepareStateGuard } from "../../db/authorization-guard";

/** Unproved alias claims cannot erase another guest; proved and previously delivered addresses remain erasable after retirement. */
export function meetingReminderErasedAddressesSql(userId: string): string {
  return `SELECT erased_person.normalized_email FROM users erased_person WHERE erased_person.id=${userId}
      AND ${primaryEmailProofMayAuthenticateSql("erased_person")}
    UNION SELECT normalized_email FROM user_emails WHERE user_id=${userId} AND verified_at IS NOT NULL
    UNION SELECT lower(recipient_email) FROM meeting_occurrence_reminders WHERE user_id=${userId}`;
}

export function meetingReminderReceiptOwnedSql(alias: string, userId: string): string {
  return `(${alias}.user_id=${userId} OR lower(${alias}.recipient_email) IN (${meetingReminderErasedAddressesSql(userId)}))`;
}

/** Historical BCC envelopes can outlive their receipt links; ownership also follows their addresses. */
export function meetingReminderOutboxOwnedSql(alias: string, userId: string): string {
  const addresses = meetingReminderErasedAddressesSql(userId);
  return `(${alias}.recipient_user_id=${userId}
    OR ${alias}.id IN (SELECT outbox_id FROM meeting_occurrence_reminders WHERE user_id=${userId})
    OR lower(${alias}.recipient_email) IN (${addresses})
    OR EXISTS (SELECT 1 FROM json_each(${alias}.payload_json,'$.__bccRecipients') address
      WHERE address.type='text' AND lower(address.value) IN (${addresses})))`;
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
    WHERE user_id=?1 OR normalized_email IN (${meetingReminderErasedAddressesSql("?1")})`)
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
    prepareMeetingGuestRedaction(db, userId, at),
    db
      .prepare(`DELETE FROM event_occurrence_rsvps WHERE user_id=?1
      OR lower(attendee_email) IN (${meetingReminderErasedAddressesSql("?1")})`)
      .bind(userId),
    db
      .prepare(`DELETE FROM event_series_rsvps WHERE lower(attendee_email)
      IN (${meetingReminderErasedAddressesSql("?1")})`)
      .bind(userId),
    db
      .prepare(`DELETE FROM email_outbox AS outbox WHERE status<>'sending'
      AND ${meetingReminderPersonalOwnedSql("outbox", "?1")}`)
      .bind(userId),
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
    ))),
    status=CASE WHEN status IN ('queued','retrying') THEN 'cancelled' ELSE status END,
    last_error=CASE WHEN status IN ('queued','retrying') THEN 'CAPABILITY_RESOURCE_STALE: Reminder recipient erased' ELSE last_error END,
    updated_at=?2
    WHERE template_key=?3 AND status<>'sending' AND json_type(payload_json,'$.__bccRecipients')='array'
      AND EXISTS (SELECT 1 FROM json_each(email_outbox.payload_json,'$.__bccRecipients') address
        WHERE lower(address.value) IN (SELECT normalized_email FROM erased_addresses))`)
    .bind(userId, at, MEETING_REMINDER_TEMPLATE_KEY);
}
