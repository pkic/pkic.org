import { availableScannerActions } from "../../../../../shared/event-scanner-permissions";
import { lazy, Suspense } from "preact/compat";
import { useEffect, useMemo } from "preact/hooks";
import { Field } from "../../../../ui/Field";
import { Select } from "../../../../ui/TextControl";
import { hasEventAgendaPermission } from "./event-agenda-access";
import { eventDetailResponseSchema } from "../../../../../shared/schemas/event-management";
import { ErrorAlert } from "../../../../components/ErrorAlert";
import { Spinner } from "../../../../components/Spinner";
import { PageHeader } from "../../../../ui/PageHeader";
import { useData } from "../../../../hooks/useData";
import { getJson } from "../../../../shared/api-client";
import { usePortalHashLocation } from "../../hash-location";
import { portalSession } from "../../state";
import { portalHasPermissionAtAnyScope } from "../../shell/portal-navigation";
import { canOpenGroupWorkspace } from "./event-destination";
import type { PortalSession } from "../../types";
import { createScannerEventBootstrap } from "./detail/scanner/scanner-event-bootstrap";
import { databaseIdSchema } from "../../../../../shared/schemas/identifiers";
import { readHashQueryParam } from "../../../../ui/url-query";
import { ScannerEventNavigation } from "./ParticipantEventNavigation";
import { eventAgendaRoute } from "../../../../../shared/event-participation-link";
import { EventHero } from "./app/EventHero";
import { EventStaffScanner } from "../management/EventStaffScanner";

const scannerEventBootstrap = createScannerEventBootstrap(() => portalSession.value);

const EventScanner = lazy(() =>
  import("./detail/scanner/EventScanner").then((module) => ({ default: module.EventScanner })),
);
const ParticipantEvent = lazy(() =>
  import("./ParticipantEvent").then((module) => ({ default: module.ParticipantEvent })),
);
const ParticipantEventPage = lazy(() =>
  import("./ParticipantEvent").then((module) => ({ default: module.ParticipantEventPage })),
);

const EventList = lazy(() => import("./EventList").then((module) => ({ default: module.EventList })));
const ProposalPrograms = lazy(() =>
  import("../management/ProposalPrograms").then((module) => ({ default: module.ProposalPrograms })),
);
type EventWorkspaceProps =
  | { view: "list" }
  | { view: "participant"; slug: string; kind: "registration" | "proposal"; resourceId: string; tab?: string }
  | { view: "detail"; slug: string; tab?: string; subTab?: string; detailSegment?: string }
  | { view: "proposal"; slug: string; resourceId: string; tab?: string; segment?: string }
  | { view: "registration"; slug: string; resourceId: string };

