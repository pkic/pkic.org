import {
  OUTBOX_ROW_COLUMNS,
  emailOutboxDueSql,
  EMAIL_OUTBOX_DUE_QUERY,
  EMAIL_OUTBOX_EXPIRED_LEASE_QUERY,
} from "./outbox-delivery-queries";
import { runEmailDeliveryPool, type EmailDeliveryAdmission, type EmailDeliveryOutcome } from "./outbox-delivery-pool";
import {
  createOutboxProcessingContext,
  loadRenderResources,
  resolveTemplateOnce,
  type OutboxProcessingContext,
  withEventEmailVariables,
} from "./outbox-processing-context";
import { assertRequiredEmailActions } from "./required-actions";
import { validateEmailDeliveryGuard } from "./delivery-guard";
import { getAvailability } from "../availability";
import { all, first, run } from "../db/queries";
import { buildD1JsonMembershipFilter } from "../db/json-membership";
import { AppError } from "../errors";
import { nowIso } from "../utils/time";
import { parseJsonSafe, stringifyJson } from "../utils/json";
import { logError, logInfo } from "../logging";
import { resolveAppBaseUrl } from "../config";
import { renderEmail, renderSubject } from "./render";
import { sendViaSendgrid } from "./sendgrid";
import type { OutboundEmail } from "./outbound-message";
import { sendViaCloudflare } from "./cloudflare-sending";
import {
  canSwitchEmailProvider,
  cloudflareEmailEnabled,
  selectEmailDeliveryProvider,
  type EmailDeliveryProvider,
  type EmailProviderFallback,
} from "./delivery-provider";
import { promotionalSendgridGroup, suppressedEmailRecipients } from "./recipient-suppressions";
import { applyCampaignCustomText } from "./campaign-custom";
import { readDirectEmailBody } from "./direct-body";
import {
  BADGE_ATTACHMENT_WAIT_REASONS,
  loadPromotionKitAttachments,
  parseQueuedEmailAttachments,
  queuedBadgeRendererIsCurrent,
  SENT_ATTACHMENT_NAMES_KEY,
} from "./attachments";
import { materializeQueuedCapabilityLinks } from "../auth/capability-links";
import type { DatabaseLike, Env } from "../types";
import {
  emailTemplateUnavailableCodeSchema,
  type EmailContentType,
  type EmailMessageType,
} from "../../../assets/shared/schemas/email-templates";
import type { CalendarPayload } from "./outbox-queue";
import { createDurableJobLease } from "../jobs/lease";
import { resolveImageAttachmentFormat } from "../utils/image-format";
import { bytesToBase64 } from "../../../assets/shared/base64";
import type { EmailOutboxStatus, ImmediateEmailDelivery } from "../../../assets/shared/schemas/email-outbox";

const EMAIL_TEMPLATE_UNAVAILABLE_CODES: ReadonlySet<string> = new Set(emailTemplateUnavailableCodeSchema.options);

export * from "./outbox-queue";

