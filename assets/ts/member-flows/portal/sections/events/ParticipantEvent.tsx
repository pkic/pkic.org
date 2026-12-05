import { portalSession } from "../../state";
import { lazy, Suspense } from "preact/compat";
import { useEffect, useState } from "preact/hooks";
import { useHashLocation } from "wouter/use-hash-location";
import {
  eventAgendaRoute,
  eventVirtualRoomRoute,
  isMyAgendaQuery,
} from "../../../../../shared/event-participation-link";
import type { ComponentChildren } from "preact";
import { eventParticipantRecordPath, eventProposalSpeakerPath } from "../../../../../shared/event-participant-paths";
import { eventClock } from "../../../../../shared/event-clock";
import { useBoundaryClock } from "../../../../hooks/useBoundaryClock";
import { useData } from "../../../../hooks/useData";
import { getJson, ApiClientError } from "../../../../shared/api-client";
import { eventDetailResponseSchema } from "../../../../../shared/schemas/event-management";
import type { z } from "zod";
import { currentUserProposalsListResponseSchema } from "../../../../../shared/schemas/current-user-proposals";
import { proposalAccessReadResponseSchema } from "../../../../../shared/schemas/proposal-management";
import { speakerSelfServiceReadResponseSchema } from "../../../../../shared/schemas/speaker-self-service";
import { eventFormsResponseSchema, eventTermsResponseSchema } from "../../../../../shared/schemas/forms";
import { ApiDataTable } from "../../../../components/ApiDataTable";
import { ParticipantRegistration } from "../../../../components/events/ParticipantRegistration";
import { ParticipantSubmission } from "../../../../components/events/ParticipantSubmission";
import { ParticipantPresentation } from "../../../../components/events/ParticipantPresentation";
import { ProposalPresentationCell } from "./ProposalPresentationCell";
import { ParticipantSpeaker } from "../../../../components/events/ParticipantSpeaker";
import { Spinner } from "../../../../components/Spinner";
import { Badge, PlainStatus } from "../../../../components/Badge";
import { Tabs } from "../../../../ui/Tabs";
import { ParticipantEventNavigation, ParticipantLeadScanner } from "./ParticipantEventNavigation";
import { Alert } from "../../../../ui/Alert";
import { usePortalHashLocation } from "../../hash-location";
import { portalHashParam } from "../../hash-route";
import { EventAppHero, EventHome } from "./app/EventHome";
import { SectionHeading } from "../../../../ui/SectionHeading";
import { EventTicket } from "./app/EventTicket";
import { EventMore } from "./app/EventMore";
import { attendanceStanding } from "../../../../shared/viewer-attendance";
import { canInviteColleagues, eventRegistrationStanding } from "./app/event-app-model";
import { hasEventProposals, hasEventPromotionMaterials, participantEventAppSubject } from "./app/event-app-tabs";

const EventNotRegistering = lazy(() =>
  import("./app/EventNotRegistering").then((module) => ({ default: module.EventNotRegistering })),
);
const EventRegister = lazy(() => import("./app/EventRegister").then((module) => ({ default: module.EventRegister })));
const loadMyAgenda = () => import("./detail/participation/MyAgenda");
const MyAgenda = lazy(() => loadMyAgenda().then((module) => ({ default: module.MyAgenda })));
const EventCheckIn = lazy(() => import("./app/EventCheckIn").then((module) => ({ default: module.EventCheckIn })));
const VirtualRoom = lazy(() =>
  import("./app/virtual-room/VirtualRoom").then((module) => ({ default: module.VirtualRoom })),
);
const MyPromotionKits = lazy(() =>
  import("./detail/agenda/MyPromotionKits").then((module) => ({ default: module.MyPromotionKits })),
);
const MySessionManagement = lazy(() =>
  import("./detail/participation/MySessionManagement").then((module) => ({ default: module.MySessionManagement })),
);
const SponsorLeads = lazy(() =>
  import("./detail/agenda/SponsorLeads").then((module) => ({ default: module.SponsorLeads })),
);
type EventDetail = z.infer<typeof eventDetailResponseSchema>["event"];
type Selection = {
  kind?: "registration" | "proposal";
  resourceId?: string;
  tab?: string;
  pointToken?: string;
  sponsorId?: string;
  leadId?: string;
};
const href = usePortalHashLocation.hrefs;
/**
 * How long the virtual room stays connected while its attendee looks at another page of the event, so a
 * quick look at the agenda does not make them join the room and its chat again.
 */
