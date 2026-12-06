import type { EmailSendResult } from "@cloudflare/workers-types";
import { bytesToBase64 } from "../../../assets/shared/base64";
import { AppError } from "../errors";
import type { Env } from "../types";
import {
  outboundAttachmentMimeType,
  outboundEmailSender,
  type OutboundEmail,
  type OutboundEmailSenderConfig,
} from "./outbound-message";
import { z } from "zod";

const CLOUDFLARE_SEND_TIMEOUT_MS = 8_000;

const REJECTED_CODES = new Set([
  "E_TOO_MANY_RECIPIENTS",
  "E_RATE_LIMIT_EXCEEDED",
  "E_DAILY_LIMIT_EXCEEDED",
  "E_SENDER_NOT_VERIFIED",
  "E_SENDER_DOMAIN_NOT_AVAILABLE",
  "E_SENDER_DOMAIN_NOT_CONFIGURED",
  "E_EMAIL_SENDING_NOT_READY",
  "E_TOO_MANY_ATTACHMENTS",
  "E_CONTENT_TOO_LARGE",
]);

function mimeText(content: string): string {
  return bytesToBase64(new TextEncoder().encode(content))
    .replace(/.{1,76}/g, "$&\r\n")
    .trimEnd();
}

function encodedHeader(value: string): string {
  // Fold on Unicode code-point boundaries within the RFC 2047 encoded-word limit.
  const chunks = value.match(/[\s\S]{1,10}/gu) ?? [""];
  return chunks.map((chunk) => `=?UTF-8?B?${bytesToBase64(new TextEncoder().encode(chunk))}?=`).join("\r\n ");
}

function makeCalendarMime(message: OutboundEmail, from: { email: string; name: string }): string {
  const attachmentBoundary = crypto.randomUUID();
  const alternativeBoundary = crypto.randomUUID();
  const bodyParts = [
    { type: "text/plain", body: message.text },
    { type: "text/html", body: message.html },
    {
      type: `text/calendar; method=${message.calendarMethod ?? "REQUEST"}`,
      body: message.calendarIcsContent ?? "",
    },
  ];
  const alternatives = bodyParts.map(({ type, body }) =>
    [
      `--${alternativeBoundary}`,
      `Content-Type: ${type}; charset=UTF-8`,
      "Content-Transfer-Encoding: base64",
      "",
      mimeText(body),
    ].join("\r\n"),
  );
  const attachments = (message.attachments ?? []).map(({ filename, contentType, base64Content }) =>
    [
      `--${attachmentBoundary}`,
      `Content-Type: ${outboundAttachmentMimeType(contentType)}`,
      `Content-Disposition: attachment; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
      "Content-Transfer-Encoding: base64",
      "",
      base64Content.replace(/.{1,76}/g, "$&\r\n").trimEnd(),
    ].join("\r\n"),
  );
  return [
    `From: ${encodedHeader(from.name)} <${from.email}>`,
    `To: ${message.to}`,
    ...(message.replyTo ? [`Reply-To: ${message.replyTo}`] : []),
    `Subject: ${encodedHeader(message.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${from.email.split("@").at(-1)}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${attachmentBoundary}"`,
    "",
    `--${attachmentBoundary}`,
    `Content-Type: multipart/alternative; boundary="${alternativeBoundary}"`,
    "",
    ...alternatives,
    `--${alternativeBoundary}--`,
    ...attachments,
    `--${attachmentBoundary}--`,
    "",
  ].join("\r\n");
}

export async function sendViaCloudflare(
  env: OutboundEmailSenderConfig & Pick<Env, "TRANSACTIONAL_EMAIL">,
  message: OutboundEmail,
): Promise<string> {
  const binding = env.TRANSACTIONAL_EMAIL;
  if (!binding) throw new AppError(503, "CLOUDFLARE_SEND_REJECTED", "Cloudflare Email Sending is unavailable");
  const from = outboundEmailSender(env, message);
  if (
    message.calendarIcsContent &&
    ![from.email, message.to, ...(message.replyTo ? [message.replyTo] : [])].every(
      (email) => z.email().safeParse(email).success,
    )
  ) {
    throw new AppError(422, "CLOUDFLARE_SEND_REJECTED", "Calendar message contains an invalid email header");
  }
  if (message.calendarIcsContent && message.bcc?.length) {
    throw new AppError(422, "CLOUDFLARE_SEND_REJECTED", "Cloudflare raw calendar delivery requires a single recipient");
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let submission: Promise<EmailSendResult> | undefined;
  try {
    if (message.calendarIcsContent) {
      // The structured binding cannot preserve the inline iTIP MIME alternative.
      const { EmailMessage } = await import("cloudflare:email");
      submission = binding.send(new EmailMessage(from.email, message.to, makeCalendarMime(message, from)));
    } else {
      submission = binding.send({
        from,
        to: message.to,
        bcc: message.bcc,
        subject: message.subject,
        text: message.text,
        html: message.html,
        replyTo: message.replyTo,
        attachments: message.attachments?.map(({ filename, contentType, base64Content }) => ({
          filename,
          type: outboundAttachmentMimeType(contentType),
          content: base64Content,
          disposition: "attachment" as const,
        })),
      });
    }
    // A timeout cannot tell us whether the provider accepted the message.
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(reject, CLOUDFLARE_SEND_TIMEOUT_MS);
    });
    const result = await Promise.race([submission, deadline]);
    if (!result.messageId) throw new Error("Missing Cloudflare email message ID");
    return result.messageId;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : null;
    if (code === "E_RECIPIENT_SUPPRESSED") {
      throw new AppError(422, "EMAIL_PROVIDER_SUPPRESSED", "Cloudflare suppressed a recipient");
    }
    if (code === "E_RECIPIENT_NOT_ALLOWED" || code === "E_ACCOUNT_SUSPENDED") {
      throw new AppError(422, "CLOUDFLARE_SEND_BLOCKED", "Cloudflare blocked the email submission", { code });
    }
    if (typeof code === "string" && REJECTED_CODES.has(code)) {
      throw new AppError(502, "CLOUDFLARE_SEND_REJECTED", "Cloudflare rejected the email submission", { code });
    }
    if (!submission) {
      throw new AppError(502, "CLOUDFLARE_SEND_REJECTED", "Cloudflare email submission could not start");
    }
    throw new AppError(502, "CLOUDFLARE_DELIVERY_UNKNOWN", "Cloudflare email delivery outcome is unknown");
  } finally {
    clearTimeout(timeout);
  }
}
