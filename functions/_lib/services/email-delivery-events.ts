import { DELIVERY_COLUMNS } from "./email-address-delivery";
import { chunkJsonRows } from "../db/json-bulk";
import { prepareInvalidEmailSuppressions } from "../email/recipient-suppressions";
import type { EmailDeliveryProvider } from "../email/delivery-provider";
import { logInfo } from "../logging";
import type { Env } from "../types";

export interface EmailDeliveryEvent {
  provider: EmailDeliveryProvider;
  invalidAddress: boolean;
  signal: string | null;
  baseId: string | null;
  outboxId: string | null;
  attemptId: string | null;
  eventType: string;
  action: string;
  sequence: number;
  hardFailure: number;
  delivered: number;
  accepted: number;
  registrationFailure: number;
  errorText: string | null;
  email: string | null;
  unsubscribeChannel: string | null;
  unsubscribeReason: string | null;
  detailsJson: string;
  occurredAt: string;
  providerOccurredAt: string | null;
  idempotencyKey: string;
}

const JSON_EVENT_ROWS = `
  SELECT
    json_extract(value, '$.signal') AS signal,
    json_extract(value, '$.provider') AS provider,
    json_extract(value, '$.baseId') AS base_id,
    json_extract(value, '$.outboxId') AS outbox_id,
    json_extract(value, '$.attemptId') AS attempt_id,
    json_extract(value, '$.eventType') AS event_type,
    json_extract(value, '$.action') AS action,
    CAST(json_extract(value, '$.sequence') AS INTEGER) AS sequence,
    CAST(json_extract(value, '$.hardFailure') AS INTEGER) AS hard_failure,
    CAST(json_extract(value, '$.delivered') AS INTEGER) AS delivered,
    CAST(json_extract(value, '$.accepted') AS INTEGER) AS accepted,
    CAST(json_extract(value, '$.registrationFailure') AS INTEGER) AS registration_failure,
    json_extract(value, '$.errorText') AS error_text,
    json_extract(value, '$.email') AS email,
    json_extract(value, '$.unsubscribeChannel') AS unsubscribe_channel,
    json_extract(value, '$.unsubscribeReason') AS unsubscribe_reason,
    json_extract(value, '$.detailsJson') AS details_json,
    json_extract(value, '$.occurredAt') AS occurred_at,
    json_extract(value, '$.providerOccurredAt') AS provider_occurred_at,
    json_extract(value, '$.idempotencyKey') AS idempotency_key
  FROM json_each(?)
`;

const OUTBOX_EVENT_SQL = `email_outbox.provider = event_rows.provider AND
  (event_rows.base_id = email_outbox.provider_message_id OR (
    event_rows.outbox_id = email_outbox.id
    AND event_rows.attempt_id IS email_outbox.provider_attempt_id
  ))`;
const OUTBOX_RECIPIENT_EVENT_SQL = `${OUTBOX_EVENT_SQL}
  AND (email IS NULL OR email = email_outbox.recipient_email COLLATE NOCASE)`;

