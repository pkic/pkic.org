/**
 * One registration's own page inside its group event.
 *
 * A record with facets — the days, the waitlist, the admissions — is a
 * routed page: the trail says where it sits, the header says who it is and
 * whether they are registered, and the attendance manager takes the width
 * with the registration's facts beside it. It fetches itself by id through
 * the group's own attendance route, so a copied URL opens the same record
 * the list row did.
 */
import {
  eventRegistrationAccessResponseSchema,
  eventRegistrationNotificationResponseSchema,
} from "../../../../../shared/schemas/route-contracts-event-registration-management";
import { eventRegistrationResourcePath } from "../events/detail/registration-paths";
import { useState } from "preact/hooks";
import {
  eventRegistrationAttendanceDetailResponseSchema,
  eventRegistrationManagerUpdateResponseSchema,
} from "../../../../../shared/schemas/event-registration-detail";
import { confirmAction } from "../../../../components/ConfirmDialog";
import { patchJson, postJson } from "../../../../shared/api-client";
import type { MenuItem } from "../../../../ui/Menu";
import { toast } from "../../ui";
import type { RegistrationDayState } from "../../../../../shared/schemas/event-registrations";
import { Badge } from "../../../../components/Badge";
import { ErrorAlert } from "../../../../components/ErrorAlert";
import { Spinner } from "../../../../components/Spinner";
import { DayAttendanceManager } from "../../../../components/event-registrations/DayAttendanceManager";
import { describeRegistrationDays } from "../../../../components/event-registrations/RegistrationDayStates";
import { useData } from "../../../../hooks/useData";
import { getJson } from "../../../../shared/api-client";
import { Avatar } from "../../../../ui/Avatar";
import { BreadcrumbBranch } from "../../../../ui/BreadcrumbScope";
import { DescriptionList } from "../../../../ui/DescriptionList";
import { Menu } from "../../../../ui/Menu";
import { Panel, PanelBody, PanelHeader } from "../../../../ui/Panel";
import { ProfileHeader } from "../../../../ui/ProfileHeader";
import { usePortalHashLocation } from "../../hash-location";
import { fmt } from "../../ui";
import { RegistrationAuditLogSection } from "../events/detail/registration-detail/RegistrationPanels";
import { RegistrationTicketPanel } from "../events/detail/registration-detail/RegistrationTicketPanel";
import { AttendeeParticipationSections } from "../events/detail/registration-detail/AttendeeParticipationSections";
import { ButtonLink } from "../../../../ui/Button";
import { portalSession } from "../../state";
import { portalHasGlobalPermission } from "../../shell/portal-navigation";
import { friendlyErrorMessage } from "../../../../shared/error-copy";

/** The source vocabulary in product words. */
const SOURCE_LABELS: Record<string, string> = {
  direct: "Registered directly",
  invite: "Accepted an invitation",
  referral: "Came through a referral link",
  social: "Came through a social post",
  partner: "Came through a partner",
  campaign: "Came through a campaign",
  unknown: "Source unknown",
};

function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source.replaceAll("_", " ");
}

