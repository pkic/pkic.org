import {
  eventPortalRegistrationPath,
  eventPortalRegistrationRecordPath,
} from "../../../../assets/shared/event-participation-link";
import { parseCapabilityToken } from "../../auth/capability-token";

/**
 * Historical email links name a destination, never authority. Even an expired
 * or rotated link still names the record; the portal requires a live session
 * and the canonical owner endpoint authorizes every read and change.
 */
export function legacyRegistrationDestination(eventSlug: string, token: string | null): string {
  const parsed = token ? parseCapabilityToken(token, "registration_manage") : null;
  return parsed
    ? eventPortalRegistrationRecordPath(eventSlug, parsed.resourceId)
    : eventPortalRegistrationPath(eventSlug);
}