function prepareEventBatchStatements(env: Env, jsonRows: string) {
  // Exact recipient matching also works after the corresponding outbox row has expired.
  // MAX watermarks make duplicates and out-of-order webhook batches harmless.
  const updateAddresses = (["users", "user_emails"] as const).map((table) =>
    env.DB.prepare(
      `WITH event_rows AS (${JSON_EVENT_ROWS})
     UPDATE ${table} SET ${DELIVERY_COLUMNS.map(
       (column) => `${column} = (
       SELECT MAX(observed_at) FROM (
         SELECT ${table}.${column} AS observed_at UNION ALL
         SELECT occurred_at FROM event_rows WHERE signal='${column}' AND lower(email)=${table}.normalized_email
       ))`,
     ).join(", ")}
     WHERE normalized_email IN (SELECT lower(email) FROM event_rows WHERE signal IS NOT NULL AND email IS NOT NULL)`,
    ).bind(jsonRows),
  );

  const updateOutbox = env.DB.prepare(
    `WITH event_rows AS (${JSON_EVENT_ROWS}),
     ranked AS (
       SELECT email_outbox.id AS email_id, event_rows.*,
         ROW_NUMBER() OVER (PARTITION BY email_outbox.id
           ORDER BY (hard_failure + delivered) DESC, occurred_at DESC,
                    CASE WHEN provider_occurred_at IS NOT NULL THEN hard_failure ELSE 0 END DESC,
                    accepted DESC, sequence DESC) AS priority,
         MAX(CASE WHEN hard_failure + delivered > 0 THEN provider_occurred_at END)
           OVER (PARTITION BY email_outbox.id) AS terminal_provider_event_at
       FROM event_rows JOIN email_outbox ON ${OUTBOX_RECIPIENT_EVENT_SQL}
       WHERE (hard_failure = 1 OR delivered = 1 OR accepted = 1 OR error_text IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM audit_log WHERE idempotency_key = event_rows.idempotency_key)
         AND (provider_delivery_event_at IS NULL OR (
           (hard_failure = 1 OR delivered = 1)
           AND (provider_occurred_at IS NULL OR provider_occurred_at > provider_delivery_event_at
             OR (provider_occurred_at = provider_delivery_event_at AND hard_failure = 1 AND status = 'delivered'))
         ))
     )
     UPDATE email_outbox
     SET status = CASE
           WHEN ranked.hard_failure = 1 THEN CASE WHEN ranked.event_type IN ('bounce', 'bounced')
             OR ranked.signal = 'delivery_bounced_at' THEN 'bounced' ELSE 'failed' END
           WHEN ranked.delivered = 1 THEN 'delivered'
           WHEN ranked.accepted = 1 AND status IN ('sending', 'delivery_unknown') THEN 'sent'
           ELSE status END,
         provider_message_id = COALESCE(provider_message_id, ranked.base_id),
         provider_delivery_event_at = COALESCE(ranked.terminal_provider_event_at, provider_delivery_event_at),
         sent_at = CASE WHEN ranked.accepted + ranked.delivered > 0 THEN COALESCE(sent_at, ranked.occurred_at)
           ELSE sent_at END,
         last_error = CASE WHEN ranked.hard_failure = 1 THEN ranked.error_text
           WHEN ranked.delivered + ranked.accepted > 0 THEN NULL ELSE COALESCE(ranked.error_text, last_error) END,
         processing_token = CASE WHEN ranked.hard_failure + ranked.delivered + ranked.accepted > 0
           THEN NULL ELSE processing_token END,
         lease_expires_at = CASE WHEN ranked.hard_failure + ranked.delivered + ranked.accepted > 0
           THEN NULL ELSE lease_expires_at END,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
     FROM ranked WHERE email_outbox.id = ranked.email_id AND ranked.priority = 1`,
  ).bind(jsonRows);

  const insertUnsubscribes = env.DB.prepare(
    `WITH event_rows AS (${JSON_EVENT_ROWS})
     INSERT OR IGNORE INTO unsubscribes (id, email, channel, scope_type, scope_ref, reason, created_at)
     SELECT lower(hex(randomblob(16))), lower(email), unsubscribe_channel, 'global', NULL,
            MIN(unsubscribe_reason), MIN(occurred_at)
     FROM event_rows
     WHERE email IS NOT NULL AND unsubscribe_channel IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM unsubscribes u WHERE u.email = lower(event_rows.email)
                       AND u.channel = event_rows.unsubscribe_channel AND u.scope_type = 'global'
                       AND u.scope_ref IS NULL)
     GROUP BY lower(email), unsubscribe_channel`,
  ).bind(jsonRows);

  const insertOutboxAudits = env.DB.prepare(
    `WITH event_rows AS (${JSON_EVENT_ROWS})
     INSERT OR IGNORE INTO audit_log
       (id, actor_type, actor_id, action, entity_type, entity_id, details_json, created_at, idempotency_key)
     SELECT lower(hex(randomblob(16))), 'system', NULL, event_rows.action, 'email_outbox', email_outbox.id,
            json_set(event_rows.details_json, '$.provider', event_rows.provider,
              '$.messageType', email_outbox.message_type,
              '$.fallback', (email_outbox.provider_fallback IS 'used'),
              '$.outcome', event_rows.event_type,
              '$.deliveryLatencyMs', CASE WHEN email_outbox.sent_at IS NOT NULL AND event_rows.provider_occurred_at IS NOT NULL THEN
                MAX(0, ROUND((julianday(event_rows.provider_occurred_at) - julianday(email_outbox.sent_at)) * 86400000))
                END),
            event_rows.occurred_at, event_rows.idempotency_key
     FROM event_rows
     JOIN email_outbox ON ${OUTBOX_EVENT_SQL}
     RETURNING json_extract(details_json, '$.provider') AS provider,
       json_extract(details_json, '$.messageType') AS message_type,
       json_extract(details_json, '$.outcome') AS outcome,
       json_extract(details_json, '$.fallback') AS fallback,
       json_extract(details_json, '$.deliveryLatencyMs') AS delivery_latency_ms`,
  ).bind(jsonRows);

  const insertRegistrationAudits = env.DB.prepare(
    `WITH event_rows AS (${JSON_EVENT_ROWS})
     INSERT OR IGNORE INTO audit_log
       (id, actor_type, actor_id, action, entity_type, entity_id, details_json, created_at, idempotency_key)
     SELECT lower(hex(randomblob(16))), 'system', NULL, 'registration_confirmation_delivery_failed',
            'registration', registrations.id, event_rows.details_json, event_rows.occurred_at,
            event_rows.idempotency_key || ':registration:' || registrations.id
     FROM event_rows
     JOIN email_outbox ON ${OUTBOX_EVENT_SQL}
     JOIN registrations ON registrations.event_id = email_outbox.event_id
                       AND registrations.user_id = email_outbox.recipient_user_id
                       AND registrations.status = 'pending_email_confirmation'
     WHERE event_rows.registration_failure = 1
       AND (event_rows.email IS NULL OR event_rows.email = email_outbox.recipient_email COLLATE NOCASE)`,
  ).bind(jsonRows);

  return [
    ...updateAddresses,
    updateOutbox,
    insertUnsubscribes,
    prepareInvalidEmailSuppressions(env.DB, jsonRows),
    insertRegistrationAudits,
    insertOutboxAudits,
  ];
}

export async function recordEmailDeliveryEvents(env: Env, events: EmailDeliveryEvent[]): Promise<void> {
  for (const chunk of chunkJsonRows(events)) {
    const results = await env.DB.batch(prepareEventBatchStatements(env, chunk.json));
    for (const row of results.at(-1)?.results ?? []) logInfo("EMAIL_PROVIDER_DELIVERY_EVENT", row);
  }
}