const ROOM_KEPT_AWAY_MS = 10 * 60_000;

/** True while `shown`, and for `keepMs` after it stops being shown. */
function useKeptAway(shown: boolean, keepMs: number): boolean {
  const [kept, setKept] = useState(shown);
  useEffect(() => {
    if (shown) {
      setKept(true);
      return;
    }
    const release = setTimeout(() => setKept(false), keepMs);
    return () => clearTimeout(release);
  }, [shown, keepMs]);
  return shown || kept;
}
/** The compact header's title for each participant page other than the event home. */
const PAGE_LABELS: Record<string, string> = {
  registration: "Registration",
  program: "Agenda",
  agenda: "My agenda",
  promotion: "Share & Invite",
  "lead-scanner": "Lead scanner",
  "sponsor-leads": "Leads",
  "session-management": "My sessions",
  ticket: "Ticket",
  "check-in": "Check in",
  virtual: "Virtual room",
  more: "More",
};

export function ParticipantEventPage({ slug, ...selection }: Selection & { slug: string }) {
  const loaded = useData(
    () => getJson(`/api/v1/events/${encodeURIComponent(slug)}`, eventDetailResponseSchema),
    [slug],
  );
  if (loaded.loading) return <Spinner label="Loading event…" />;
  if (!loaded.data) return <Alert tone="danger">{loaded.error}</Alert>;
  return <ParticipantEvent event={loaded.data.event} {...selection} onRegistered={loaded.reload} />;
}

