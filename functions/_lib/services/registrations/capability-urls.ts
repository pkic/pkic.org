import { AppError } from "../../errors";
import { queuedCapabilityTokenBoundToSecret } from "../capability-links";
import { registrationConfirmPageUrl, registrationManagePageUrl, type RegistrationRouteSource } from "../frontend-links";
import type { RegistrationRecord } from "./types";

type RegistrationConfirmationEvent = Pick<
  RegistrationRouteSource,
  "slug" | "base_path" | "starts_at" | "settings_json"
>;

/** New management links carry a locator; portal sign-in supplies all authority. */
export function registrationManagementLink(
  appBaseUrl: string,
  event: RegistrationRouteSource,
  registration: Pick<RegistrationRecord, "id">,
): { manageUrl: string } {
  return {
    manageUrl: registrationManagePageUrl(appBaseUrl, event, { registrationId: registration.id }),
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
