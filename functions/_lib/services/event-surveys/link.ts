import { buildEventFlowPath, deriveEventBasePath } from "../../../../assets/shared/event-flow-paths";
import { queuedCapabilityTokenBoundToSecret } from "../capability-links";
import type { EventRecord } from "../events";

/** The survey's own closing time decides when a link stops working; this only bounds one that never closes. */
const SURVEY_LINK_TTL_SECONDS = 180 * 24 * 60 * 60;

export function surveyLinkResource(registrationId: string, placementId: string): string {
  return `${registrationId}:${placementId}`;
}

export function parseSurveyLinkResource(resource: string): { registrationId: string; placementId: string } | null {
  const [registrationId, placementId, ...rest] = resource.split(":");
  return registrationId && placementId && rest.length === 0 ? { registrationId, placementId } : null;
}

export function surveyPageUrl(
  appBaseUrl: string,
  event: Pick<EventRecord, "slug" | "base_path" | "starts_at">,
  token: string,
): string {
  const url = new URL(buildEventFlowPath(deriveEventBasePath(event), "survey"), appBaseUrl);
  url.searchParams.set("token", token);
  return url.toString();
}

/** One person's link to one survey, signed when the email is sent and good for nothing else. */
export async function queuedSurveyUrl(
  appBaseUrl: string,
  event: Pick<EventRecord, "slug" | "base_path" | "starts_at">,
  registration: { id: string; manageLinkSecret: string },
  placementId: string,
): Promise<string> {
  const token = await queuedCapabilityTokenBoundToSecret(
    "registration_survey",
    surveyLinkResource(registration.id, placementId),
    registration.manageLinkSecret,
    SURVEY_LINK_TTL_SECONDS,
  );
  return surveyPageUrl(appBaseUrl, event, token);
}
