import {
  eventPortalRegistrationPath,
  eventPortalRegistrationRecordPath,
} from "../../../../assets/shared/event-participation-link";
import { parseCapabilityToken } from "../../auth/capability-token";
import { eventSlugParamsSchema } from "../../../../assets/shared/schemas/api-common";

/**
 * Historical email links name a destination, never authority. Even an expired
 * or rotated link still names the record; the portal requires a live session
 * and the canonical owner endpoint authorizes every read and change.
 */
export function legacyRegistrationDestination(
  pathSlug: string,
  token: string | null,
  eventQuery: string | null,
): string {
  // Historical URLs carry the canonical slug separately from a configurable public path.
  const event = eventSlugParamsSchema.shape.eventSlug.safeParse(eventQuery);
  const eventSlug = event.success ? event.data : pathSlug;
  const parsed = token ? parseCapabilityToken(token, "registration_manage") : null;
  return parsed
    ? eventPortalRegistrationRecordPath(eventSlug, parsed.resourceId)
    : eventPortalRegistrationPath(eventSlug);
}
