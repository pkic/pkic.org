import { z } from "zod";
import { all } from "../db/queries";
import { logInfo } from "../logging";
import type { Env } from "../types";
import { stringifyJson } from "../utils/json";
import { recordEmailDeliveryEvents, type EmailDeliveryEvent } from "./email-delivery-events";

const cloudflareEmailEvent = z.object({
  type: z.enum([
    "cf.email.sending.message.delivered",
    "cf.email.sending.message.deferred",
    "cf.email.sending.message.bounced",
    "cf.email.sending.message.failed",
    "cf.email.sending.message.rejected",
    "cf.email.sending.message.complained",
  ]),
  source: z.object({ type: z.literal("email.sending"), domain: z.string().max(253) }),
  payload: z.object({
    eventId: z.uuid(),
    messageId: z.string().min(1).max(500),
    recipient: z.email().max(254),
    terminal: z.boolean(),
    delivery: z.object({ smtpEnhancedStatusCode: z.string().max(30).optional() }),
    bounce: z.object({ type: z.string().max(30), classification: z.string().max(100).optional() }).optional(),
    failure: z.object({ reason: z.string().max(100) }).optional(),
    rejection: z.object({ reason: z.string().max(100) }).optional(),
  }),
  metadata: z.object({ eventSchemaVersion: z.literal(1), eventTimestamp: z.iso.datetime() }),
});

function normalizeCloudflareEvent(event: z.infer<typeof cloudflareEmailEvent>): EmailDeliveryEvent {
  const { payload } = event;
  const eventType = event.type.slice("cf.email.sending.message.".length);
  const delivered = eventType === "delivered";
  const complaint = eventType === "complained";
  const bounced = eventType === "bounced" && payload.bounce?.type === "hard";
  const terminalFailure = payload.terminal && !delivered && !complaint;
  const diagnostic =
    payload.delivery.smtpEnhancedStatusCode ??
    payload.bounce?.classification ??
    payload.rejection?.reason ??
    payload.failure?.reason;
  const invalidAddress = bounced && /^(5\.1\.[12])$/.test(payload.delivery.smtpEnhancedStatusCode ?? "");
  const occurredAt = new Date(event.metadata.eventTimestamp).toISOString();
  return {
    provider: "cloudflare",
    invalidAddress,
    signal: delivered
      ? "delivery_delivered_at"
      : bounced
        ? "delivery_bounced_at"
        : eventType === "deferred"
          ? "delivery_delayed_at"
          : terminalFailure || complaint
            ? "delivery_blocked_at"
            : null,
    baseId: payload.messageId,
    outboxId: null,
    attemptId: null,
    eventType,
    action: `email_cloudflare_${eventType}`,
    sequence: 0,
    hardFailure: Number(terminalFailure),
    delivered: Number(delivered),
    accepted: 0,
    registrationFailure: Number(terminalFailure),
    errorText:
      terminalFailure || eventType === "deferred"
        ? `Cloudflare Email Sending: ${eventType}${diagnostic ? ` (${diagnostic})` : ""}`
        : null,
    email: payload.recipient.toLowerCase(),
    unsubscribeChannel: complaint ? "email" : null,
    unsubscribeReason: complaint ? "spam_report" : null,
    detailsJson: stringifyJson({ smtpEnhancedStatusCode: payload.delivery.smtpEnhancedStatusCode }),
    occurredAt,
    providerOccurredAt: occurredAt,
    idempotencyKey: `cloudflare:${payload.eventId}`,
  };
}

export async function processCloudflareEmailQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const allowedDomains = new Set(
    env.CLOUDFLARE_EMAIL_EVENT_DOMAINS?.split(",").map((domain) => domain.trim().toLowerCase()),
  );
  const parsed = batch.messages.flatMap((message) => {
    const result = cloudflareEmailEvent.safeParse(message.body);
    if (!result.success || !allowedDomains.has(result.data.source.domain.toLowerCase())) {
      logInfo("CLOUDFLARE_EMAIL_EVENT_IGNORED", { reason: result.success ? "domain" : "schema" });
      message.ack();
      return [];
    }
    return [{ message, event: normalizeCloudflareEvent(result.data) }];
  });
  if (!parsed.length) return;

  // Complaints and confirmed invalid addresses from dedicated sending domains
  // apply to the address even when the provider ID cannot be matched.
  const ids = [
    ...new Set(parsed.filter(({ event }) => event.eventType !== "complained").map(({ event }) => event.baseId)),
  ];
  const matched = new Set(
    (ids.length
      ? await all<{ provider_message_id: string }>(
          env.DB,
          `SELECT provider_message_id FROM email_outbox
     WHERE provider = 'cloudflare' AND provider_message_id IN (SELECT value FROM json_each(?))`,
          [JSON.stringify(ids)],
        )
      : []
    ).map(({ provider_message_id }) => provider_message_id),
  );
  const isCorrelated = (event: EmailDeliveryEvent) => event.baseId !== null && matched.has(event.baseId);
  const ready = parsed.filter(
    ({ event }) => event.eventType === "complained" || event.invalidAddress || isCorrelated(event),
  );
  await recordEmailDeliveryEvents(
    env,
    ready.map(({ event }) => event),
  );

  for (const { message, event } of parsed) {
    // A bounce can still update the delivery attempt if its provider ID arrives later.
    if (event.eventType === "complained" || isCorrelated(event)) message.ack();
    else if (message.attempts < 4) message.retry({ delaySeconds: 30 });
    else {
      logInfo("CLOUDFLARE_EMAIL_EVENT_UNMATCHED", { eventType: event.eventType });
      message.ack();
    }
  }
}
