import type { EmailDeliveryProvider } from "../../../assets/shared/schemas/email-outbox";
import type { EmailMessageType } from "../../../assets/shared/schemas/email-templates";
import { AppError } from "../errors";
import type { Env } from "../types";

export type { EmailDeliveryProvider } from "../../../assets/shared/schemas/email-outbox";
export type EmailProviderFallback = "available" | "used" | null;

type EmailProviderConfig = Pick<
  Env,
  | "TRANSACTIONAL_EMAIL"
  | "CLOUDFLARE_EMAIL_ENABLED"
  | "CLOUDFLARE_EMAIL_EVENT_DOMAINS"
  | "CLOUDFLARE_EMAIL_FALLBACK_ENABLED"
  | "CLOUDFLARE_EMAIL_PILOT_RECIPIENTS"
  | "SENDGRID_EMAIL_PREFERRED_RECIPIENTS"
  | "TRANSACTIONAL_EMAIL_DEFAULT_PROVIDER"
>;

function isPreferredRecipient(config: string | undefined, recipient: string): boolean {
  return config?.split(",").some((address) => address.trim().toLowerCase() === recipient.toLowerCase()) ?? false;
}

export function cloudflareEmailEnabled(env: EmailProviderConfig): boolean {
  return Boolean(
    env.TRANSACTIONAL_EMAIL && env.CLOUDFLARE_EMAIL_EVENT_DOMAINS && env.CLOUDFLARE_EMAIL_ENABLED === "true",
  );
}

export function selectEmailDeliveryProvider(
  env: EmailProviderConfig,
  messageType: EmailMessageType,
  recipient: string,
  previousProvider: string,
  fallback: EmailProviderFallback,
  retryProvider?: EmailDeliveryProvider | null,
): EmailDeliveryProvider {
  if (messageType !== "transactional") return "sendgrid";
  if (!cloudflareEmailEnabled(env)) return "sendgrid";
  if (retryProvider) return retryProvider;

  if (fallback === "used") return previousProvider === "cloudflare" ? "cloudflare" : "sendgrid";
  const prefersSendgrid = isPreferredRecipient(env.SENDGRID_EMAIL_PREFERRED_RECIPIENTS, recipient);
  const prefersCloudflare = isPreferredRecipient(env.CLOUDFLARE_EMAIL_PILOT_RECIPIENTS, recipient);
  const preferred =
    !prefersSendgrid && (prefersCloudflare || env.TRANSACTIONAL_EMAIL_DEFAULT_PROVIDER === "cloudflare")
      ? "cloudflare"
      : "sendgrid";
  if (fallback === "available") {
    if (previousProvider === "cloudflare") return "sendgrid";
    if (preferred === "cloudflare" || env.CLOUDFLARE_EMAIL_FALLBACK_ENABLED === "true") return "cloudflare";
  }
  return preferred;
}

/** Only explicit submission rejections can safely move a queued message to another provider. */
export function canSwitchEmailProvider(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  if (error.code === "CLOUDFLARE_SEND_REJECTED" || error.code === "SENDGRID_NOT_CONFIGURED") return true;
  const details = error.details;
  return (
    error.code === "SENDGRID_SEND_FAILED" &&
    typeof details === "object" &&
    details !== null &&
    "status" in details &&
    (details.status === 429 || details.status === 401)
  );
}