function ScopedScannerRoute({ slug, sponsorId, section }: { slug: string; sponsorId?: string; section?: string }) {
  const [, navigate] = usePortalHashLocation();
  const session = portalSession.value;
  const requestKey = JSON.stringify([slug, sponsorId, session?.sessionId, session?.identity.id]);
  const request = useMemo(() => ({ key: requestKey, controller: new AbortController() }), [requestKey]).controller;
  useEffect(() => () => request.abort(), [request]);
  const event = useData(() => scannerEventBootstrap.load(slug, sponsorId, request.signal), [request]);
  if (event.loading) return <Spinner label="Loading event scanner…" />;
  if (event.error || !event.data) return <ErrorAlert error={event.error ?? "Event unavailable"} />;
  const scannerAccess = "scannerAccess" in event.data.event ? event.data.event.scannerAccess : undefined;
  const permission = sponsorId ? "agenda:leads_capture" : "agenda:scan";
  const can = (value: import("../../../../../shared/schemas/permissions").Permission) =>
    hasEventAgendaPermission(event.data!.event.id, value, sponsorId);
  const allowedActions = availableScannerActions(can);
  const canPrintLabels = !sponsorId && (can("events:manage") || can("agenda:badge_print"));
  if (
    sponsorId
      ? !can(permission as "agenda:leads_capture") ||
        !scannerAccess?.sponsors.some((sponsor) => sponsor.id === sponsorId)
      : !(section === "print" && canPrintLabels) && (!allowedActions.length || !scannerAccess?.canScan)
  )
    return <ErrorAlert error="Your current identity does not have permission to scan for this event." />;
  const showScannerContext = Boolean(sponsorId || scannerAccess?.canScan);
  const selectedSession = sponsorId ? null : readHashQueryParam("session");
  const target = selectedSession === null ? null : databaseIdSchema.safeParse(selectedSession);
  if (target && !target.success) return <ErrorAlert error="This session is not available for check-in." />;
  return (
    <div class="pk pk-stack portal-section">
      <EventHero
        title={event.data.event.name}
        back={{ href: usePortalHashLocation.hrefs("/events"), label: "Events" }}
      />
      <ScannerEventNavigation
        event={{ ...event.data.event, slug }}
        activeId={sponsorId ? "lead-scanner" : "scanner"}
        items={[
          {
            id: "overview",
            label: "Overview",
            href: usePortalHashLocation.hrefs(`/events/${encodeURIComponent(slug)}`),
          },
          { id: "program", label: "Agenda", href: usePortalHashLocation.hrefs(eventAgendaRoute(slug)) },
          {
            id: "agenda",
            label: "My agenda",
            href: usePortalHashLocation.hrefs(eventAgendaRoute(slug, { mine: true })),
          },
        ]}
      />
      {scannerAccess && showScannerContext && scannerAccess.sponsors.length + Number(scannerAccess.canScan) > 1 && (
        <Field label="Scanning context">
          {(control) => (
            <Select
              {...control}
              value={sponsorId ?? "event"}
              onChange={(change) =>
                navigate(
                  change.currentTarget.value === "event"
                    ? `/events/${encodeURIComponent(slug)}/scanner`
                    : `/events/${encodeURIComponent(slug)}/sponsors/${encodeURIComponent(change.currentTarget.value)}/scanner`,
                )
              }
            >
              {scannerAccess.canScan && <option value="event">Event admission and attendance</option>}
              {scannerAccess.sponsors.map((sponsor) => (
                <option value={sponsor.id}>Lead capture · {sponsor.name}</option>
              ))}
            </Select>
          )}
        </Field>
      )}
      <Suspense fallback={<Spinner />}>
        {sponsorId ? (
          <EventScanner
            key={`${slug}:${sponsorId}:${session?.identity.id ?? ""}`}
            slug={slug}
            allowedActions={["lead"]}
            sponsorId={sponsorId}
            sponsorName={scannerAccess?.sponsors.find((sponsor) => sponsor.id === sponsorId)?.name}
            onExit={() => navigate(`/events/${encodeURIComponent(slug)}/leads`)}
            operatorUserId={session?.identity.id ?? ""}
          />
        ) : (
          <EventStaffScanner
            key={`${slug}:${target?.success ? target.data : "entrance"}:${session?.identity.id ?? ""}`}
            eventId={event.data.event.id}
            slug={slug}
            basePath={`/events/${encodeURIComponent(slug)}/scanner`}
            section={section}
            occurrenceId={target?.success ? target.data : null}
            canPrintLabels={canPrintLabels}
          />
        )}
      </Suspense>
    </div>
  );
}

/**
 * Canonical event management lives in groups. These legacy routes resolve an
 * event to its owning group only for a caller who can open that group's
 * workspace; they never provide an independent system-level management
 * workspace. Everyone else — and every attendee-facing tab — gets the
 * group-independent event page, never a redirect into a refusal.
 */
function LegacyEventRoute({
  slug,
  mapPath,
  audienceFallback = false,
  audienceTab,
}: {
  slug: string;
  mapPath: (base: string) => string;
  audienceFallback?: boolean;
  audienceTab?: string;
}) {
  const [, navigate] = usePortalHashLocation();
  const detail = useData(
    () => getJson(`/api/v1/events/${encodeURIComponent(slug)}`, eventDetailResponseSchema),
    [slug],
  );
  const event = detail.data?.event;
  const ownerGroupId = event && "ownerGroupId" in event ? event.ownerGroupId : null;
  const eventId = detail.data?.event.id ?? null;
  const target =
    !audienceFallback && ownerGroupId && eventId && canOpenGroupWorkspace(portalSession.value, ownerGroupId, eventId)
      ? mapPath(`/groups/${encodeURIComponent(ownerGroupId)}/events/${encodeURIComponent(eventId)}`)
      : null;

  useEffect(() => {
    if (target) navigate(target, { replace: true });
  }, [target, navigate]);

  if (detail.loading) return <Spinner label="Loading event…" />;
  if (detail.error) return <ErrorAlert error={detail.error} />;
  if (target || !event) return null;
  // Every reader lands on the event app: the caller's own registration,
  // proposals, agenda, ticket and scanner tabs come from the caller-scoped
  // projection, and a reader who has none of them yet sees the event home
  // with its registration offer rather than a separate plain detail page.
  return (
    <ParticipantEvent event={event} tab={audienceFallback ? audienceTab : undefined} onRegistered={detail.reload} />
  );
}

