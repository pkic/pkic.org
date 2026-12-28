import type { DatabaseLike, StatementLike } from "../../types";
import { MEETING_REMINDER_TEMPLATE_KEY } from "../../../../assets/shared/schemas/meeting-reminders";

/** The account deletion command calls this before removing its reminder obligations. */
export function prepareMeetingReminderAddressErasure(db: DatabaseLike, userId: string, at: string): StatementLike {
  return db
    .prepare(`UPDATE email_outbox SET
    payload_json=json_set(payload_json,'$.__bccRecipients',json((
      SELECT json_group_array(address.value) FROM json_each(email_outbox.payload_json,'$.__bccRecipients') address
      WHERE address.value NOT IN (SELECT receipt.recipient_email FROM meeting_occurrence_reminders receipt
        WHERE receipt.user_id=?1 AND receipt.outbox_id=email_outbox.id)
    ))),
    status=CASE WHEN status IN ('queued','retrying') THEN 'cancelled' ELSE status END,
    last_error=CASE WHEN status IN ('queued','retrying') THEN 'CAPABILITY_RESOURCE_STALE: Reminder recipient erased' ELSE last_error END,
    updated_at=?2
    WHERE template_key=?3 AND json_type(payload_json,'$.__bccRecipients')='array'
      AND id IN (SELECT outbox_id FROM meeting_occurrence_reminders WHERE user_id=?1)`)
    .bind(userId, at, MEETING_REMINDER_TEMPLATE_KEY);
}
