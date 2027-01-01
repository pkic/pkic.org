import type { EmailOutboxStatus } from "../../../assets/shared/schemas/email-outbox";
import type { EmailMessageType } from "../../../assets/shared/schemas/email-templates";
import { first, run } from "../db/queries";
import { AppError } from "../errors";
import { createDurableJobLease } from "../jobs/lease";
import type { DatabaseLike } from "../types";
import { parseJsonSafe, stringifyJson } from "../utils/json";
import { nowIso } from "../utils/time";
import { SENT_ATTACHMENT_NAMES_KEY } from "./attachments";
import { canSwitchEmailProvider, type EmailDeliveryProvider, type EmailProviderFallback } from "./delivery-provider";
import { EMAIL_OUTBOX_EXPIRED_LEASE_QUERY, EMAIL_OUTBOX_FALLBACK_AFTER_UNKNOWN } from "./outbox-delivery-queries";

import { OUTBOX_SUPPRESSED_RECIPIENTS_SQL } from "./recipient-suppressions";

export interface OutboxRow {
  id: string;
  event_id: string | null;
  template_key: string;
  template_version: number | null;
  recipient_user_id: string | null;
  recipient_email: string;
  subject: string | null;
  payload_json: string;
  message_type: EmailMessageType;
  provider: string;
  provider_message_id: string | null;
  provider_fallback: EmailProviderFallback;
  retry_provider: EmailDeliveryProvider | null;
  status: EmailOutboxStatus;
  attempts: number;
  send_after: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
  processing_token: string | null;
  lease_expires_at: string | null;
}

function getOutboxStatusForRetry(attempts: number): "retrying" | "failed" {
  return attempts >= 5 ? "failed" : "retrying";
}

function outboxRetryAt(attempts: number): string {
  const delayMs = Math.min(60 * 60_000, 60_000 * 2 ** Math.max(0, attempts - 1));
  return new Date(Date.now() + delayMs).toISOString();
}

function outboxErrorMessage(error: unknown): string {
  const message =
    error instanceof AppError
      ? `${error.code}: ${error.message}`
      : error instanceof Error
        ? error.message
        : "Unknown email send error";
  const details = error instanceof AppError && error.details ? ` | details: ${stringifyJson(error.details)}` : "";
  return message + details;
}

export async function claimOutboxForSending(
  db: DatabaseLike,
  row: OutboxRow,
  provider: EmailDeliveryProvider,
  promotionalGroup: number | undefined,
) {
  const lease = createDurableJobLease();
  const claimed = await first<{
    recipient_email: string;
    payload_json: string;
    provider_fallback: EmailProviderFallback;
    suppressed_recipients: string;
  }>(
    db,
    `UPDATE email_outbox
     SET status = 'sending', processing_token = ?, lease_expires_at = ?, updated_at = ?, provider = ?,
         provider_fallback = CASE WHEN provider_fallback = 'available' AND provider <> ?
                                  THEN 'used' ELSE provider_fallback END,
         provider_attempt_id = ?, provider_message_id = NULL, provider_delivery_event_at = NULL
     WHERE id = ?
       AND send_after <= ?
       AND status IN ('queued', 'retrying')
       AND provider = ? AND provider_fallback IS ? AND attempts = ? AND retry_provider IS ?
       AND recipient_email = ? AND template_key = ? AND recipient_user_id IS ?
     RETURNING recipient_email, payload_json, provider_fallback, ${OUTBOX_SUPPRESSED_RECIPIENTS_SQL} AS suppressed_recipients`,
    [
      lease.token,
      lease.expiresAt,
      lease.claimedAt,
      provider,
      provider,
      lease.token,
      row.id,
      lease.claimedAt,
      row.provider,
      row.provider_fallback,
      row.attempts,
      row.retry_provider,
      row.recipient_email,
      row.template_key,
      row.recipient_user_id,
      promotionalGroup ? `email_group_${promotionalGroup}` : null,
    ],
  );
  return claimed
    ? {
        token: lease.token,
        recipientEmail: claimed.recipient_email,
        payloadJson: claimed.payload_json,
        fallback: claimed.provider_fallback === "used",
        suppressed: new Set(parseJsonSafe<string[]>(claimed.suppressed_recipients, [])),
      }
    : null;
}

