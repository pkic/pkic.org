import { all } from "../db/queries";
import type { DatabaseLike, StatementLike } from "../types";
import type { EmailMessageType } from "../../../assets/shared/schemas/email-templates";

export function promotionalSendgridGroup(value: string | undefined): number | undefined {
  const group = Number(value);
  return Number.isSafeInteger(group) && group > 0 ? group : undefined;
}

export async function suppressedEmailRecipients(
  db: DatabaseLike,
  recipients: string[],
  messageType: EmailMessageType,
  promotionalGroup: number | undefined,
): Promise<Set<string>> {
  const normalized = recipients.map((email) => email.toLowerCase());
  const rows = await all<{ email: string }>(
    db,
    `WITH recipients AS (SELECT value AS email FROM json_each(?1))
     SELECT r.email FROM recipients r
     WHERE EXISTS (SELECT 1 FROM email_address_suppressions s WHERE s.email = r.email)
        OR EXISTS (
          SELECT 1 FROM unsubscribes u WHERE u.email = r.email AND u.scope_type = 'global'
            AND (u.channel = 'email' OR (?2 = 'promotional' AND u.channel = ?3))
        )`,
    [JSON.stringify(normalized), messageType, promotionalGroup ? `email_group_${promotionalGroup}` : null],
  );
  return new Set(rows.map(({ email }) => email));
}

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
