import { AppError } from "../../errors";
import { queuedCapabilityTokenBoundToSecret } from "../capability-links";
import { registrationConfirmPageUrl, registrationManagePageUrl, type RegistrationRouteSource } from "../frontend-links";
import type { RegistrationRecord } from "./types";
import { sha256Hex } from "../../utils/crypto";

type RegistrationConfirmationEvent = Pick<
  RegistrationRouteSource,
  "slug" | "base_path" | "starts_at" | "settings_json"
>;

/** The portal URL is a locator; queued private content still belongs to this recipient and generation. */
export async function registrationManagementEmailData(
  appBaseUrl: string,
  event: RegistrationRouteSource,
  registration: Pick<RegistrationRecord, "id" | "user_id" | "manage_link_secret">,
  recipientEmail: string,
) {
  return {
    manageUrl: registrationManagePageUrl(appBaseUrl, event, { registrationId: registration.id }),
    __currentRecipient: { userId: registration.user_id, email: recipientEmail },
    __capabilityGeneration: {
      purpose: "registration_manage" as const,
      resourceId: registration.id,
      linkSecretFingerprint: await sha256Hex(registration.manage_link_secret),
    },
  };
}

/** Creates a confirmation URL bound to the exact confirmation-secret generation at enqueue time. */
export async function registrationConfirmationUrl(
  appBaseUrl: string,
  event: RegistrationConfirmationEvent,
  registration: Pick<RegistrationRecord, "id" | "confirmation_link_secret">,
  confirmationTtlHours: number,
): Promise<string> {
  if (!registration.confirmation_link_secret) {
    throw new AppError(409, "CONFIRMATION_UNAVAILABLE", "Registration confirmation is no longer available");
  }
  const token = await queuedCapabilityTokenBoundToSecret(
    "registration_confirm",
    registration.id,
    registration.confirmation_link_secret,
    confirmationTtlHours * 60 * 60,
  );
  return registrationConfirmPageUrl(appBaseUrl, event, token, registration.id);
}
