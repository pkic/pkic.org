import { AppError } from "../errors";
import { discardProviderResponseBody, providerFailureDetails } from "../integrations/provider-failure";
import { logError } from "../logging";
import type { Env } from "../types";
import { outboundAttachmentMimeType, outboundEmailSender, type OutboundEmail } from "./outbound-message";

// A hung request must end inside the scheduled delivery job's settle reserve, so
// its unknown outcome is recorded before the runtime can end the invocation.
const SENDGRID_REQUEST_TIMEOUT_MS = 8_000;

export async function sendViaSendgrid(env: Env, message: OutboundEmail): Promise<string | null> {
  if (!env.SENDGRID_API_KEY) {
    throw new AppError(500, "SENDGRID_NOT_CONFIGURED", "SENDGRID_API_KEY is not configured");
  }

  const payload: Record<string, unknown> = {
    personalizations: [
      {
        to: [{ email: message.to }],
        ...(message.bcc && message.bcc.length > 0 ? { bcc: message.bcc.map((email) => ({ email })) } : {}),
        custom_args: {
          outbox_id: message.outboxId,
          ...(message.attemptId ? { email_attempt_id: message.attemptId } : {}),
          ...(env.APP_BASE_URL ? { env_url: env.APP_BASE_URL } : {}),
        },
      },
    ],
    from: outboundEmailSender(env, message),
    ...(message.replyTo ? { reply_to: { email: message.replyTo } } : {}),
    subject: message.subject,
    content: [
      { type: "text/plain", value: message.text },
      { type: "text/html", value: message.html },
      ...(message.calendarIcsContent
        ? [
            {
              type: `text/calendar; method=${message.calendarMethod ?? "REQUEST"}`,
              value: message.calendarIcsContent,
            },
          ]
        : []),
    ],
    categories: message.categories ?? [],
    ...(message.subscriptionGroup ? { asm: { group_id: message.subscriptionGroup } } : {}),
  };

  if (message.attachments && message.attachments.length > 0) {
    payload.attachments = message.attachments.map((attachment) => ({
      content: attachment.base64Content,
      filename: attachment.filename,
      type: outboundAttachmentMimeType(attachment.contentType),
      disposition: "attachment",
    }));
  }

  let response: Response;
  try {
    response = await fetch(env.SENDGRID_API_BASE ?? "https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.SENDGRID_API_KEY}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(SENDGRID_REQUEST_TIMEOUT_MS),
    });
  } catch {
    const details = providerFailureDetails("sendgrid", "send_email", null);
    logError("SENDGRID_DELIVERY_UNKNOWN", details);
    throw new AppError(502, "SENDGRID_DELIVERY_UNKNOWN", "SendGrid delivery outcome is unknown", details);
  }

  if (!response.ok) {
    const details = providerFailureDetails("sendgrid", "send_email", response.status);
    await discardProviderResponseBody(response);
    logError("SENDGRID_SEND_FAILED", details);
    throw new AppError(502, "SENDGRID_SEND_FAILED", "SendGrid rejected email", details);
  }

  return response.headers.get("x-message-id");
}
