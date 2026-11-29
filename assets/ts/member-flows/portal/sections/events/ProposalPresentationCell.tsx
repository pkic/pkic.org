import { eventProposalSpeakerPath } from "../../../../../shared/event-participant-paths";
import { formatDate, formatDateTime } from "../../../../../shared/format-date";
import type { CurrentUserProposal } from "../../../../../shared/schemas/current-user-proposals";
import { PRESENTATION_REVIEW_STATUS_LABELS } from "../../../../../shared/schemas/presentation-versions";
import { usePortalHashLocation } from "../../hash-location";
import { ButtonLink } from "../../../../ui/Button";
import { Badge } from "../../../../ui/Badge";
import { proposalPresentationStep } from "./app/proposal-presentation-step";

const href = usePortalHashLocation.hrefs;

/** The Presentation column of a speaker's proposals: the next step, or nothing before acceptance. */
export function ProposalPresentationCell({ slug, proposal }: { slug: string; proposal: CurrentUserProposal }) {
  const step = proposalPresentationStep(proposal);
  if (!step) return null;
  if (step.kind === "awaiting_review") return <span class="pk-muted">Waiting for the organizers</span>;
  if (step.kind === "invitation_expired")
    return <span class="pk-muted">Invitation expired. Ask the organizers for a new one.</span>;
  if (step.kind === "confirm")
    return (
      <div class="pk-stack pk-stack--snug">
        <ButtonLink href={href(eventProposalSpeakerPath(slug, proposal.id, "participation"))}>
          Confirm participation
        </ButtonLink>
        <span class="pk-muted pk-small">Then upload your presentation</span>
      </div>
    );
  if (step.kind === "closed") return <span class="pk-muted">Upload deadline passed</span>;
  const presentations = href(eventProposalSpeakerPath(slug, proposal.id, "presentations"));
  if (step.kind === "uploaded") {
    const revise = step.reviewStatus === "needs_revision" || step.reviewStatus === "rejected";
    return (
      <div class="pk-cluster">
        {revise && step.reviewStatus ? (
          <Badge tone={step.reviewStatus === "rejected" ? "danger" : "warn"}>
            {PRESENTATION_REVIEW_STATUS_LABELS[step.reviewStatus]}
          </Badge>
        ) : (
          <span>Uploaded {formatDate(step.uploadedAt)}</span>
        )}
        {!step.closed && <a href={presentations}>Replace</a>}
      </div>
    );
  }
  return (
    <div class="pk-stack pk-stack--snug">
      <ButtonLink href={presentations}>Upload presentation</ButtonLink>
      {step.required && step.dueAt && <span class="pk-muted pk-small">Due {formatDateTime(step.dueAt)}</span>}
    </div>
  );
}
