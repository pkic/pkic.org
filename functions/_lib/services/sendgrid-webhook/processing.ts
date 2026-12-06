import { recordEmailDeliveryEvents, type EmailDeliveryEvent } from "../email-delivery-events";
import type { SendgridEvent } from "../../../../assets/shared/schemas/email-webhook";
import { logInfo } from "../../logging";
import type { Env } from "../../types";
import { stringifyJson } from "../../utils/json";
import { normalizeOrigin, isLoopbackOrigin } from "./signature";

const EVENT_ACTIONS: Readonly<Record<string, string>> = {
  bounce: "email_hard_bounce",
  deferred: "email_deferred",
  dropped: "email_dropped",
  spamreport: "email_spam_report",
  unsubscribe: "email_unsubscribe",
  group_unsubscribe: "email_unsubscribe",
  processed: "email_processed",
  delivered: "email_delivered",
};

function extractBaseMessageId(sendgridMessageId: string): string {
  const dotIndex = sendgridMessageId.indexOf(".");
  return dotIndex === -1 ? sendgridMessageId : sendgridMessageId.slice(0, dotIndex);
}

function eventReason(event: SendgridEvent): string {
  return event.reason ?? event.response ?? event.status ?? "no reason given";
}

function normalizeEvent(event: SendgridEvent, sequence: number): EmailDeliveryEvent | null {
  const action = EVENT_ACTIONS[event.event];
  if (!action || (!event.sg_message_id && !event.outbox_id && !event.email)) return null;
  const baseId = event.sg_message_id ? extractBaseMessageId(event.sg_message_id) : null;
  const reason = eventReason(event);
  const temporaryBounce = event.event === "bounce" && (event.type === "soft" || event.type === "blocked");
  const invalidAddress =
    (event.event === "bounce" &&
      !temporaryBounce &&
      (event.bounce_classification?.toLowerCase() === "invalid address" || /\b5\.1\.[12]\b/.test(reason))) ||
    (event.event === "dropped" && /^invalid(?: email(?: address)?)?$/i.test(reason));
  const optOutDrop =
    event.event === "dropped" && /unsubscribed address|group unsubscribe|spam reporting address/i.test(reason);
  const hardFailure = event.event === "dropped" || (event.event === "bounce" && !temporaryBounce);
  const softFailure = event.event === "deferred" || temporaryBounce;
  const errorText =
    event.event === "spamreport"
      ? "Spam report received"
      : event.event === "dropped"
        ? `Dropped: ${reason}`
        : event.event === "deferred"
          ? `Delivery deferred: ${reason}`
          : event.event === "bounce"
            ? `${hardFailure ? "Hard" : "Soft"} bounce: ${reason}`
            : null;
  const unsubscribeChannel =
    event.event === "spamreport" ||
    event.event === "unsubscribe" ||
    (event.event === "dropped" && /^(Unsubscribed Address|Spam Reporting Address)$/i.test(reason))
      ? "email"
      : (event.event === "group_unsubscribe" || (event.event === "dropped" && /group unsubscribe/i.test(reason))) &&
          event.asm_group_id
        ? `email_group_${event.asm_group_id}`
        : null;
  const providerOccurredAt = event.timestamp ? new Date(event.timestamp * 1000).toISOString() : null;
  const eventIdentity =
    event.sg_event_id ??
    [
      baseId ?? event.outbox_id,
      event.event,
      event.timestamp ?? "no-time",
      event.email ?? "no-email",
      event.asm_group_id ?? "no-group",
    ].join(":");

  return {
    provider: "sendgrid",
    invalidAddress,
    signal:
      !event.timestamp || optOutDrop
        ? null
        : event.event === "delivered"
          ? "delivery_delivered_at"
          : softFailure
            ? "delivery_delayed_at"
            : event.event === "bounce" || (event.event === "dropped" && /bounced address/i.test(reason))
              ? "delivery_bounced_at"
              : hardFailure
                ? "delivery_blocked_at"
                : null,
    baseId,
    outboxId: event.outbox_id ?? null,
    attemptId: event.email_attempt_id ?? null,
    eventType: event.event,
    action: event.event === "bounce" && !hardFailure ? "email_soft_bounce" : action,
    sequence,
    hardFailure: hardFailure ? 1 : 0,
    delivered: event.event === "delivered" ? 1 : 0,
    accepted: event.event === "processed" ? 1 : 0,
    registrationFailure: hardFailure && !optOutDrop ? 1 : 0,
    errorText: hardFailure || softFailure ? errorText : null,
    email: event.email ?? null,
    unsubscribeChannel,
    unsubscribeReason:
      event.event === "spamreport" || /spam reporting address/i.test(reason)
        ? "spam_report"
        : unsubscribeChannel
          ? "unsubscribed"
          : null,
    detailsJson: stringifyJson({
      email: event.email ?? null,
      bounceType: event.type ?? null,
      reason,
      baseId,
      outboxId: event.outbox_id ?? null,
      attemptId: event.email_attempt_id ?? null,
      channel: unsubscribeChannel,
    }),
    occurredAt: providerOccurredAt ?? new Date().toISOString(),
    providerOccurredAt,
    idempotencyKey: `sendgrid:${eventIdentity}`,
  };
}

export async function processSendgridEvents(
  env: Env,
  events: SendgridEvent[],
): Promise<{ processed: number; ignored: number }> {
  const expectedOrigin = normalizeOrigin(env.APP_BASE_URL);
  const enforceEnvironment = Boolean(expectedOrigin && !isLoopbackOrigin(expectedOrigin));
  const normalized: EmailDeliveryEvent[] = [];
  let ignored = 0;

  for (const [sequence, event] of events.entries()) {
    const eventOrigin = normalizeOrigin(event.env_url);
    if (enforceEnvironment && eventOrigin !== expectedOrigin) {
      ignored += 1;
      logInfo("SENDGRID_EVENT_SKIPPED_ENV", {
        eventType: event.event,
        env_url: event.env_url,
        expected: env.APP_BASE_URL,
      });
      continue;
    }
    const row = normalizeEvent(event, sequence);
    if (row) normalized.push(row);
    else ignored += 1;
  }

  await recordEmailDeliveryEvents(env, normalized);
  return { processed: normalized.length, ignored };
}