export function ParticipantEvent({
  event,
  kind,
  resourceId,
  tab,
  pointToken,
  sponsorId,
  leadId,
  onRegistered,
}: Selection & { event: EventDetail; onRegistered?: () => Promise<void> }) {
  const [location, navigate] = useHashLocation();
  const now = useBoundaryClock((at) => {
    const future = [event.startsAt, event.endsAt]
      .map((stamp) => Date.parse(stamp ?? ""))
      .filter((instant) => instant > at);
    return future.length ? Math.min(...future) : null;
  });
  // One agenda route: the whole program, or with `?mine=1` the same view filtered to the reader's sessions.
  const mine = isMyAgendaQuery(new URLSearchParams(location.split("?", 2)[1] ?? ""));
  const base = `/events/${encodeURIComponent(event.slug)}`;
  // The ticket page follows the rule that lists its tab. A reader without a
  // registration lands on the event home, which offers registration instead.
  const ticketless = tab === "ticket" && !eventRegistrationStanding(event).registered;
  useEffect(() => {
    if (ticketless) navigate(base, { replace: true });
  }, [ticketless, base, navigate]);
  // The room shows the agenda on a tab: its code is fetched while the room opens, so the tab opens at once.
  useEffect(() => {
    if (tab === "virtual") void loadMyAgenda();
  }, [tab]);
  const inRoom = tab === "virtual";
  const roomKept = useKeptAway(inRoom, ROOM_KEPT_AWAY_MS);
  const registrationId = event.participation?.registrationId;
  const hasProposals = hasEventProposals(event);
  const active =
    kind === "registration"
      ? "registration"
      : kind === "proposal" || tab === "submissions"
        ? "proposals"
        : tab === "register" || tab === "not-registering"
          ? tab
          : tab === "agenda"
            ? mine
              ? "agenda"
              : "program"
            : tab === "promotion"
              ? "promotion"
              : tab === "lead-scanner"
                ? "lead-scanner"
                : tab === "leads"
                  ? "sponsor-leads"
                  : tab === "session-management"
                    ? "session-management"
                    : (tab === "ticket" && !ticketless) || tab === "more" || tab === "virtual" || tab === "check-in"
                      ? tab
                      : "overview";
  const tabs = [
    { id: "overview", label: "Overview", href: href(base) },
    { id: "program", label: "Agenda", href: href(eventAgendaRoute(event.slug)) },
    ...(tab === "register" ? [{ id: "register", label: "Register", href: href(base + "/register/") }] : []),
    ...(eventRegistrationStanding(event).status === "registered"
      ? [{ id: "agenda", label: "My agenda", href: href(eventAgendaRoute(event.slug, { mine: true })) }]
      : []),
    ...(eventRegistrationStanding(event).registered
      ? [
          { id: "ticket", label: "Ticket", href: href(base + "/ticket") },
          { id: "virtual", label: "Virtual room", href: href(eventVirtualRoomRoute(event.slug)) },
        ]
      : []),
    ...(registrationId
      ? [
          {
            id: "registration",
            label: "Registration",
            href: href(eventParticipantRecordPath(event.slug, "registration", registrationId)),
          },
        ]
      : []),
    ...(hasEventPromotionMaterials(event)
      ? [{ id: "promotion", label: "Share & Invite", href: href(base + "/promotion") }]
      : []),
    ...(hasProposals
      ? [
          {
            id: "proposals",
            label: "Proposals",
            href: href(base + "/submissions"),
          },
          { id: "session-management", label: "My sessions", href: href(base + "/session-management") },
        ]
      : []),
  ];
  const navigation = (
    <ParticipantEventNavigation
      event={participantEventAppSubject(event)}
      activeId={active}
      items={tabs}
      appBar={active !== "virtual"}
    />
  );
  // Every page belongs to this event; the section title follows its persistent hero.
  const header = (recordTitle?: string) => (
    <>
      <EventAppHero event={event} />
      {navigation}
      {active !== "overview" && active !== "register" && active !== "not-registering" && (
        <SectionHeading level={3} class={kind === "proposal" ? undefined : "pk-participant-event__page-title"}>
          {kind === "proposal" ? (recordTitle ?? "Proposal") : (PAGE_LABELS[active] ?? "Proposals")}
        </SectionHeading>
      )}
    </>
  );
  return (
    <div class="pk-stack" data-event-room={tab === "virtual" ? "" : undefined}>
      {kind !== "proposal" && header()}
      {kind === "registration" && resourceId ? (
        <ParticipantRegistration
          registrationId={resourceId}
          eventId={event.id}
          slug={event.slug}
          focusDay={portalHashParam(window.location.hash, "day")}
        />
      ) : kind === "proposal" && resourceId ? (
        <ParticipantProposal event={event} proposalId={resourceId} facet={tab} header={header} />
      ) : tab === "register" ? (
        <Suspense fallback={<Spinner label="Loading registration…" />}>
          <EventRegister event={event} onRegistered={onRegistered} />
        </Suspense>
      ) : tab === "not-registering" ? (
        <Suspense fallback={<Spinner />}>
          <EventNotRegistering slug={event.slug} />
        </Suspense>
      ) : tab === "agenda" ? (
        <Suspense fallback={<Spinner />}>
          <MyAgenda
            slug={event.slug}
            eventId={event.id}
            eventName={event.name}
            mine={mine}
            canPersonalize={eventRegistrationStanding(event).status === "registered"}
          />
        </Suspense>
      ) : tab === "session-management" ? (
        <Suspense fallback={<Spinner />}>
          <MySessionManagement slug={event.slug} />
        </Suspense>
      ) : tab === "promotion" && hasEventPromotionMaterials(event) ? (
        <Suspense fallback={<Spinner />}>
          <MyPromotionKits
            slug={event.slug}
            canInvite={canInviteColleagues(event, now)}
            attendeeEligible={eventRegistrationStanding(event).status === "registered"}
            speakerEligible={hasProposals || Boolean(event.participation?.speakerSessions)}
            share={
              event.participation?.promotion
                ? {
                    shareUrl: new URL(event.participation.promotion.sharePath, window.location.origin).href,
                    badgeVersion: event.participation.promotion.badgeVersion,
                    eventName: event.name,
                    eventSlug: event.slug,
                  }
                : undefined
            }
          />
        </Suspense>
      ) : tab === "lead-scanner" ? (
        <ParticipantLeadScanner eventId={event.id} slug={event.slug} scannerAccess={event.scannerAccess} />
      ) : tab === "leads" ? (
        "sponsorLeadAccess" in event && event.sponsorLeadAccess ? (
          <Suspense fallback={<Spinner label="Loading sponsor leads…" />}>
            <SponsorLeads slug={event.slug} timeZone={eventClock(event)} sponsorId={sponsorId} leadId={leadId} />
          </Suspense>
        ) : (
          <Alert tone="danger">Sponsor leads are not available for your current identity.</Alert>
        )
      ) : tab === "submissions" ? (
        <ParticipantProposals event={event} />
      ) : tab === "virtual" ? null : tab === "ticket" && !ticketless ? (
        <EventTicket event={event} onSettled={onRegistered} />
      ) : tab === "check-in" ? (
        <Suspense fallback={<Spinner />}>
          <EventCheckIn slug={event.slug} pointToken={pointToken} />
        </Suspense>
      ) : tab === "more" ? (
        <EventMore event={event} />
      ) : (
        <EventHome event={event} now={now} />
      )}
      {roomKept ? (
        <div class="pk-participant-event__room" hidden={!inRoom}>
          <Suspense fallback={<Spinner />}>
            <VirtualRoom
              slug={event.slug}
              away={!inRoom}
              inPerson={"viewer" in event && event.viewer ? attendanceStanding(event.viewer).holdsInPersonSeat : false}
              motifUrl={event.motifUrl}
              agenda={(program, locationId) => (
                <Suspense fallback={<Spinner />}>
                  <MyAgenda
                    embedded
                    focusLocation={locationId ?? undefined}
                    program={program}
                    slug={event.slug}
                    eventId={event.id}
                    eventName={event.name}
                    canPersonalize={eventRegistrationStanding(event).status === "registered"}
                  />
                </Suspense>
              )}
            />
          </Suspense>
        </div>
      ) : null}
    </div>
  );
}

