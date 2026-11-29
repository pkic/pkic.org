import { eventRegistrationRecordRoute } from "./event-participation-link";

export function eventParticipantRecordPath(slug: string, kind: "registration" | "proposal", id: string) {
  if (kind === "registration") return eventRegistrationRecordRoute(slug, id);
  return `/events/${encodeURIComponent(slug)}/proposals/${encodeURIComponent(id)}`;
}

/** A speaker's page on one proposal: the speaker profile, or the presentations a confirmed speaker uploads. */
export function eventProposalSpeakerPath(slug: string, proposalId: string, page: "participation" | "presentations") {
  return `${eventParticipantRecordPath(slug, "proposal", proposalId)}/${page}`;
}

/** The event app's check-in page: the camera, or with a scanned code its confirmation. */
export function eventCheckInPath(slug: string, token?: string) {
  return `/events/${encodeURIComponent(slug)}/check-in${token ? `/${token}` : ""}`;
}
