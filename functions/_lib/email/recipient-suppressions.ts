import type { DatabaseLike, StatementLike } from "../types";

export function promotionalSendgridGroup(value: string | undefined): number | undefined {
  const group = Number(value);
  return Number.isSafeInteger(group) && group > 0 ? group : undefined;
}

/** Used in the outbox claim so suppression and the claimed envelope share one snapshot. */
export const OUTBOX_SUPPRESSED_RECIPIENTS_SQL = `(
  SELECT json_group_array(recipient.email)
  FROM (
    SELECT lower(email_outbox.recipient_email) AS email
    UNION
    SELECT lower(value) FROM json_each(email_outbox.payload_json, '$.__bccRecipients')
     WHERE type = 'text' AND json_type(email_outbox.payload_json, '$.__bccRecipients') = 'array'
  ) AS recipient
  WHERE EXISTS (SELECT 1 FROM email_address_suppressions s WHERE s.email = recipient.email)
     OR EXISTS (
       SELECT 1 FROM unsubscribes u WHERE u.email = recipient.email AND u.scope_type = 'global'
         AND (u.channel = 'email' OR (email_outbox.message_type = 'promotional' AND u.channel = ?))
     )
)`;

export function prepareInvalidEmailSuppressions(db: DatabaseLike, jsonRows: string): StatementLike {
  return db
    .prepare(
      `INSERT INTO email_address_suppressions (email, reason, observed_at)
     SELECT lower(json_extract(value, '$.email')), 'invalid_address', json_extract(value, '$.occurredAt')
     FROM json_each(?)
     WHERE json_extract(value, '$.invalidAddress') = 1 AND json_extract(value, '$.email') IS NOT NULL
     ON CONFLICT(email) DO UPDATE SET observed_at = MAX(observed_at, excluded.observed_at)`,
    )
    .bind(jsonRows);
}
