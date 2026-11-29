/**
 * The event home's reminder that an accepted proposal still needs the
 * speaker's presentation. The API selects the due proposals, so the card only
 * appears while one exists; a proposal that is not accepted never shows here.
 */
import { eventClock } from "../../../../../../shared/event-clock";
import { eventProposalSpeakerPath } from "../../../../../../shared/event-participant-paths";
import { formatDateTimeInZone } from "../../../../../../shared/format-date";
import { formatNumber } from "../../../../../../shared/format-number";
import { currentUserProposalsListResponseSchema } from "../../../../../../shared/schemas/current-user-proposals";
import { ErrorAlert } from "../../../../../components/ErrorAlert";
import { useData } from "../../../../../hooks/useData";
import { getJson } from "../../../../../shared/api-client";
import { ButtonLink } from "../../../../../ui/Button";
import { usePortalHashLocation } from "../../../hash-location";
import { EventCard } from "./EventCard";
import type { ParticipantEventDetail } from "./event-app-model";
import { proposalPresentationStep } from "./proposal-presentation-step";

const href = usePortalHashLocation.hrefs;

export function PresentationDueCard({ event }: { event: ParticipantEventDetail }) {
  const due = useData(() => {
    const query = new URLSearchParams({ eventId: event.id, presentationDue: "true", limit: "1" });
    return getJson(`/api/v1/users/current/proposals?${query}`, currentUserProposalsListResponseSchema);
  }, [event.id]);
  if (due.error) return <ErrorAlert error={due.error} />;
  const proposal = due.data?.proposals[0];
  if (!proposal) return null;
  const total = due.data?.page.total ?? 1;
  if (total > 1)
    return (
      <EventCard eyebrow="Your presentations" title="Upload your presentations">
        <p>{formatNumber(total)} accepted proposals still need a presentation.</p>
        <div class="pk-cluster">
          <ButtonLink variant="primary" href={href(`/events/${encodeURIComponent(event.slug)}/submissions`)}>
            View proposals
          </ButtonLink>
        </div>
      </EventCard>
    );
  const step = proposalPresentationStep(proposal);
  const dueAt = proposal.presentation?.dueAt;
  const confirm = step?.kind === "confirm";
  return (
    <EventCard eyebrow="Your presentation" title={confirm ? "Confirm your participation" : "Upload your presentation"}>
      {dueAt && <p class="pk-event-card__meta">Due {formatDateTimeInZone(dueAt, eventClock(event))}</p>}
      <p>
        {confirm
          ? `“${proposal.title}” was accepted. Confirm your participation, then upload your presentation.`
          : `“${proposal.title}” has no presentation yet.`}
      </p>
      <div class="pk-cluster">
        <ButtonLink
          variant="primary"
          href={href(eventProposalSpeakerPath(event.slug, proposal.id, confirm ? "participation" : "presentations"))}
        >
          {confirm ? "Confirm participation" : "Upload presentation"}
        </ButtonLink>
      </div>
    </EventCard>
  );
}
