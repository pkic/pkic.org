import { MEETING_INVITATION_DELIVERY_TARGET_LIMIT } from "../../../../assets/shared/meeting-calendar-policy";
/** Canonical prepared reads for invitation requests; decode authority before using protected rows. */
import { prepareUserBackedAdminFromRequest, requireAdminFromRequest } from "../../auth/admin";
import type { z } from "zod";
import type { meetingInvitationsSendSchema } from "../../../../assets/shared/schemas/meeting-invitations";
import { permissionsAuthorizationEvidence } from "../../auth/permissions";
import type { AuthorizationEvidence } from "../../db/authorization-guard";
import { batchFirst, batchRows } from "../../db/pagination";
import { sqlValue } from "../../db/sql-value";
import { AppError } from "../../errors";
import type { AuthAdmin, DatabaseLike, D1StatementResult, Env, StatementLike } from "../../types";
import { prepareAuthenticatedGroupContext } from "../groups/read-model";
import { groupResourceContextAuthorizationEvidence } from "../resource-grants";
import { personNameSql } from "../people/person-name-sql";
import { prepareSeriesOccurrenceRead } from "./occurrences";
import { toEventSeries, prepareEventSeriesRead } from "./record";

export interface InvitationActorRead {
  permissionActor: AuthAdmin;
  statements: StatementLike[];
  memberSelection?: AuthorizationEvidence;
  authorizationEvidence?: AuthorizationEvidence;
  decode(results: D1StatementResult[]): Promise<AuthAdmin>;
}
export function invitationActor(actor: AuthAdmin): InvitationActorRead {
  return { permissionActor: actor, statements: [], decode: async () => actor };
}
export async function prepareInvitationRequestActor(
  db: DatabaseLike,
  request: Request,
  env: Pick<Env, "ADMIN_API_KEY" | "INTERNAL_SIGNING_SECRET">,
): Promise<InvitationActorRead> {
  return (
    (await prepareUserBackedAdminFromRequest(db, request, env)) ??
    invitationActor(await requireAdminFromRequest(db, request, env))
  );
}

export type InvitationSelection = z.infer<typeof meetingInvitationsSendSchema>;
export type InvitationChange = InvitationSelection | { invitationId: string; expectedVersion: number };
export interface InvitationRecipient {
  user_id: string;
  email: string;
  name: string;
  link_secret: string | null;
  id: string | null;
  version: number | null;
  delivery_sequence: number;
  delivery_targets: string;
  occurrence_id: string | null;
}

export function prepareInvitationManagement(
  db: DatabaseLike,
  actor: AuthAdmin,
  groupId: string,
  seriesId: string,
  occurrenceId: string,
  memberSelection?: AuthorizationEvidence,
) {
  const group = prepareAuthenticatedGroupContext(
    db,
    groupId,
    { userId: actor.id, admin: actor },
    permissionsAuthorizationEvidence(actor, [{ permission: "groups:read" }]),
    memberSelection,
  );
  const access = groupResourceContextAuthorizationEvidence(
    { sql: "SELECT id FROM groups WHERE id=? OR slug=?", bindings: [groupId, groupId] },
    "event",
    { sql: "SELECT event_id FROM event_series WHERE id=?", bindings: [seriesId] },
    "manage",
  );
  const series = prepareEventSeriesRead(db, seriesId);
  const occurrence = prepareSeriesOccurrenceRead(db, seriesId, occurrenceId);
  return {
    statements: [
      group.statement,
      db.prepare(`SELECT EXISTS(${access.sql}) AS allowed`).bind(...access.bindings),
      series.statement,
      occurrence.statement,
    ],
    decode(results: D1StatementResult[]) {
      const context = group.decode(results[0]);
      if (!context || (!context.visible && !context.manager))
        throw new AppError(404, "GROUP_NOT_FOUND", "Group not found or not visible");
      if (!context.manager)
        throw new AppError(403, "GROUP_MANAGEMENT_REQUIRED", "Effective group management permission is required");
      if (batchFirst<{ allowed: number }>(results[1])?.allowed !== 1)
        throw new AppError(403, "RESOURCE_CAPABILITY_REQUIRED", "Resource capability is required");
      const row = series.decode(results[2]);
      if (!row) throw new AppError(404, "EVENT_SERIES_NOT_FOUND", "Meeting series not found");
      const managedOccurrence = occurrence.decode(results[3]);
      return {
        context: { groupId: context.group.id, eventId: row.event_id },
        series: toEventSeries(row),
        settingsJson: row.settings_json,
        calendarContext: {
          eventName: row.event_name,
          timezone: row.timezone,
          location: batchFirst<{ location: string | null }>(results[3])!.location,
        },
        occurrence: managedOccurrence,
      };
    },
  };
}