/**
 * ProposalPrograms is the proposal-only surface for identities that cannot
 * see the events management list at all; an events:read holder manages
 * proposals through the event detail workspace instead, so showing both
 * here would duplicate the same proposals twice.
 */
export function eventListShowsProposalPrograms(session: PortalSession | null): boolean {
  return (
    portalHasPermissionAtAnyScope(session, "proposals:read") && !portalHasPermissionAtAnyScope(session, "events:read")
  );
}

export function EventWorkspace(props: EventWorkspaceProps) {
  const session = portalSession.value;
  useEffect(() => scannerEventBootstrap.sessionChanged(), [session?.sessionId, session?.identity.id]);
  if (props.view === "detail" && props.tab === "lead-scanner")
    return (
      <div class="pk pk-stack portal-section">
        <Suspense fallback={<Spinner />}>
          <ParticipantEventPage slug={props.slug} tab="lead-scanner" />
        </Suspense>
      </div>
    );
  if (props.view === "detail" && props.tab === "leads")
    return (
      <div class="pk pk-stack portal-section">
        <Suspense fallback={<Spinner />}>
          <ParticipantEventPage slug={props.slug} tab="leads" sponsorId={props.subTab} leadId={props.detailSegment} />
        </Suspense>
      </div>
    );
  // A check-in link (`/events/:slug/check-in/:code`) opens the attendee's own check-in, never the workspace.
  if (props.view === "detail" && props.tab === "check-in")
    return (
      <div class="pk pk-stack portal-section">
        <Suspense fallback={<Spinner />}>
          <ParticipantEventPage slug={props.slug} tab="check-in" pointToken={props.subTab} />
        </Suspense>
      </div>
    );
  if (
    props.view === "detail" &&
    (props.tab === "scanner" || (props.tab === "sponsors" && props.subTab && props.detailSegment === "scanner"))
  )
    return (
      <ScopedScannerRoute
        slug={props.slug}
        sponsorId={props.tab === "sponsors" ? props.subTab : undefined}
        section={props.tab === "scanner" ? props.subTab : undefined}
      />
    );
  if (props.view === "participant")
    return (
      <div class="pk pk-stack portal-section">
        <Suspense fallback={<Spinner />}>
          <ParticipantEventPage slug={props.slug} kind={props.kind} resourceId={props.resourceId} tab={props.tab} />
        </Suspense>
      </div>
    );
  if (props.view === "list") {
    // The list is a page of its own, so it opens with the anatomy's first
    // region rather than the workspace's legacy heading.
    return (
      <div class="pk pk-stack portal-section">
        <PageHeader title="Events" hideOnMobile />
        <Suspense fallback={<Spinner />}>
          <div class="pk-stack">
            <EventList />
            {eventListShowsProposalPrograms(portalSession.value) && <ProposalPrograms />}
          </div>
        </Suspense>
      </div>
    );
  }

  let content;
  if (props.view === "proposal") {
    content = (
      <LegacyEventRoute
        slug={props.slug}
        mapPath={(base) =>
          `${base}/proposals/${encodeURIComponent(props.resourceId)}${props.tab ? `/${encodeURIComponent(props.tab)}` : ""}${
            props.segment ? `/${encodeURIComponent(props.segment)}` : ""
          }`
        }
      />
    );
  } else if (props.view === "registration") {
    content = (
      <LegacyEventRoute
        slug={props.slug}
        mapPath={(base) => `${base}/registrations/${encodeURIComponent(props.resourceId)}`}
      />
    );
  } else {
    const tab = props.tab;
    const subTab = props.subTab;
    content = (
      <LegacyEventRoute
        slug={props.slug}
        audienceFallback={
          !tab ||
          tab === "overview" ||
          tab === "register" ||
          tab === "not-registering" ||
          tab === "submissions" ||
          tab === "agenda" ||
          tab === "promotion" ||
          tab === "session-management" ||
          tab === "ticket" ||
          tab === "virtual" ||
          tab === "more"
        }
        audienceTab={props.tab}
        mapPath={(base) => {
          if (!tab || tab === "overview") return base;
          const section =
            tab === "team"
              ? "settings/team"
              : tab === "promoters"
                ? "stats/promoters"
                : tab === "badges"
                  ? "registrations/badges"
                  : encodeURIComponent(tab);
          return `${base}/${section}${subTab ? `/${encodeURIComponent(subTab)}` : ""}${props.detailSegment ? `/${props.detailSegment.split("/").map(encodeURIComponent).join("/")}` : ""}`;
        }}
      />
    );
  }
  return (
    <div class="pk pk-stack portal-section">
      <Suspense fallback={<Spinner />}>{content}</Suspense>
    </div>
  );
}

export type { EventWorkspaceProps };
