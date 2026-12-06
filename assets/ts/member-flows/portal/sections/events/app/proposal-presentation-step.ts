import type { PresentationReviewStatus } from "../../../../../../shared/schemas/presentation-versions";
import type { CurrentUserProposal } from "../../../../../../shared/schemas/current-user-proposals";

/**
 * What a speaker does next about the presentation of one of their proposals.
 * Nothing before acceptance, so nobody is led to think they will present
 * until the proposal is officially accepted.
 */
export type ProposalPresentationStep =
  | { kind: "confirm" }
  | { kind: "awaiting_review" }
  | { kind: "invitation_expired" }
  | { kind: "closed" }
  | { kind: "upload"; dueAt: string | null; required: boolean }
  | { kind: "uploaded"; uploadedAt: string; reviewStatus: PresentationReviewStatus | null; closed: boolean };

export function proposalPresentationStep(
  proposal: Pick<CurrentUserProposal, "presentation">,
): ProposalPresentationStep | null {
  const presentation = proposal.presentation;
  if (!presentation) return null;
  if (presentation.speakerStanding === "awaiting_review") return { kind: "awaiting_review" };
  if (presentation.speakerStanding === "invitation_expired") return { kind: "invitation_expired" };
  if (presentation.speakerStanding !== "confirmed") return { kind: "confirm" };
  if (presentation.uploadedAt)
    return {
      kind: "uploaded",
      uploadedAt: presentation.uploadedAt,
      reviewStatus: presentation.reviewStatus,
      closed: presentation.uploadClosed,
    };
  if (presentation.uploadClosed) return { kind: "closed" };
  return { kind: "upload", dueAt: presentation.dueAt, required: presentation.required };
}