export function GroupEventRegistrationRecord({
  groupId,
  eventId,
  registrationId,
  canVip,
  eventSlug,
  badgesPath,
  onChanged,
  onOpenPromotion,
}: {
  groupId: string;
  eventId: string;
  registrationId: string;
  /** Server-derived effective event manage capability; never inferred here. */
  canVip: boolean;
  eventSlug?: string;
  badgesPath?: string;
  onChanged?: () => void | Promise<void>;
  onOpenPromotion?: (userId: string, name?: string) => void;
}) {
  const [, navigate] = usePortalHashLocation();
  const eventEndpoint = `/api/v1/groups/${encodeURIComponent(groupId)}/events/${encodeURIComponent(eventId)}`;
  const registrationEndpoint = `${eventEndpoint}/registrations/${encodeURIComponent(registrationId)}`;
  const detail = useData(
    () => getJson(registrationEndpoint, eventRegistrationAttendanceDetailResponseSchema),
    [registrationEndpoint, portalSession.value?.sessionId],
  );
  // While another registration loads, useData still holds the previous one;
  // showing it would put one attendee's name over another's days.
  const loaded =
    detail.data?.registration.id === registrationId && detail.data.registration.event_id === eventId
      ? detail.data
      : null;
  // The record's header menu holds what concerns the registration as a
  // whole. Anything about a day — its method, its seat, leaving it — is done
  // on the day's row, or on several rows at once through the list's
  // selection, so there is one way to change a day (#113).
  const [busy, setBusy] = useState(false);

  if (detail.loading && !loaded) return <Spinner label="Loading this registration…" />;
  if (detail.error && !loaded) return <ErrorAlert error={detail.error} />;
  if (!loaded) return null;

  const registration = loaded.registration;
  const name = registration.display_name ?? registration.user_email ?? "Attendee";
  const waitlistByDay = new Map(loaded.dayWaitlist.map((entry) => [entry.dayDate, entry.status] as const));
  // The same per-day vocabulary the list speaks, derived here from the
  // record's two lists so the header and the row never disagree.
  const days: RegistrationDayState[] = loaded.dayAttendance.map((day) => {
    const waitlist = waitlistByDay.get(day.dayDate);
    return {
      dayDate: day.dayDate,
      label: day.label,
      attendanceType: day.attendanceType,
      waitlistStatus: waitlist === "waiting" || waitlist === "offered" ? waitlist : null,
    };
  });

  const cancelled = registration.status === "cancelled";

  async function reloadAfter(message: string): Promise<void> {
    toast(message, "success");
    await detail.reload();
    await onChanged?.();
  }

  async function cancelRegistration(): Promise<void> {
    const confirmed = await confirmAction({
      title: `Cancel the registration for ${name}?`,
      body: "Every held day is released and the attendee is told.",
      consequences: ["Waitlist places are given up.", "The attendee would have to register again to return."],
      confirmLabel: "Cancel registration",
      tone: "danger",
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      await patchJson(registrationEndpoint, { action: "cancel" }, eventRegistrationManagerUpdateResponseSchema);
      await reloadAfter("Registration cancelled; the attendee was notified.");
    } catch (error) {
      toast(friendlyErrorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  }

  async function resendEmail(): Promise<void> {
    setBusy(true);
    try {
      await postJson(
        `${registrationEndpoint}/notifications`,
        { type: "confirmation" },
        eventRegistrationNotificationResponseSchema,
      );
      toast("Registration email queued", "success");
    } catch (error) {
      toast(friendlyErrorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  }

  /** Opens the registrant-facing manage page through a short-lived signed link. */
  async function openManagePage(slug: string): Promise<void> {
    setBusy(true);
    try {
      const { manageUrl } = await postJson(
        eventRegistrationResourcePath(slug, registrationId, "access"),
        {},
        eventRegistrationAccessResponseSchema,
      );
      window.open(manageUrl, "_blank", "noopener");
    } catch (error) {
      toast(friendlyErrorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  }

  const commands: MenuItem[] = canVip
    ? [
        ...(onOpenPromotion && eventSlug
          ? [
              {
                id: "promotion-materials",
                label: "Open promotion materials",
                onSelect: () => onOpenPromotion(registration.user_id, registration.display_name ?? undefined),
              },
            ]
          : []),
        ...(eventSlug && badgesPath
          ? [
              {
                id: "badges",
                label: "Manage attendee badges",
                onSelect: () => navigate(`${badgesPath}?userId=${encodeURIComponent(registration.user_id)}`),
              },
              {
                id: "create-badge",
                label: "Create / print attendee badge",
                disabled: registration.status !== "registered",
                onSelect: () => navigate(`${badgesPath}/new?userId=${encodeURIComponent(registration.user_id)}`),
              },
            ]
          : []),
        ...(eventSlug
          ? [
              {
                id: "open-manage-page",
                label: "Open attendee manage page",
                disabled: busy,
                onSelect: () => void openManagePage(eventSlug),
              },
            ]
          : []),
        {
          id: "resend-email",
          label:
            registration.status === "pending_email_confirmation"
              ? "Resend confirmation email"
              : "Resend registration email",
          disabled: busy || cancelled,
          onSelect: () => void resendEmail(),
        },
        {
          id: "cancel",
          label: "Cancel registration…",
          danger: true,
          disabled: busy || cancelled,
          onSelect: () => void cancelRegistration(),
        },
      ]
    : [];

  return (
    <BreadcrumbBranch items={[{ label: name }]}>
      <section class="pk pk-stack" aria-label={`Registration for ${name}`}>
        {detail.error && <ErrorAlert error={detail.error} />}
        <ProfileHeader
          media={<Avatar name={name} size="lg" />}
          title={name}
          // Without a name on file the address is the title; it is not said twice.
          lede={registration.user_email && registration.user_email !== name ? registration.user_email : undefined}
          context={<Badge status={registration.status} />}
          facts={[
            describeRegistrationDays(days),
            `Registered ${fmt(registration.created_at)}`,
            sourceLabel(registration.source_type),
          ]}
          actions={
            <div class="pk-cluster">
              {portalHasGlobalPermission(portalSession.value, "users:read") && (
                <ButtonLink href={usePortalHashLocation.hrefs(`/users/${encodeURIComponent(registration.user_id)}`)}>
                  Account
                </ButtonLink>
              )}
              {commands.length > 0 && <Menu label="Registration actions" align="end" items={commands} />}
            </div>
          }
        />
        <AttendeeParticipationSections
          slug={eventSlug}
          eventId={eventId}
          registrationId={registrationId}
          userId={registration.user_id}
          canManage={canVip}
          badgesPath={badgesPath}
          history={eventSlug && <RegistrationAuditLogSection slug={eventSlug} regId={registrationId} />}
          registration={
            <div class="pk-record">
              {/* The list sits flush under the panel's header, the way every
              list panel draws its rows: no body padding around a table. */}
              <Panel aria-label="Attendance by day">
                <PanelHeader title="Attendance by day" />
                <DayAttendanceManager
                  dayAttendance={loaded.dayAttendance}
                  dayWaitlist={loaded.dayWaitlist}
                  eventDays={loaded.eventDays}
                  registrationEndpoint={registrationEndpoint}
                  canVip={canVip}
                  onReload={async () => {
                    await detail.reload();
                    await onChanged?.();
                  }}
                />
              </Panel>
              <div class="pk-stack pk-datalist-aligned">
                <Panel aria-label="Registration facts">
                  <PanelHeader title="Registration" />
                  <PanelBody>
                    <DescriptionList
                      density="compact"
                      items={[
                        { term: "Status", value: <Badge status={registration.status} /> },
                        { term: "Source", value: sourceLabel(registration.source_type) },
                        { term: "Registered", value: fmt(registration.created_at) },
                        { term: "Last updated", value: fmt(registration.updated_at) },
                      ]}
                    />
                  </PanelBody>
                </Panel>
                {eventSlug && (
                  <RegistrationTicketPanel
                    slug={eventSlug}
                    registrationId={registrationId}
                    canManage={canVip}
                    onChanged={onChanged}
                  />
                )}
              </div>
            </div>
          }
        />
      </section>
    </BreadcrumbBranch>
  );
}