function ParticipantProposals({ event }: { event: EventDetail }) {
  return (
    <ApiDataTable
      urlState="event-proposals"
      endpoint="/api/v1/users/current/proposals"
      responseSchema={currentUserProposalsListResponseSchema}
      params={{ eventId: event.id }}
      resolve={(data) => data.proposals}
      resolvePage={(data) => data.page}
      paginate
      caption="Your event proposals"
      columns={[
        {
          header: "Title",
          cell: (proposal) => (
            <a href={href(eventParticipantRecordPath(event.slug, "proposal", proposal.id))}>{proposal.title}</a>
          ),
        },
        { header: "Status", cell: (proposal) => <Badge status={proposal.status} /> },
        {
          header: "Participation",
          cell: (proposal) =>
            proposal.speakerStatus === "confirmed" ? (
              <PlainStatus status={proposal.speakerStatus} />
            ) : proposal.speakerStatus ? (
              <Badge status={proposal.speakerStatus} />
            ) : (
              "—"
            ),
        },
        { header: "Role", cell: (proposal) => (proposal.role === "submitter" ? "Submitter" : "Speaker") },
        {
          header: "Presentation",
          cell: (proposal) => <ProposalPresentationCell slug={event.slug} proposal={proposal} />,
        },
      ]}
    />
  );
}

async function optionalRecord<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 404) return null;
    throw error;
  }
}

