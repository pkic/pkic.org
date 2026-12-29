import type { DatabaseLike, StatementLike } from "../../types";
import { MEETING_REMINDER_TEMPLATE_KEY } from "../../../../assets/shared/schemas/meeting-reminders";

/** Erase historical BCC envelopes too: reconciliation can replace a receipt's outbox owner. */
export function prepareMeetingReminderAddressErasure(db: DatabaseLike, userId: string, at: string): StatementLike {
  return db
    .prepare(`WITH erased_addresses AS MATERIALIZED (
      SELECT normalized_email FROM users WHERE id=?1
      UNION SELECT normalized_email FROM user_emails WHERE user_id=?1
      UNION SELECT recipient_email FROM meeting_occurrence_reminders WHERE user_id=?1
    ) UPDATE email_outbox SET
    payload_json=json_set(payload_json,'$.__bccRecipients',json((
      SELECT json_group_array(address.value) FROM json_each(email_outbox.payload_json,'$.__bccRecipients') address
      WHERE address.value NOT IN (SELECT normalized_email FROM erased_addresses)
    ))),
    status=CASE WHEN status IN ('queued','retrying') THEN 'cancelled' ELSE status END,
    last_error=CASE WHEN status IN ('queued','retrying') THEN 'CAPABILITY_RESOURCE_STALE: Reminder recipient erased' ELSE last_error END,
    updated_at=?2
    WHERE template_key=?3 AND json_type(payload_json,'$.__bccRecipients')='array'
      AND EXISTS (SELECT 1 FROM json_each(email_outbox.payload_json,'$.__bccRecipients') address
        WHERE address.value IN (SELECT normalized_email FROM erased_addresses))`)
    .bind(userId, at, MEETING_REMINDER_TEMPLATE_KEY);
}