export async function markOutboxSent(
  db: DatabaseLike,
  row: OutboxRow,
  processingToken: string,
  messageId: string | null,
  templateVersion: number,
  /** Null when the message had no files to attach, so its payload stays as queued. */
  attachmentNames: readonly string[] | null,
): Promise<void> {
  // The file names as sent; a stored kit only gets its extension, or its pages, when it is loaded.
  const sentNames = attachmentNames ? JSON.stringify(attachmentNames) : null;
  await run(
    db,
    `UPDATE email_outbox
     SET status = CASE WHEN status = 'sending' THEN 'sent' ELSE status END,
         template_version = ?, provider_message_id = COALESCE(provider_message_id, ?), sent_at = COALESCE(sent_at, ?),
         payload_json = CASE WHEN ? IS NULL THEN payload_json
                             ELSE json_set(payload_json, '$.${SENT_ATTACHMENT_NAMES_KEY}', json(?)) END,
         last_error = CASE WHEN status = 'sending' THEN NULL ELSE last_error END,
         processing_token = NULL, lease_expires_at = NULL, updated_at = ?
     WHERE id = ? AND provider_attempt_id = ?
       AND status IN ('sending', 'sent', 'delivered', 'bounced', 'failed')`,
    [
      templateVersion,
      messageId,
      nowIso(),
      // Recorded even when empty: an optional badge that was not ready was not sent.
      sentNames,
      sentNames,
      nowIso(),
      row.id,
      processingToken,
    ],
  );
}

export async function markOutboxFailed(
  db: DatabaseLike,
  row: OutboxRow,
  processingToken: string,
  error: unknown,
): Promise<void> {
  const attempts = row.attempts + 1;
  const suppressed = error instanceof AppError && error.code === "EMAIL_RECIPIENT_SUPPRESSED";
  const nonRetryable =
    error instanceof AppError &&
    (error.code === "EMAIL_PROVIDER_SUPPRESSED" ||
      error.code === "CLOUDFLARE_SEND_BLOCKED" ||
      error.code === "EMAIL_OUTBOX_PROVIDER_UNAVAILABLE" ||
      error.code === "CAPABILITY_RESOURCE_STALE" ||
      error.code === "CAPABILITY_DESCRIPTOR_INVALID" ||
      error.code === "EMAIL_TEMPLATE_RENDER_LIMIT_EXCEEDED");
  const status =
    (error instanceof AppError && error.code === "CAPABILITY_RESOURCE_STALE") || suppressed
      ? "cancelled"
      : nonRetryable
        ? "failed"
        : getOutboxStatusForRetry(attempts);
  await run(
    db,
    `UPDATE email_outbox
     SET attempts = ?, status = ?, last_error = ?, send_after = ?, processing_token = NULL,
         provider_fallback = CASE WHEN provider_fallback = 'used' THEN 'used' WHEN ? THEN 'available' END,
         lease_expires_at = NULL, updated_at = ?
     WHERE id = ? AND status = 'sending' AND processing_token = ?`,
    [
      attempts,
      status,
      outboxErrorMessage(error),
      status === "retrying" ? outboxRetryAt(attempts) : row.send_after,
      canSwitchEmailProvider(error) ? 1 : 0,
      nowIso(),
      row.id,
      processingToken,
    ],
  );
}

export async function markOutboxDeliveryUnknown(
  db: DatabaseLike,
  row: OutboxRow,
  processingToken: string,
  error: unknown,
  messageId: string | null | undefined,
  templateVersion: number,
): Promise<void> {
  await run(
    db,
    `UPDATE email_outbox
     SET attempts = ?, status = 'delivery_unknown', template_version = ?,
         provider_message_id = COALESCE(?, provider_message_id), last_error = ?,
         processing_token = NULL, lease_expires_at = NULL, updated_at = ?,
         provider_fallback = ${EMAIL_OUTBOX_FALLBACK_AFTER_UNKNOWN}
     WHERE id = ? AND status = 'sending' AND processing_token = ?`,
    [
      row.attempts + 1,
      templateVersion,
      messageId ?? null,
      outboxErrorMessage(error),
      nowIso(),
      row.id,
      processingToken,
    ],
  );
}

export async function quarantineExpiredOutboxLeases(db: DatabaseLike, limit: number): Promise<void> {
  const now = nowIso();
  await run(db, EMAIL_OUTBOX_EXPIRED_LEASE_QUERY, [now, now, limit, now]);
}
