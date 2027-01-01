import type { Env } from "../types";

export interface OutboundEmail {
  outboxId: string;
  attemptId?: string;
  to: string;
  bcc?: string[];
  subject: string;
  html: string;
  text: string;
  calendarIcsContent?: string;
  /** The iTIP method of the inline calendar part; REQUEST when not said. */
  calendarMethod?: "REQUEST" | "CANCEL";
  categories?: string[];
  subscriptionGroup?: number;
  replyTo?: string;
  attachments?: Array<{ filename: string; contentType: string; base64Content: string }>;
  /** The sender the template names; absent, the environment's configured sender (#106). */
  from?: { email: string; name?: string | null };
}

export type OutboundEmailSenderConfig = Pick<
  Env,
  "FROM_EMAIL" | "FROM_NAME" | "SENDGRID_FROM_EMAIL" | "SENDGRID_FROM_NAME"
>;

export function outboundEmailSender(env: OutboundEmailSenderConfig, message: Pick<OutboundEmail, "from">) {
  return {
    email: message.from?.email ?? env.FROM_EMAIL ?? env.SENDGRID_FROM_EMAIL ?? "noreply@pkic.org",
    name: message.from?.name ?? env.FROM_NAME ?? env.SENDGRID_FROM_NAME ?? "PKI Consortium",
  };
}

export function outboundAttachmentMimeType(contentType: string): string {
  const type = contentType.split(";")[0]?.trim() ?? "";
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(type) ? type : "application/octet-stream";
}
