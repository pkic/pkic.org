import { useHashQueryParam } from "../../../../hooks/useHashQueryParam";
import { eventClock } from "../../../../../shared/event-clock";
import { groupEventWhenAndWhere } from "./group-event-place";

/** URL-addressed event record and nested sections inside its owning group. */
import { useCallback, useEffect, useState } from "preact/hooks";
import { usePortalHashLocation } from "../../hash-location";
import { hasEventAgendaPermission } from "../events/event-agenda-access";
import { canManageScreens } from "../../../../../shared/event-screen-permissions";
import { isAuthed, portalSession } from "../../state";
import type { PortalSession } from "../../types";
import type { BadgePrintAction } from "../../../../../shared/schemas/event-badge-printing";
import type { BadgePrintScope } from "../../../../components/event-badges/badge-print-population";
import type { GroupEvent } from "../../../../../shared/schemas/group-events";
import { EVENT_PROFILE_LABELS } from "../../../../../shared/schemas/event-series";
import { Badge } from "../../../../components/Badge";
import { ErrorAlert } from "../../../../components/ErrorAlert";
import { Tabs } from "../../../../components/Tabs";
import { BreadcrumbBranch } from "../../../../ui/BreadcrumbScope";
import { ProfileHeader } from "../../../../ui/ProfileHeader";
import { ButtonLink } from "../../../../ui/Button";
import { eventDestination } from "../events/event-destination";
import { lazy, Suspense } from "preact/compat";
import { Spinner } from "../../../../components/Spinner";
const PromotionMaterialsDialog = lazy(() =>
  import("../events/detail/agenda/PromotionMaterialsDialog").then((module) => ({
    default: module.PromotionMaterialsDialog,
  })),
);
const RegistrationBadgePrinting = lazy(() =>
  import("../../../../components/event-badges/RegistrationBadgePrinting").then((module) => ({
    default: module.RegistrationBadgePrinting,
  })),
);
const ProposalDetailPage = lazy(() =>
  import("../events/detail/ProposalDetailPage").then((module) => ({ default: module.ProposalDetailPage })),
);
const GroupEventTickets = lazy(() =>
  import("./GroupEventTickets").then((module) => ({ default: module.GroupEventTickets })),
);
const GroupEventCommunications = lazy(() =>
  import("./GroupEventCommunications").then((module) => ({ default: module.GroupEventCommunications })),
);
const GroupEventSurvey = lazy(() =>
  import("./GroupEventSurvey").then((module) => ({ default: module.GroupEventSurvey })),
);
const GroupEventInvitations = lazy(() =>
  import("./GroupEventInvitations").then((module) => ({ default: module.GroupEventInvitations })),
);
const GroupEventProposals = lazy(() =>
  import("./GroupEventProposals").then((module) => ({ default: module.GroupEventProposals })),
);
const EventProposalSpeakersTable = lazy(() =>
  import("../../../../components/proposals/EventProposalSpeakersTable").then((module) => ({
    default: module.EventProposalSpeakersTable,
  })),
);
const GroupEventOverview = lazy(() =>
  import("./GroupEventOverview").then((module) => ({ default: module.GroupEventOverview })),
);
const GroupEventRegistrationRecord = lazy(() =>
  import("./GroupEventRegistrationRecord").then((module) => ({ default: module.GroupEventRegistrationRecord })),
);
const GroupEventRegistrations = lazy(() =>
  import("./GroupEventRegistrations").then((module) => ({ default: module.GroupEventRegistrations })),
);
const GroupEventSettingsTab = lazy(() =>
  import("./GroupEventSettingsTab").then((module) => ({ default: module.GroupEventSettingsTab })),
);
const GroupEventRecordSections = lazy(() =>
  import("./GroupEventRecordSections").then((module) => ({ default: module.GroupEventRecordSections })),
);
const EventStaffScanner = lazy(() =>
  import("./EventStaffScanner").then((module) => ({ default: module.EventStaffScanner })),
);
const BadgeCredentials = lazy(() =>
  import("../events/detail/badges/BadgeCredentials").then((module) => ({ default: module.BadgeCredentials })),
);
const AgendaEditor = lazy(() =>
  import("../events/detail/agenda/AgendaEditor").then((module) => ({ default: module.AgendaEditor })),
);
const EventLiveControlRoom = lazy(() =>
  import("../events/detail/live/EventLiveControlRoom").then((module) => ({ default: module.EventLiveControlRoom })),
);
const EventScreens = lazy(() =>
  import("../events/detail/screens/EventScreens").then((module) => ({ default: module.EventScreens })),
);
const EventStats = lazy(() => import("../events/detail/EventStats").then((module) => ({ default: module.EventStats })));