interface OutboxRow {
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

function resolveEmailBaseUrl(payload: Record<string, unknown>, env: Env): string {
  if (typeof payload.__baseUrl === "string" && payload.__baseUrl) {
    const explicitBaseUrl = payload.__baseUrl;
    return explicitBaseUrl;
  }

  return resolveAppBaseUrl(env);
}

async function claimOutboxForSending(db: DatabaseLike, row: OutboxRow, provider: EmailDeliveryProvider) {
  const lease = createDurableJobLease();
  const claimed = await first<{ payload_json: string; provider_fallback: EmailProviderFallback }>(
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
     RETURNING payload_json, provider_fallback`,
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
    ],
  );
  return claimed
    ? { token: lease.token, payloadJson: claimed.payload_json, fallback: claimed.provider_fallback === "used" }
    : null;
}

async function markOutboxSent(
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

async function markOutboxFailed(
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

async function markOutboxDeliveryUnknown(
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
         processing_token = NULL, lease_expires_at = NULL, updated_at = ?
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

async function quarantineExpiredOutboxLeases(db: DatabaseLike, limit: number): Promise<void> {
  const now = nowIso();
  await run(db, EMAIL_OUTBOX_EXPIRED_LEASE_QUERY, [now, now, limit, now]);
}

type OutboxDeliveryAttempt = { status: Exclude<EmailDeliveryOutcome, "failed"> } | { status: "failed"; error: unknown };

/** Rejects only when the message's state could not be read or recorded. */
async function attemptOutboxDelivery(
  db: DatabaseLike,
  env: Env,
  row: OutboxRow,
  context: OutboxProcessingContext,
): Promise<OutboxDeliveryAttempt> {
  if (getAvailability(env, Date.now(), "email").mode !== "normal") return { status: "skipped" };
  // Selection and delivery are intentionally separate operations. Multiple
  // scheduled/admin/direct processors may therefore select the same queued
  // row. Claim only a due row before contacting a provider so one invocation owns
  // the external side effect; future rows remain queued for the due processor.
  const provider = selectEmailDeliveryProvider(
    env,
    row.message_type,
    row.recipient_email,
    row.provider,
    row.provider_fallback,
    row.retry_provider,
  );
  const claim = await claimOutboxForSending(db, row, provider);
  if (!claim) return { status: "skipped" };
  const processingToken = claim.token;

  let acceptedMessageId: string | null | undefined;
  let resolvedTemplateVersion = 0;
  let submissionStartedAt: number | undefined;

  try {
    if (provider === "cloudflare" && !cloudflareEmailEnabled(env)) {
      throw new AppError(409, "EMAIL_OUTBOX_PROVIDER_UNAVAILABLE", "Cloudflare Email Sending is unavailable.");
    }
    // A queued message can change after selection. The atomic claim returns
    // its current payload so a withdrawn snapshot cannot leak from that read.
    const storedPayload = parseJsonSafe<Record<string, unknown>>(claim.payloadJson, {});
    // Cancel obsolete guarded deliveries before rendering or resolving capability links.
    // The second check immediately before sending still closes eligibility changes during rendering.
    await validateEmailDeliveryGuard(db, storedPayload);
    const payload = await materializeQueuedCapabilityLinks(db, env, storedPayload);
    const { partials, layoutHtml } = await loadRenderResources(db, context);
    const emailBaseUrl = resolveEmailBaseUrl(payload, env);
    const eventPayload = await withEventEmailVariables(db, env, context, row.event_id, emailBaseUrl, payload);
    const dataWithPartials = { ...eventPayload, _partials: partials };
    const bodyOverride = readDirectEmailBody(payload);

    let subject: string;
    let contentWithCustom: string;
    let resolvedContentType: EmailContentType;
    let resolvedFromEmail: string | null = null;
    let resolvedFromName: string | null = null;

    if (bodyOverride) {
      // The row's own subject is the subject: a direct body resolves no
      // template, so no canned subject line can replace what was written.
      // Placeholders like {{eventName}} are still expanded in it.
      subject = renderSubject(row.subject, row.subject ?? "PKI Consortium Update", dataWithPartials);
      contentWithCustom = bodyOverride;
      resolvedContentType = "markdown";
    } else {
      const template = await resolveTemplateOnce(db, context, row.template_key);
      resolvedTemplateVersion = template.version;
      resolvedContentType = template.contentType as EmailContentType;
      resolvedFromEmail = template.fromEmail;
      resolvedFromName = template.fromName;
      const customText =
        typeof payload.__eventCampaignCustomText === "string" ? payload.__eventCampaignCustomText : null;
      contentWithCustom = applyCampaignCustomText(template.content, resolvedContentType, customText);
      subject = renderSubject(template.subjectTemplate, row.subject ?? "PKI Consortium Update", dataWithPartials);
    }
    const rendered = await renderEmail(
      contentWithCustom,
      dataWithPartials,
      layoutHtml,
      resolvedContentType,
      emailBaseUrl,
    );

    assertRequiredEmailActions(row.template_key, payload, rendered);

    let attachments: Array<{ filename: string; contentType: string; base64Content: string }> | undefined;
    const calendar = payload.__calendarInvite as CalendarPayload | undefined;
    // A template that names its sender sends from there; a direct body has
    // no template and goes out from the configured sender (#106).
    const from = resolvedFromEmail ? { email: resolvedFromEmail, name: resolvedFromName } : undefined;
    if (calendar?.icsFiles?.length) {
      attachments = calendar.icsFiles.map((f) => ({
        filename: f.filename,
        contentType: "application/ics",
        base64Content: bytesToBase64(new TextEncoder().encode(f.content)),
      }));
    }

    // Attach badge to email. prerenderAndCache stores a JPEG at og-badges/{code}
    // (same 1200×630 as the OG image, JPEG q85 — ~80–90 % smaller than PNG).
    // In local dev (no IMAGES binding) it may fall back to PNG — we read the
    // content-type from the R2 object's httpMetadata to use the correct extension.
    const queuedAttachments = parseQueuedEmailAttachments(payload);
    const badgeAttachments = queuedAttachments.filter((a) => a.kind === "r2-badge-image");
    if (badgeAttachments.some((attachment) => attachment.required) && !env.ASSETS_BUCKET)
      throw new Error("Required badge attachment storage is unavailable");
    if (badgeAttachments.length > 0 && env.ASSETS_BUCKET) {
      try {
        for (const badgeAttachment of badgeAttachments) {
          const badgeObj = await env.ASSETS_BUCKET.get(badgeAttachment.r2Key);
          if (!badgeObj) {
            if (badgeAttachment.required) throw new Error(BADGE_ATTACHMENT_WAIT_REASONS.missing);
            continue;
          }

          if (!queuedBadgeRendererIsCurrent(badgeAttachment, badgeObj.customMetadata?.badgeRenderer))
            throw new Error(BADGE_ATTACHMENT_WAIT_REASONS.stale);

          const declaredType = badgeObj.httpMetadata?.contentType ?? "image/jpeg";
          const buf = await badgeObj.arrayBuffer();
          const bytes = new Uint8Array(buf);
          const format = resolveImageAttachmentFormat(declaredType, bytes);
          const base64 = bytesToBase64(bytes);
          const badgeFilename = `${badgeAttachment.filenameBase}.${format.extension}`;
          attachments = [
            ...(attachments ?? []),
            { filename: badgeFilename, contentType: format.contentType, base64Content: base64 },
          ];
        }
      } catch (error) {
        if (badgeAttachments.some((attachment) => attachment.required)) throw error;
        // Optional attachments do not hold up their email.
      }
    }

    const kitFiles = queuedAttachments.filter((a) => a.kind === "promotion-kit-file");
    if (kitFiles.length > 0) {
      if (!env.ASSETS_BUCKET) throw new Error("Required attachment storage is unavailable");
      attachments = [...(attachments ?? []), ...(await loadPromotionKitAttachments(db, env.ASSETS_BUCKET, kitFiles))];
    }

    const bccRecipients = Array.isArray(payload.__bccRecipients)
      ? payload.__bccRecipients.filter((item): item is string => typeof item === "string" && item.includes("@"))
      : undefined;

    await validateEmailDeliveryGuard(db, storedPayload);
    const subscriptionGroup = promotionalSendgridGroup(env.SENDGRID_PROMOTIONAL_GROUP_ID);
    const suppressed = await suppressedEmailRecipients(
      db,
      [row.recipient_email, ...(bccRecipients ?? [])],
      row.message_type,
      subscriptionGroup,
    );
    const allowedBcc = bccRecipients?.filter((email) => !suppressed.has(email.toLowerCase()));
    if (suppressed.size) {
      logInfo("EMAIL_POLICY_SKIPPED", { provider, messageType: row.message_type, recipients: suppressed.size });
    }
    let to = row.recipient_email;
    if (suppressed.has(to.toLowerCase())) {
      // Campaign BCC recipients are independent and share an identical message.
      // For other messages, BCC addresses are copies of the primary recipient's mail.
      const nextTo =
        storedPayload.__campaignAudience !== undefined && row.recipient_user_id === null
          ? allowedBcc?.shift()
          : undefined;
      if (!nextTo) {
        throw new AppError(409, "EMAIL_RECIPIENT_SUPPRESSED", "The recipient is suppressed by the email policy.");
      }
      const updated = await run(
        db,
        `UPDATE email_outbox
         SET recipient_email = ?, payload_json = json_set(payload_json, '$.__bccRecipients', json(?))
         WHERE id = ? AND status = 'sending' AND processing_token = ? AND recipient_user_id IS NULL`,
        [nextTo, stringifyJson(allowedBcc), row.id, processingToken],
      );
      if (!updated.changes) return { status: "skipped" };
      to = nextTo;
    }
    const message: OutboundEmail = {
      outboxId: row.id,
      attemptId: processingToken,
      to,
      bcc: allowedBcc,
      subject,
      html: rendered.html,
      text: rendered.text,
      // Always send inline content — email clients (Gmail, Apple Mail, Outlook)
      // use the text/calendar alternative with method=REQUEST for the native
      // accept/decline prompt. Generated per-day .ics attachments provide granular control.
      calendarIcsContent: calendar?.inlineContent,
      calendarMethod: calendar?.method,
      categories: [row.template_key, row.message_type],
      subscriptionGroup: row.message_type === "promotional" ? subscriptionGroup : undefined,
      replyTo: typeof payload.__replyTo === "string" ? payload.__replyTo : undefined,
      attachments,
      from,
    };
    submissionStartedAt = performance.now();
    acceptedMessageId = await (provider === "cloudflare" ? sendViaCloudflare : sendViaSendgrid)(env, message);
    logInfo("EMAIL_PROVIDER_SUBMISSION", {
      provider,
      messageType: row.message_type,
      status: "accepted",
      fallback: claim.fallback,
      durationMs: Math.round(performance.now() - submissionStartedAt),
    });

    await markOutboxSent(
      db,
      row,
      processingToken,
      acceptedMessageId,
      resolvedTemplateVersion,
      queuedAttachments.length > 0 || attachments ? (attachments ?? []).map((file) => file.filename) : null,
    );
    return { status: "accepted" };
  } catch (error) {
    const code = error instanceof AppError ? error.code : null;
    const deliveryUnknown =
      acceptedMessageId !== undefined || code === "SENDGRID_DELIVERY_UNKNOWN" || code === "CLOUDFLARE_DELIVERY_UNKNOWN";
    if (code === "EMAIL_RECIPIENT_SUPPRESSED") {
      await markOutboxFailed(db, row, processingToken, error);
      return { status: "skipped" };
    }
    if (submissionStartedAt !== undefined && acceptedMessageId === undefined) {
      logInfo("EMAIL_PROVIDER_SUBMISSION", {
        provider,
        messageType: row.message_type,
        status: deliveryUnknown ? "unknown" : "failed",
        code,
        fallback: claim.fallback,
        durationMs: Math.round(performance.now() - submissionStartedAt),
      });
    }
    if (deliveryUnknown) {
      await markOutboxDeliveryUnknown(db, row, processingToken, error, acceptedMessageId, resolvedTemplateVersion);
    } else {
      await markOutboxFailed(db, row, processingToken, error);
      // A missing template is configuration, not a transient failure: say so in the logs as well as in last_error,
      // and GET /api/v1/email/templates/requirements lists every required template in this state.
      if (error instanceof AppError && EMAIL_TEMPLATE_UNAVAILABLE_CODES.has(error.code))
        logError("EMAIL_TEMPLATE_UNAVAILABLE", { outboxId: row.id, templateKey: row.template_key, code: error.code });
    }
    return { status: "failed", error };
  }
}

async function processOutboxRow(
  db: DatabaseLike,
  env: Env,
  row: OutboxRow,
  context: OutboxProcessingContext,
): Promise<boolean> {
  const attempt = await attemptOutboxDelivery(db, env, row, context);
  if (attempt.status === "failed") throw attempt.error;
  return attempt.status === "accepted";
}

/** Sends one queued message now; true when the provider accepted it during this call. */
export async function processOutboxById(db: DatabaseLike, env: Env, outboxId: string): Promise<boolean> {
  if (getAvailability(env, Date.now(), "email").mode !== "normal") return false;
  const row = await first<OutboxRow>(db, `SELECT ${OUTBOX_ROW_COLUMNS} FROM email_outbox WHERE id = ?`, [outboxId]);
  if (!row) {
    throw new AppError(404, "OUTBOX_NOT_FOUND", "Outbox message not found");
  }
  return processOutboxRow(db, env, row, createOutboxProcessingContext());
}

function logOutboxProcessFailure(outboxId: string, error: unknown): void {
  const message = error instanceof Error ? error.message : "Unknown background email error";
  const details = error instanceof AppError ? error.details : undefined;
  logError("EMAIL_OUTBOX_PROCESS_FAILED", { outboxId, error: message, ...(details ? { details } : {}) });
}

export async function processOutboxByIdBackground(db: DatabaseLike, env: Env, outboxId: string): Promise<void> {
  try {
    await processOutboxById(db, env, outboxId);
  } catch (error) {
    logOutboxProcessFailure(outboxId, error);
  }
}

/**
 * Sends one message within the request so the caller can say truthfully
 * whether it went out. A message that did not go out stays in the outbox,
 * whose scheduled processor remains its one retry owner.
 */
export async function deliverOutboxMessageNow(
  db: DatabaseLike,
  env: Env,
  outboxId: string,
): Promise<ImmediateEmailDelivery> {
  try {
    return (await processOutboxById(db, env, outboxId)) ? "sent" : "delayed";
  } catch (error) {
    logOutboxProcessFailure(outboxId, error);
    return "delayed";
  }
}

/** Process rows in bounded parallel chunks while sharing immutable render resources. */
async function processInChunks(
  db: DatabaseLike,
  env: Env,
  rows: OutboxRow[],
  chunkSize = 10,
): Promise<{ processed: number; failed: number }> {
  if (rows.length === 0) return { processed: 0, failed: 0 };
  const context = createOutboxProcessingContext();
  let failed = 0;
  let processed = 0;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const results = await Promise.allSettled(chunk.map((row) => processOutboxRow(db, env, row, context)));
    failed += results.filter((r) => r.status === "rejected").length;
    processed += results.filter((r) => r.status === "rejected" || (r.status === "fulfilled" && r.value)).length;
  }
  return { processed, failed };
}

export async function processPendingOutbox(
  db: DatabaseLike,
  env: Env,
  limit = 20,
): Promise<{ processed: number; failed: number }> {
  if (getAvailability(env, Date.now(), "email").mode !== "normal") return { processed: 0, failed: 0 };
  await quarantineExpiredOutboxLeases(db, limit);
  const rows = await all<OutboxRow>(db, EMAIL_OUTBOX_DUE_QUERY, [nowIso(), limit]);
  return processInChunks(db, env, rows);
}

/** Share one render cache across the independently refilled delivery channels. */
export async function drainPendingOutbox(db: DatabaseLike, env: Env, options: EmailDeliveryAdmission) {
  const context = createOutboxProcessingContext();
  return runEmailDeliveryPool<OutboxRow>({
    ...options,
    select: async (inFlightIds) => {
      await quarantineExpiredOutboxLeases(db, options.selectionLimit);
      return all<OutboxRow>(db, emailOutboxDueSql(true), [
        nowIso(),
        JSON.stringify(inFlightIds),
        options.selectionLimit,
      ]);
    },
    deliver: async (row) => (await attemptOutboxDelivery(db, env, row, context)).status,
  });
}

export async function summarizePendingOutbox(
  db: DatabaseLike,
): Promise<{ dueNow: number; dueByStatus: Record<string, number>; nextSendAfter: string | null }> {
  const now = nowIso();
  const rows = await all<{ status: string; count: number }>(
    db,
    `SELECT status, COUNT(*) AS count
     FROM email_outbox
     WHERE send_after <= ?
       AND status IN ('queued', 'retrying')
     GROUP BY status`,
    [now],
  );

  const nextRow = await first<{ send_after: string | null }>(
    db,
    `SELECT MIN(send_after) AS send_after
     FROM email_outbox
     WHERE status IN ('queued', 'retrying')`,
  );

  return {
    dueNow: rows.reduce((sum, row) => sum + Number(row.count ?? 0), 0),
    dueByStatus: Object.fromEntries(rows.map((row) => [row.status, Number(row.count ?? 0)])),
    nextSendAfter: nextRow?.send_after ?? null,
  };
}

export async function processSelectedOutbox(
  db: DatabaseLike,
  env: Env,
  ids: string[],
): Promise<{ processed: number; failed: number; skipped: number }> {
  if (getAvailability(env, Date.now(), "email").mode !== "normal")
    return { processed: 0, failed: 0, skipped: ids.length };
  if (!ids.length) {
    return { processed: 0, failed: 0, skipped: 0 };
  }

  const idFilter = buildD1JsonMembershipFilter("id", ids);
  const rows = await all<OutboxRow>(
    db,
    `SELECT ${OUTBOX_ROW_COLUMNS} FROM email_outbox
     WHERE ${idFilter.sql}
       AND send_after <= ?
       AND status IN ('queued', 'retrying')
     ORDER BY created_at ASC`,
    [...idFilter.bindings, nowIso()],
  );

  const results = await processInChunks(db, env, rows);
  return {
    ...results,
    skipped: Math.max(0, ids.length - results.processed),
  };
}

export async function processSelectedOutboxBackground(db: DatabaseLike, env: Env, ids: string[]): Promise<void> {
  try {
    await processSelectedOutbox(db, env, ids);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown background outbox selection error";
    logError("EMAIL_OUTBOX_SELECTION_FAILED", { count: ids.length, error: message });
  }
}

export async function processPendingOutboxBackground(db: DatabaseLike, env: Env, limit = 20): Promise<void> {
  try {
    await processPendingOutbox(db, env, limit);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown background outbox batch error";
    logError("EMAIL_OUTBOX_BATCH_FAILED", { limit, error: message });
  }
}

/**
 * Resets selected retryable outbox records back to 'retrying' after
 * an operator has decided that replaying the external side effect is safe.
 *
 * @param db    - D1 database binding
 * @param ids   - Explicit bounded list of outbox IDs to reset.
 * @param provider - Optional provider to pin for the retry.
 * @returns     - Count and exact IDs of rows reset.
 */
export async function resetFailedOutbox(
  db: DatabaseLike,
  ids: string[],
  provider?: EmailDeliveryProvider,
): Promise<{ reset: number; ids: string[] }> {
  const now = nowIso();
  const idFilter = buildD1JsonMembershipFilter("id", ids);
  const statement = db
    .prepare(
      `UPDATE email_outbox
     SET status = 'retrying', attempts = 0, send_after = ?, updated_at = ?, retry_provider = ?,
         provider_fallback = CASE WHEN ? IS NULL THEN provider_fallback END
     WHERE (status IN ('failed', 'delivery_unknown') OR (? IS NOT NULL AND status IN ('bounced', 'retrying')))
       AND (? IS NOT 'cloudflare' OR message_type = 'transactional')
       AND ${idFilter.sql}
     RETURNING id`,
    )
    .bind(now, now, provider ?? null, provider ?? null, provider ?? null, provider ?? null, ...idFilter.bindings);
  const [result] = await db.batch([statement]);
  const resetIds = (result.results ?? []).flatMap((row) => (typeof row.id === "string" ? [row.id] : []));
  return { reset: resetIds.length, ids: resetIds };
}