/** Trusted SQL expressions only; bind request values before composing this bounded delivery snapshot. */
export function meetingInvitationDeliveryTargetsSql(
  series: string,
  user: string,
  invitation: string,
  occurrence: string,
) {
  return `(SELECT json_group_array(json_object('email',recipient_email,'sequence',sequence)) FROM (
    SELECT recipient_email,sequence FROM event_series_calendar_deliveries prior
    WHERE ${occurrence} IS NULL AND prior.series_id=${series} AND prior.user_id=${user} AND prior.cancelled=0
    UNION ALL
    SELECT lower(mail.recipient_email) AS recipient_email,0 AS sequence FROM email_outbox mail
    WHERE ${occurrence} IS NOT NULL AND json_extract(mail.payload_json,'$.__deliveryGuard.id')=${invitation}
      AND mail.recipient_user_id=${user}
      AND ((json_type(mail.payload_json,'$.__meetingHistoricalDelivery') IS NULL AND mail.status IN ('queued','sending','sent','delivered','retrying','delivery_unknown','bounced'))
        OR json_extract(mail.payload_json,'$.__meetingHistoricalDelivery')=1)
      AND mail.template_key IN ('meeting-participant-invitation','meeting-occurrence-updated')
    GROUP BY lower(mail.recipient_email)
    ORDER BY recipient_email LIMIT ${MEETING_INVITATION_DELIVERY_TARGET_LIMIT + 1}
  ))`;
}

export function prepareInvitationRecipients(
  db: DatabaseLike,
  seriesId: string,
  occurrenceId: string,
  change: InvitationChange,
) {
  const selected = "userIds" in change;
  const scope = sqlValue(
    selected
      ? change.seriesWide
        ? null
        : occurrenceId
      : {
          sql: "SELECT occurrence_id FROM meeting_invitations WHERE id=? AND series_id=? AND (occurrence_id IS NULL OR occurrence_id=?)",
          bindings: [change.invitationId, seriesId, occurrenceId],
        },
  );
  const users = selected
    ? { sql: "SELECT value FROM json_each(?)", bindings: [JSON.stringify(change.userIds)] }
    : {
        sql: "SELECT user_id FROM meeting_invitations WHERE id=? AND series_id=? AND (occurrence_id IS NULL OR occurrence_id=?)",
        bindings: [change.invitationId, seriesId, occurrenceId],
      };
  const withdraw = !selected || change.action === "withdraw";
  const statement = db
    .prepare(`SELECT u.id AS user_id,u.email,u.link_secret,COALESCE(${personNameSql("u")},u.email) AS name,
 invitation.id,invitation.version,invitation.occurrence_id IS NULL AS series_wide,COALESCE(delivery.sequence,0) AS delivery_sequence,
 ${meetingInvitationDeliveryTargetsSql("?", "u.id", "invitation.id", "invitation.occurrence_id")} AS delivery_targets,invitation.occurrence_id
 FROM users u LEFT JOIN meeting_invitations invitation ON invitation.series_id=? AND invitation.occurrence_id IS ${scope.sql} AND invitation.user_id=u.id
 LEFT JOIN event_series_calendar_deliveries delivery ON delivery.series_id=? AND delivery.recipient_email=lower(u.email)
 WHERE u.id IN (${users.sql}) AND (?=1 OR EXISTS(SELECT 1 FROM event_occurrence_subject_candidates candidate
 WHERE candidate.occurrence_id=? AND candidate.user_id=u.id)) LIMIT 51`)
    .bind(seriesId, seriesId, ...scope.bindings, seriesId, ...users.bindings, withdraw ? 1 : 0, occurrenceId);
  return {
    statement,
    decode(result: D1StatementResult[]) {
      const recipients = batchRows<InvitationRecipient & { series_wide: number }>(result[0]);
      if (!selected && !recipients.length)
        throw new AppError(404, "MEETING_INVITATION_NOT_FOUND", "Invitation not found");
      const selection: InvitationSelection = selected
        ? change
        : {
            userIds: [recipients[0].user_id],
            seriesWide: recipients[0].series_wide === 1,
            action: "withdraw",
            expectedVersions: { [recipients[0].user_id]: change.expectedVersion },
          };
      return { recipients, selection, withdraw };
    },
  };
}