import { groupEventProposalPath, CALL_SEGMENT, NEW_CAMPAIGN_SEGMENT, SURVEY_SEGMENT } from "./group-event-paths";
import { splitHash, writeUrlQuery } from "../../../../ui/url-query";

// `pk-datalist-aligned` and `pk-mono` ship in Content.css, a lazy chunk
// rather than the entry stylesheet.
import "../../../../ui/Content.css";

const EVENT_RESPONSES_SEGMENT = "responses";

import {
  EVENT_WORKSPACE_TABS,
  GROUP_EVENT_OVERVIEW_TAB,
  visibleEventWorkspaceTabs,
} from "./group-event-workspace-tabs";

/** The invitation audiences, each a routed sub-view of the Invitations tab. */
const INVITATION_AUDIENCES = [
  { key: "attendees", label: "Attendees", inviteType: "attendee" as const },
  { key: "speakers", label: "Speakers", inviteType: "speaker" as const },
] as const;

export function GroupEventWorkspace({
  event,
  groupId,
  tab,
  detailId,
  detailTab,
  detailSegment,
  onUpdated,
}: {
  event: GroupEvent;
  groupId: string;
  /** The URL-addressed tab segment, if any. Undefined selects the default tab. */
  tab?: string;
  /** A URL-addressed resource inside the tab: a registration or proposal id, an invitation audience, or a promoters sub-tab. */
  detailId?: string;
  /** The facet of that resource: a proposal's own tab, or the composer page under an invitation audience. */
  detailTab?: string;
  /** A page under that facet: the co-speaker invitation under a proposal's Speakers. */
  detailSegment?: string;
  onUpdated?: () => void | Promise<void>;
}) {
  if (tab === "team" || tab === "promoters" || tab === "badges" || tab === "attendance") {
    const legacy = tab;
    detailSegment = detailTab;
    detailTab = detailId;
    detailId = legacy;
    tab =
      legacy === "team" ? "settings" : legacy === "promoters" || legacy === "attendance" ? "stats" : "registrations";
  }
  const [, navigate] = usePortalHashLocation();
  const [promotionUserId, setPromotionUserId] = useHashQueryParam("promotionUserId", "");
  const [promotionContext, setPromotionContext] = useState<{ userId: string; name?: string } | null>(null);
  function openPromotion(userId: string, name?: string) {
    setPromotionContext({ userId, name });
    setPromotionUserId(userId);
  }
  useEffect(() => {
    const base = `/groups/${encodeURIComponent(groupId)}/events/${encodeURIComponent(event.id)}`;
    if (tab === "proposals" && detailId === CALL_SEGMENT) navigate(`${base}/settings/cfp`);
    if (tab === "settings" && detailId === "team" && detailTab === "staffing") navigate(`${base}/settings/team`);
  }, [tab, detailId, detailTab, groupId, event.id, navigate]);
  const [badgePrint, setBadgePrint] = useState<{
    scope: BadgePrintScope;
    action?: BadgePrintAction;
    session: PortalSession | null;
    eventId: string;
    groupId: string;
  } | null>(null);
  useEffect(() => {
    setBadgePrint((pending) =>
      pending &&
      (tab !== "registrations" || detailId !== undefined || pending.eventId !== event.id || pending.groupId !== groupId)
        ? null
        : pending,
    );
  }, [tab, detailId, event.id, groupId]);
  const printSession = badgePrint?.session;
  const printContextCurrent = useCallback(
    () =>
      Boolean(
        printSession &&
        isAuthed.value &&
        portalSession.value === printSession &&
        Math.min(Date.parse(printSession.expiresAt), Date.parse(printSession.idleExpiresAt)) > Date.now(),
      ),
    [printSession],
  );
  const canManage = event.capabilities.includes("manage");
  const canRegister = event.registrationPolicy !== "no_registration" && event.capabilities.includes("register");
  const canFinalizeProposals = event.proposalAccess?.canFinalize === true;
  const visibleTabs = visibleEventWorkspaceTabs(event);
  const isKnownTab = tab !== undefined && EVENT_WORKSPACE_TABS.some((item) => item.key === tab);
  const isVisibleTab = tab !== undefined && visibleTabs.some((item) => item.key === tab);
  // An unrecognized tab key falls back to the default tab; a recognized tab
  // the identity's capabilities do not currently grant renders as unavailable
  // instead of silently switching away from what was requested.
  const activeTab = isKnownTab && tab !== undefined ? tab : (visibleTabs[0]?.key ?? GROUP_EVENT_OVERVIEW_TAB);
  const showUnavailable = isKnownTab && !isVisibleTab;
  const activeTabLabel = EVENT_WORKSPACE_TABS.find((item) => item.key === activeTab)?.label ?? activeTab;

  function tabPath(nextTab: string): string {
    const base = `/groups/${encodeURIComponent(groupId)}/events/${encodeURIComponent(event.id)}`;
    return nextTab === GROUP_EVENT_OVERVIEW_TAB ? base : `${base}/${nextTab}`;
  }

  function goToTab(nextTab: string): void {
    navigate(tabPath(nextTab));
  }

  // The audiences this identity may invite. Attendees need event management;
  // speakers need the proposal program's finalize authority.
  const invitationAudiences = INVITATION_AUDIENCES.filter((audience) =>
    audience.inviteType === "attendee" ? canManage : canFinalizeProposals,
  );
  // `…/invitations` is the first audience; `…/invitations/speakers` the second.
  // Under either, `new` opens the composer page.
  const invitationAudience =
    invitationAudiences.find((audience) => audience.key === detailId) ?? invitationAudiences[0];
  const invitationSegment = detailId === "new" ? "new" : detailTab;
  const invitationPath = (key: string) =>
    key === invitationAudiences[0]?.key ? tabPath("invitations") : `${tabPath("invitations")}/${key}`;

  const responsesActive = detailId === EVENT_RESPONSES_SEGMENT;
  const speakersActive = activeTab === "proposals" && detailId === "speakers";
  const callActive = activeTab === "proposals" && detailId === CALL_SEGMENT;
  const recordOpen =
    detailId !== undefined &&
    !responsesActive &&
    !speakersActive &&
    !callActive &&
    ((activeTab === "registrations" && detailId !== "badges" && detailId !== "tickets") || activeTab === "proposals");

  return (
    <BreadcrumbBranch
      items={[
        { label: event.name, href: usePortalHashLocation.hrefs(tabPath("overview")) },
        { label: activeTabLabel, href: usePortalHashLocation.hrefs(tabPath(activeTab)) },
      ]}
    >
      <section class="pk pk-stack" aria-label={`${event.name} workspace`}>
        {/* A record inside the event — a registration, a proposal — carries
            its own header, so the event's steps aside and the tab row alone
            says where in the event the reader is. */}
        {!recordOpen && (
          <ProfileHeader
            title={event.name}
            context={
              <Badge
                status={event.profileKey ?? "event"}
                label={EVENT_PROFILE_LABELS[event.profileKey ?? "conference"]}
              />
            }
            lede={
              <>
                {/* Organizers plan on the event's own clock, named, whatever
                    their own zone — and from the start the event is
                    configured with, not its first session. A meeting series
                    without a start of its own falls back to its next meeting. */}
                {groupEventWhenAndWhere(event, event.startsAt ?? event.nextOccurrenceAt)}
              </>
            }
            // The event app's own header offers "Manage event" back here, so organizers move between the two
            // inside the portal. The server says whether this caller can open the app at all.
            actions={
              event.eventAppAccess ? <ButtonLink href={eventDestination(event)}>Event app</ButtonLink> : undefined
            }
          />
        )}

        <Tabs
          items={visibleTabs}
          active={activeTab}
          onChange={goToTab}
          hrefFor={tabPath}
          idPrefix={`group-event-${event.id}`}
        />

        {showUnavailable ? (
          <ErrorAlert error="This event section is not available to your current identity." />
        ) : (
          <section aria-label={`${activeTabLabel} — ${event.name}`} class="pk-stack">
            <Suspense fallback={<Spinner />}>
              {activeTab === GROUP_EVENT_OVERVIEW_TAB && (
                <GroupEventOverview
                  event={event}
                  groupId={groupId}
                  canRegister={canRegister}
                  visibleTabs={new Set(visibleTabs.map((item) => item.key))}
                  tabHref={(key) => usePortalHashLocation.hrefs(tabPath(key))}
                />
              )}

              {activeTab === "registrations" &&
                (recordOpen && detailId ? (
                  <GroupEventRegistrationRecord
                    key={detailId}
                    groupId={groupId}
                    eventId={event.id}
                    eventSlug={event.slug}
                    badgesPath={`${tabPath("registrations")}/badges`}
                    registrationId={detailId}
                    onOpenPromotion={canManage ? openPromotion : undefined}
                    canVip={canManage}
                  />
                ) : (
                  <GroupEventRecordSections
                    label="Registration"
                    basePath={tabPath("registrations")}
                    responsesActive={responsesActive}
                    eventSlug={event.slug}
                    purpose="event_registration"
                    badgesActive={detailId === "badges"}
                    ticketsActive={detailId === "tickets"}
                    tickets={
                      canManage ? (
                        <GroupEventTickets
                          eventSlug={event.slug}
                          registrationsPath={tabPath("registrations")}
                          canManage={canManage}
                        />
                      ) : undefined
                    }
                    badges={
                      canManage ? (
                        <Suspense fallback={<Spinner />}>
                          <BadgeCredentials
                            slug={event.slug}
                            basePath={`${tabPath("registrations")}/badges`}
                            credentialId={detailTab}
                            segment={detailSegment}
                            eventId={event.id}
                            groupId={groupId}
                          />
                        </Suspense>
                      ) : detailId === "badges" ? (
                        <ErrorAlert error="Badge management is not available to your current identity." />
                      ) : undefined
                    }
                  >
                    <GroupEventRegistrations
                      groupId={groupId}
                      eventId={event.id}
                      eventSlug={event.slug}
                      badgesPath={`${tabPath("registrations")}/badges`}
                      canManage={canManage}
                      onOpenPromotion={canManage ? openPromotion : undefined}
                      onPrint={(scope, action) => {
                        setBadgePrint({ scope, action, session: portalSession.value, eventId: event.id, groupId });
                      }}
                    />
                  </GroupEventRecordSections>
                ))}

              {activeTab === "proposals" &&
                (recordOpen && detailId ? (
                  <ProposalDetailPage
                    key={detailId}
                    slug={event.slug}
                    proposalId={detailId}
                    tab={detailTab}
                    segment={detailSegment}
                    tabHref={(key) =>
                      `${tabPath("proposals")}/${encodeURIComponent(detailId)}${key === "submission" ? "" : `/${key}`}`
                    }
                    parentNavigation
                  />
                ) : (
                  <GroupEventRecordSections
                    label="Proposal"
                    basePath={tabPath("proposals")}
                    responsesActive={responsesActive}
                    speakersActive={speakersActive}
                    speakers={
                      <EventProposalSpeakersTable
                        slug={event.slug}
                        onOpenPromotion={canManage ? openPromotion : undefined}
                        rowHref={(speaker) =>
                          usePortalHashLocation.hrefs(groupEventProposalPath(groupId, event.id, speaker.proposalId))
                        }
                      />
                    }
                    eventSlug={event.slug}
                    purpose="proposal_submission"
                  >
                    <GroupEventProposals groupId={groupId} eventId={event.id} eventSlug={event.slug} />
                  </GroupEventRecordSections>
                ))}

              {activeTab === "invitations" && invitationAudience && (
                <>
                  {invitationAudiences.length > 1 && invitationSegment !== "new" && (
                    <Tabs
                      label="Invitation audiences"
                      items={invitationAudiences.map(({ key, label }) => ({ key, label }))}
                      active={invitationAudience.key}
                      hrefFor={invitationPath}
                    />
                  )}
                  <GroupEventInvitations
                    key={invitationAudience.key}
                    groupId={groupId}
                    event={event}
                    inviteType={invitationAudience.inviteType}
                    segment={invitationSegment}
                    listPath={invitationPath(invitationAudience.key)}
                  />
                </>
              )}

              {activeTab === "communications" && detailId === SURVEY_SEGMENT && (
                <GroupEventSurvey
                  event={event}
                  surveyPath={`${tabPath("communications")}/${SURVEY_SEGMENT}`}
                  invitePath={`${tabPath("communications")}/${NEW_CAMPAIGN_SEGMENT}`}
                  creating={detailTab === "new"}
                />
              )}
              {activeTab === "communications" && detailId !== SURVEY_SEGMENT && (
                <GroupEventCommunications
                  groupId={groupId}
                  eventId={event.id}
                  eventSlug={event.slug}
                  composing={detailId === NEW_CAMPAIGN_SEGMENT}
                  listPath={tabPath("communications")}
                />
              )}

              {activeTab === "agenda" && (
                <Suspense fallback={<Spinner />}>
                  <AgendaEditor
                    slug={event.slug}
                    canEdit={hasEventAgendaPermission(event.id, "agenda:write")}
                    canReviewAppearances={hasEventAgendaPermission(event.id, "agenda:appearance_approve")}
                    onOpenPromotion={canManage ? openPromotion : undefined}
                    teamEligibilityPath={`${tabPath("settings")}/team`}
                  />
                </Suspense>
              )}
              {activeTab === "scanner" && (
                <EventStaffScanner
                  eventId={event.id}
                  slug={event.slug}
                  basePath={tabPath("scanner")}
                  section={detailId}
                  canPrintLabels={canManage || hasEventAgendaPermission(event.id, "agenda:badge_print")}
                />
              )}
              {activeTab === "live" && (
                <Suspense fallback={<Spinner />}>
                  <EventLiveControlRoom
                    slug={event.slug}
                    occurrenceId={detailId}
                    sessionPath={(occurrenceId) => `${tabPath("live")}/${encodeURIComponent(occurrenceId)}`}
                    eventPath={tabPath(GROUP_EVENT_OVERVIEW_TAB)}
                    canProduce={hasEventAgendaPermission(event.id, "agenda:live_studio")}
                    canSetUp={hasEventAgendaPermission(event.id, "agenda:live_setup")}
                  />
                </Suspense>
              )}
              {activeTab === "screens" && (
                <Suspense fallback={<Spinner />}>
                  <EventScreens
                    slug={event.slug}
                    canManage={canManageScreens((permission) => hasEventAgendaPermission(event.id, permission))}
                  />
                </Suspense>
              )}
              {activeTab === "stats" && (
                <Suspense fallback={<Spinner label="Loading analytics…" />}>
                  <EventStats
                    slug={event.slug}
                    section={detailId}
                    subTab={detailTab}
                    basePath={tabPath("stats")}
                    legacyAttendanceBasePath={tabPath("attendance")}
                    canViewAnalytics={event.capabilities.includes("manage_attendance")}
                    attendance={{
                      timeZone: eventClock(event),
                      canRead: hasEventAgendaPermission(event.id, "agenda:attendance_read"),
                      canImport: hasEventAgendaPermission(event.id, "agenda:attendance_import"),
                      canCorrect: hasEventAgendaPermission(event.id, "agenda:attendance_correct"),
                    }}
                  />
                </Suspense>
              )}

              {activeTab === "settings" && (
                <GroupEventSettingsTab
                  event={event}
                  groupId={groupId}
                  settingsPath={tabPath("settings")}
                  detailId={detailId}
                  detailTab={detailTab}
                  detailSegment={detailSegment}
                  onUpdated={onUpdated}
                />
              )}
            </Suspense>
          </section>
        )}
        {canManage && promotionUserId && (
          <Suspense fallback={<Spinner />}>
            <PromotionMaterialsDialog
              key={promotionUserId}
              slug={event.slug}
              userId={promotionUserId}
              name={promotionContext?.userId === promotionUserId ? promotionContext.name : undefined}
              onClose={() => setPromotionUserId("")}
              onEmail={(keys) =>
                writeUrlQuery({
                  source: "hash",
                  ownerPath: splitHash().path,
                  destinationPath: `${tabPath("communications")}/${NEW_CAMPAIGN_SEGMENT}`,
                  params: new URLSearchParams({
                    campaignPreset: "promotion-materials",
                    materialsUserId: promotionUserId,
                    materialsFiles: keys.join(","),
                  }),
                  mode: "push",
                })
              }
            />
          </Suspense>
        )}
        {tab === "registrations" &&
          detailId === undefined &&
          badgePrint?.eventId === event.id &&
          badgePrint.groupId === groupId && (
            <Suspense fallback={<Spinner label="Preparing attendee output…" />}>
              <RegistrationBadgePrinting
                slug={event.slug}
                eventId={event.id}
                scope={badgePrint.scope}
                action={badgePrint.action ?? "labels"}
                isCurrent={printContextCurrent}
                onBack={() => setBadgePrint(null)}
              />
            </Suspense>
          )}
      </section>
    </BreadcrumbBranch>
  );
}
