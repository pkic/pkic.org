import { useRef, useState } from "preact/hooks";
import { eventOccurrenceInvitationsResponseSchema } from "../../../../../shared/schemas/event-series";
import { successResponseSchema } from "../../../../../shared/schemas/api-common";
import { postJson } from "../../../../shared/api-client";
import { confirmAction } from "../../../../components/ConfirmDialog";
import { RowActions } from "../../../../ui/RowActions";
import { toast } from "../../ui";
import { friendlyErrorMessage } from "../../../../shared/error-copy";
import { MeetingInvitationDialog } from "./MeetingInvitationDialog";
import type { ApiTableActions } from "../../../../components/ApiDataTable";
/**
 * Who was invited to a meeting occurrence, and what their calendars answered.
 *
 * An invitation is a calendar entry as well as a link (#126): the accept or
 * decline the recipient's calendar sends back lands here, against the
 * person, so a manager can see who is coming without asking around. The
 * list is read from the invitations actually sent — by a round or by the
 * automatic pass — rather than from the roster, because the question is who
 * was told, not who is in the group today.
 */
import { type EventOccurrence } from "../../../../../shared/schemas/event-series";
import {
  eventOccurrenceInvitationResponseFilterSchema,
  eventOccurrenceInvitationsListResponseSchema,
  type EventOccurrenceInvitation,
} from "../../../../../shared/schemas/meeting-invitations";
import { ApiDataTable } from "../../../../components/ApiDataTable";
import { Badge } from "../../../../ui/Badge";
import { PersonCell } from "../../../../ui/PersonCell";
import { fmt } from "../../ui";

const RESPONSE_LABELS: Record<NonNullable<EventOccurrenceInvitation["response"]>, string> = {
  accepted: "Accepted",
  declined: "Declined",
  tentative: "Tentative",
  bounced: "Bounced",
};

const RESPONSE_TONES: Record<
  Exclude<NonNullable<EventOccurrenceInvitation["response"]>, "accepted">,
  "danger" | "warn"
> = {
  declined: "danger",
  tentative: "warn",
  bounced: "danger",
};

export function MeetingInvitations({
  endpoint,
  occurrence,
  canManage = false,
  onChanged,
}: {
  endpoint: string;
  occurrence: EventOccurrence;
  canManage?: boolean;
  onChanged?: () => Promise<void>;
}) {
  const actions = useRef<ApiTableActions | null>(null);
  const [inviting, setInviting] = useState(false);
  const [busy, setBusy] = useState(false);
  const available = canManage && occurrence.status === "scheduled" && occurrence.endsAt > new Date().toISOString();
  async function act(invitation: EventOccurrenceInvitation, withdraw: boolean) {
    if (busy || !invitation.userId) return;
    if (
      withdraw &&
      !(await confirmAction({
        title: `Withdraw the invitation for ${invitation.name}?`,
        body: `This removes access granted by this ${invitation.seriesWide ? "series" : "date"} invitation. Any separate invitation still applies.`,
        confirmLabel: "Withdraw invitation",
        tone: "danger",
      }))
    )
      return;
    setBusy(true);
    try {
      if (withdraw && invitation.id)
        await postJson(
          `${endpoint}/invitations/${encodeURIComponent(invitation.id)}/withdrawal`,
          { expectedVersion: invitation.version },
          successResponseSchema,
        );
      else
        await postJson(
          `${endpoint}/invitations`,
          {
            userIds: [invitation.userId],
            seriesWide: invitation.seriesWide,
            expectedVersions: invitation.version > 0 ? { [invitation.userId]: invitation.version } : undefined,
            action: withdraw ? "withdraw" : "invite",
          },
          eventOccurrenceInvitationsResponseSchema,
        );
      toast(withdraw ? "Invitation withdrawn" : "Invitation queued", "success");
      await actions.current?.reload();
      await onChanged?.();
    } catch (cause) {
      toast(friendlyErrorMessage(cause), "error");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {inviting && (
        <MeetingInvitationDialog
          endpoint={endpoint}
          onCancel={() => setInviting(false)}
          onSent={async () => {
            setInviting(false);
            toast("Invitations queued", "success");
            await actions.current?.reload();
            await onChanged?.();
          }}
        />
      )}
      <ApiDataTable
        actionsRef={actions}
        createAction={available ? { label: "Invite", onSelect: () => setInviting(true) } : undefined}
        urlState="meeting-invitations"
        caption="Meeting invitations"
        // Keyed on the round so a round sent from the header re-reads the list.
        key={occurrence.invitationsRound}
        endpoint={`${endpoint}/invitations`}
        responseSchema={eventOccurrenceInvitationsListResponseSchema}
        resolve={(response) => response.invitations}
        resolvePage={(response) => response.page}
        paginate
        searchPlaceholder="Search invitations…"
        initialSort="name"
        columns={[
          {
            header: "Participant",
            cell: (invitation) => <PersonCell name={invitation.name} size="sm" />,
            width: "primary",
            sort: { asc: "name", desc: "-name" },
          },
          { header: "Scope", cell: (invitation) => (invitation.seriesWide ? "Series" : "This date"), width: "fit" },
          {
            header: "Status",
            cell: (invitation) => (invitation.revokedAt ? <Badge tone="danger">Withdrawn</Badge> : "Invited"),
            width: "fit",
          },
          {
            header: "Invited",
            cell: (invitation) => fmt(invitation.sentAt),
            width: "fit",
            sort: { asc: "sent_at", desc: "-sent_at" },
          },
          {
            // What the calendar answered, in words: the tone alone says nothing
            // to a reader who cannot see it, and "No answer" is a state worth
            // reading rather than an absence.
            header: "Response",
            cell: (invitation) =>
              invitation.response === "accepted" ? (
                "Accepted"
              ) : invitation.response ? (
                <Badge tone={RESPONSE_TONES[invitation.response]}>{RESPONSE_LABELS[invitation.response]}</Badge>
              ) : (
                <Badge tone="neutral">No answer</Badge>
              ),
            width: "fit",
            sort: { asc: "response", desc: "-response" },
            filter: {
              param: "response",
              // The choices are the query contract's, labeled here.
              options: [
                { value: "", label: "All responses" },
                ...eventOccurrenceInvitationResponseFilterSchema.options.map((value) => ({
                  value,
                  label: value === "none" ? "No answer" : RESPONSE_LABELS[value],
                })),
              ],
            },
          },
          {
            header: "Answered",
            cell: (invitation) => (invitation.respondedAt ? fmt(invitation.respondedAt) : "—"),
            className: "pk-small",
            width: "fit",
            hideable: true,
          },
          {
            header: "",
            cell: (invitation) =>
              available && invitation.userId ? (
                <RowActions
                  subject={invitation.name}
                  actions={[
                    {
                      id: "resend",
                      label: invitation.revokedAt ? "Invite again" : "Resend",
                      disabled: busy,
                      onSelect: () => void act(invitation, false),
                    },
                    ...(!invitation.revokedAt
                      ? [
                          {
                            id: "withdraw",
                            label: "Withdraw…",
                            disabled: busy,
                            onSelect: () => void act(invitation, true),
                          },
                        ]
                      : []),
                  ]}
                />
              ) : null,
            width: "fit",
          },
        ]}
        empty={
          available
            ? "No invitations yet. Choose Invite to send a personal link and calendar invitation."
            : "No invitations yet."
        }
        rowKey={(invitation) => `${invitation.id ?? "automatic"}:${invitation.email}`}
      />
    </>
  );
}