function ParticipantProposal({
  event,
  proposalId,
  facet,
  header,
}: {
  event: EventDetail;
  proposalId: string;
  facet?: string;
  header: (title?: string) => ComponentChildren;
}) {
  const base = `/api/v1/proposals/${encodeURIComponent(proposalId)}`;
  const intendedSpeaker = portalHashParam(window.location.hash, "speaker");
  const activeUserId = portalSession.value?.identity.id;
  const loaded = useData(async () => {
    if (intendedSpeaker && intendedSpeaker !== activeUserId) {
      throw new Error(
        "This invitation is for a different account. Sign out and sign in with the account invited to speak.",
      );
    }
    const [submission, speaker, forms, speakerTerms] = await Promise.all([
      optionalRecord(getJson(base + "/submission", proposalAccessReadResponseSchema)),
      optionalRecord(getJson(base + "/participation", speakerSelfServiceReadResponseSchema)),
      getJson(
        `/api/v1/events/${encodeURIComponent(event.slug)}/forms/placements/proposal_submission`,
        eventFormsResponseSchema,
      ),
      getJson(`/api/v1/events/${encodeURIComponent(event.slug)}/terms?audience=speaker`, eventTermsResponseSchema),
    ]);
    if (
      (!submission && !speaker) ||
      (submission?.proposal.event_id && submission.proposal.event_id !== event.id) ||
      (speaker?.proposal.eventId && speaker.proposal.eventId !== event.id)
    )
      throw new Error(
        "This proposal is unavailable for this account. Sign in with the account invited to participate, or contact the proposer.",
      );
    return { submission, speaker, forms, speakerTerms };
  }, [proposalId, event.id, intendedSpeaker, activeUserId]);
  if (loaded.loading)
    return (
      <>
        {header()}
        <Spinner label="Loading proposal…" />
      </>
    );
  if (!loaded.data)
    return (
      <>
        {header()}
        <Alert tone="danger">{loaded.error}</Alert>
      </>
    );
  const { submission, speaker, forms, speakerTerms } = loaded.data;
  const route = eventParticipantRecordPath(event.slug, "proposal", proposalId);
  const presentations = speaker?.proposal.status === "accepted" && speaker.speaker.status !== "declined";
  // A presentations link for a proposal that is not accepted opens the speaker profile instead.
  const requested = facet === "presentations" && !presentations && speaker ? "participation" : facet;
  const active = requested ?? (submission ? "submission" : "participation");
  return (
    <div class="pk-stack">
      {header(submission?.proposal.title ?? speaker?.proposal.title)}
      <Tabs
        label="Proposal"
        activeId={active}
        items={[
          ...(submission
            ? [
                { id: "submission", label: "Submission", href: href(route) },
                { id: "speakers", label: "Speakers", href: href(route + "/speakers") },
              ]
            : []),
          ...(speaker
            ? [
                {
                  id: "participation",
                  label: "Speaker profile",
                  href: href(eventProposalSpeakerPath(event.slug, proposalId, "participation")),
                },
              ]
            : []),
          // Presentations exist only once the proposal is accepted; earlier, nobody is told they will present.
          ...(presentations
            ? [
                {
                  id: "presentations",
                  label: "Presentations",
                  href: href(eventProposalSpeakerPath(event.slug, proposalId, "presentations")),
                },
              ]
            : []),
        ]}
      />
      {active === "participation" && speaker ? (
        <ParticipantSpeaker data={speaker} eventSlug={event.slug} terms={speakerTerms.terms} reload={loaded.reload} />
      ) : active === "presentations" && speaker && presentations ? (
        <ParticipantPresentation
          data={speaker}
          reload={loaded.reload}
          profileHref={href(eventProposalSpeakerPath(event.slug, proposalId, "participation"))}
        />
      ) : submission && ["submission", "speakers"].includes(active) ? (
        <ParticipantSubmission data={submission} forms={forms} event={event} facet={active} reload={loaded.reload} />
      ) : (
        <Alert>This view is not available for your role.</Alert>
      )}
    </div>
  );
}
