import { eventProposalSpeakerPath } from "../../../../../shared/event-participant-paths";
import { formatDate } from "../../../../../shared/format-date";
import type { CurrentUserProposal } from "../../../../../shared/schemas/current-user-proposals";
import { usePortalHashLocation } from "../../hash-location";
import { ButtonLink } from "../../../../ui/Button";
import { proposalPresentationStep } from "./app/proposal-presentation-step";

const href = usePortalHashLocation.hrefs;

/** The Presentation column of a speaker's proposals: the next step, or nothing before acceptance. */
export function ProposalPresentationCell({ slug, proposal }: { slug: string; proposal: CurrentUserProposal }) {
  const step = proposalPresentationStep(proposal);
  if (!step) return null;
  if (step.kind === "confirm")
    return (
      <div class="pk-stack pk-stack--snug">
        <ButtonLink href={href(eventProposalSpeakerPath(slug, proposal.id, "participation"))}>
          Confirm participation
        </ButtonLink>
        <span class="pk-muted pk-small">Then upload your presentation</span>
      </div>
    );
  const presentations = href(eventProposalSpeakerPath(slug, proposal.id, "presentations"));
  if (step.kind === "uploaded")
    return (
      <div class="pk-cluster">
        <span>Uploaded {formatDate(step.uploadedAt)}</span>
        <a href={presentations}>Replace</a>
      </div>
    );
  return (
    <div class="pk-stack pk-stack--snug">
      <ButtonLink href={presentations}>Upload presentation</ButtonLink>
      {step.required && step.dueAt && <span class="pk-muted pk-small">Due {formatDate(step.dueAt)}</span>}
    </div>
  );
}
