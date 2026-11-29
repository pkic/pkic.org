import type { CurrentUserProposal } from "../../../../../../shared/schemas/current-user-proposals";

/**
 * What a speaker does next about the presentation of one of their proposals.
 * Nothing before acceptance, so nobody is led to think they will present
 * until the proposal is officially accepted.
 */
export type ProposalPresentationStep =
  | { kind: "confirm" }
  | { kind: "upload"; dueAt: string | null; required: boolean }
  | { kind: "uploaded"; uploadedAt: string };

export function proposalPresentationStep(
  proposal: Pick<CurrentUserProposal, "presentation" | "speakerStatus">,
): ProposalPresentationStep | null {
  const presentation = proposal.presentation;
  if (!presentation) return null;
  if (proposal.speakerStatus !== "confirmed") return { kind: "confirm" };
  if (presentation.uploadedAt) return { kind: "uploaded", uploadedAt: presentation.uploadedAt };
  return { kind: "upload", dueAt: presentation.dueAt, required: presentation.required };
}
