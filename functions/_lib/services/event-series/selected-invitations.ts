import { prepareJobWake } from "../scheduled-jobs/dispatcher";
import { serializeBulkEmailQueueRow } from "../../email/outbox-queue";
import { D1_JSON_BIND_MAX_BYTES } from "../../db/json-bulk";
import {
  meetingDateCalendarSequence,
  meetingDateCalendarContextFingerprint,
  MEETING_INVITATION_QUEUE_MAX_BYTES,
  MEETING_INVITATION_DELIVERY_TARGET_LIMIT,
} from "../../../../assets/shared/meeting-calendar-policy";
/** Explicit invitations own scope and revocation; the durable outbox owns delivery retries. */
import type { UserCatalogListQuery } from "../../../../assets/shared/schemas/user-catalog";
import { buildOffsetPageStatements, decodeOffsetPageResults } from "../../db/pagination";
import {
  prepareStateGuard,
  isStateGuardFailure,
  prepareAuthorizationGuard,
  isAuthorizationGuardFailure,
} from "../../db/authorization-guard";
import { AppError } from "../../errors";
import { prepareBulkQueueEmailChunkStatements } from "../../email/outbox";
import { emailInstant } from "../../email/plain-text";
import type { AuthAdmin, DatabaseLike, Env, StatementLike } from "../../types";
import { uuid } from "../../utils/ids";
import { nowIso } from "../../utils/time";
import { prepareScopedAuditLog } from "../audit";
import { buildUserCatalogPageQuery, serializeUserCatalogPage, type UserCatalogRow } from "../user-catalog";
import { commitEventResourceManagementBatch } from "./management";
import {
  invitationActor,
  prepareInvitationRequestActor,
  prepareInvitationManagement,
  prepareInvitationRecipients,
  meetingInvitationDeliveryTargetsSql,
  type InvitationActorRead,
  type InvitationChange,
  type InvitationSelection,
  type InvitationRecipient,
} from "./invitation-snapshot";
import {
  memberMeetingLinkUrl,
  memberMeetingLinkUrlsFromSecrets,
  prepareMemberMeetingSecrets,
} from "./personal-entry-links";
import { buildOccurrenceCalendarPayload } from "./invite-calendar";
import { buildSeriesCalendarPayload, prepareSeriesCalendarDefinition } from "./series-calendar";
import { prepareInvitationCalendar } from "./invitation-calendar";
import {
  occurrenceOrganizerAddress,
  PARTICIPANT_INVITATION_TEMPLATE_KEY,
  OCCURRENCE_CANCELLED_TEMPLATE_KEY,
  type OccurrenceNotificationOptions,
} from "./occurrence-notifications";

export async function listMeetingInvitationCandidates(
  db: DatabaseLike,
  actor: AuthAdmin,
  groupId: string,
  seriesId: string,
  occurrenceId: string,
  query: UserCatalogListQuery,
) {
  return readCandidates(db, invitationActor(actor), groupId, seriesId, occurrenceId, query);
}

export async function listMeetingInvitationCandidatesFromRequest(
  db: DatabaseLike,
  request: Request,
  env: Pick<Env, "ADMIN_API_KEY" | "INTERNAL_SIGNING_SECRET">,
  groupId: string,
  seriesId: string,
  occurrenceId: string,
  query: UserCatalogListQuery,
) {
  return readCandidates(
    db,
    await prepareInvitationRequestActor(db, request, env),
    groupId,
    seriesId,
    occurrenceId,
    query,
  );
}
async function readCandidates(
  db: DatabaseLike,
  auth: InvitationActorRead,
  groupId: string,
  seriesId: string,
  occurrenceId: string,
  query: UserCatalogListQuery,
) {
  const management = prepareInvitationManagement(
    db,
    auth.permissionActor,
    groupId,
    seriesId,
    occurrenceId,
    auth.memberSelection,
  );
  const page = buildUserCatalogPageQuery(query, undefined, {
    sql: "SELECT 1 FROM event_occurrence_subject_candidates candidate WHERE candidate.occurrence_id=? AND candidate.user_id=u.id",
    bindings: [occurrenceId],
  });
  const results = await db.batch([
    ...auth.statements,
    ...management.statements,
    ...buildOffsetPageStatements(db, page),
  ]);
  await auth.decode(results.slice(0, auth.statements.length));
  management.decode(results.slice(auth.statements.length));
  const read = decodeOffsetPageResults<UserCatalogRow>(results.at(-2)!, results.at(-1)!);
  return serializeUserCatalogPage(query, read.rows, read.total);
}

export async function sendSelectedMeetingInvitations(
  db: DatabaseLike,
  actor: AuthAdmin,
  groupId: string,
  seriesId: string,
  occurrenceId: string,
  baseUrl: string,
  selection: InvitationSelection,
  options: Pick<OccurrenceNotificationOptions, "signingSecret" | "rsvpEmail">,
  withdraw = selection.action === "withdraw",
) {
  return executeInvitationChange(
    db,
    invitationActor(actor),
    groupId,
    seriesId,
    occurrenceId,
    baseUrl,
    { ...selection, ...(withdraw ? { action: "withdraw" as const } : {}) },
    options,
  );
}

export async function changeSelectedMeetingInvitationsFromRequest(
  db: DatabaseLike,
  request: Request,
  env: Pick<Env, "ADMIN_API_KEY" | "INTERNAL_SIGNING_SECRET">,
  groupId: string,
  seriesId: string,
  occurrenceId: string,
  baseUrl: string,
  change: InvitationChange,
  options: Pick<OccurrenceNotificationOptions, "signingSecret" | "rsvpEmail">,
) {
  return executeInvitationChange(
    db,
    await prepareInvitationRequestActor(db, request, env),
    groupId,
    seriesId,
    occurrenceId,
    baseUrl,
    change,
    options,
  );
}
async function executeInvitationChange(
  db: DatabaseLike,
  auth: InvitationActorRead,
  groupId: string,
  seriesId: string,
  occurrenceId: string,
  baseUrl: string,
  change: InvitationChange,
  options: Pick<OccurrenceNotificationOptions, "signingSecret" | "rsvpEmail">,
) {
  const management = prepareInvitationManagement(
    db,
    auth.permissionActor,
    groupId,
    seriesId,
    occurrenceId,
    auth.memberSelection,
  );
  const recipientsRead = prepareInvitationRecipients(db, seriesId, occurrenceId, change);
  const calendar =
    "invitationId" in change || change.seriesWide ? prepareInvitationCalendar(db, seriesId, nowIso()) : null;
  const results = await db.batch([
    ...auth.statements,
    ...management.statements,
    recipientsRead.statement,
    ...(calendar?.statements ?? []),
  ]);
  const actor = await auth.decode(results.slice(0, auth.statements.length));
  const managed = management.decode(results.slice(auth.statements.length));
  const { recipients, selection, withdraw } = recipientsRead.decode(
    results.slice(auth.statements.length + management.statements.length),
  );
  const snapshot = selection.seriesWide ? calendar!.decode(results.slice(-calendar!.statements.length)) : null;
  return changeMeetingInvitations(
    db,
    actor,
    managed,
    seriesId,
    occurrenceId,
    baseUrl,
    selection,
    options,
    withdraw,
    recipients,
    snapshot,
    auth.authorizationEvidence ? [prepareAuthorizationGuard(db, auth.authorizationEvidence)] : [],
  );
}

async function changeMeetingInvitations(
  db: DatabaseLike,
  actor: AuthAdmin,
  managed: ReturnType<ReturnType<typeof prepareInvitationManagement>["decode"]>,
  seriesId: string,
  occurrenceId: string,
  baseUrl: string,
  selection: InvitationSelection,
  options: Pick<OccurrenceNotificationOptions, "signingSecret" | "rsvpEmail">,
  withdraw: boolean,
  recipients: InvitationRecipient[],
  snapshot: ReturnType<ReturnType<typeof prepareInvitationCalendar>["decode"]> | null,
  authGuards: StatementLike[],
) {
  const { context, series, occurrence } = managed;
  const now = nowIso();
  if (!withdraw && (!series.active || occurrence.status !== "scheduled" || occurrence.endsAt <= now))
    throw new AppError(409, "MEETING_NOT_SCHEDULED", "Choose an upcoming scheduled meeting");
  if (!options.signingSecret)
    throw new AppError(503, "MEETING_SECURITY_CONFIG_UNAVAILABLE", "Personal meeting links are not configured");
  const scope = selection.seriesWide ? null : occurrenceId;
  if (recipients.length !== selection.userIds.length)
    throw new AppError(
      409,
      "MEETING_INVITEE_INELIGIBLE",
      "One or more selected people are no longer eligible for this meeting",
    );
  if (recipients.some((r) => (r.version ?? 0) !== (selection.expectedVersions?.[r.user_id] ?? 0)))
    throw new AppError(
      409,
      "MEETING_INVITATION_CHANGED",
      "An invitation already exists or changed; use its latest Resend or Invite again action",
    );
  if (withdraw && recipients.some((r) => !r.id && (!selection.seriesWide || r.delivery_targets === "[]")))
    throw new AppError(409, "MEETING_INVITATION_NOT_FOUND", "This person has no invitation to withdraw");
  const secretPlan = prepareMemberMeetingSecrets(
    db,
    recipients.map((r) => ({ userId: r.user_id, linkSecret: r.link_secret })),
  );
  const deliveryTargets = (r: InvitationRecipient): { email: string; sequence: number }[] =>
    withdraw ? (JSON.parse(r.delivery_targets) as { email: string; sequence: number }[]) : [];
  if (recipients.some((r) => deliveryTargets(r).length > MEETING_INVITATION_DELIVERY_TARGET_LIMIT))
    throw new AppError(
      422,
      "MEETING_INVITATIONS_TOO_LARGE",
      "This person has too many delivered calendars to withdraw together; contact support",
    );
  const links = await memberMeetingLinkUrlsFromSecrets(
    seriesId,
    scope,
    recipients.flatMap((r) => [
      { userId: r.user_id, email: r.email },
      ...deliveryTargets(r).map((target) => ({ userId: r.user_id, email: target.email })),
    ]),
    baseUrl,
    options.signingSecret,
    secretPlan.secrets,
  );
  const fingerprints = links.fingerprints;
  const dateContext =
    withdraw || snapshot
      ? null
      : { occurrenceId, fingerprint: await meetingDateCalendarContextFingerprint(managed.calendarContext) };
  const definition = snapshot ? prepareSeriesCalendarDefinition(snapshot.series, now, snapshot.occurrences) : null;
  const organizerEmail = await occurrenceOrganizerAddress(selection.seriesWide ? seriesId : occurrenceId, options);
  const intents = recipients.map((r) => ({
    ...r,
    id: r.id ?? uuid(),
    previousVersion: r.version ?? 0,
    version: (r.version ?? 0) + 1,
    sequence: snapshot
      ? Math.max(snapshot.series.calendar_revision, r.delivery_sequence + 1)
      : meetingDateCalendarSequence(occurrence.calendarSequence, (r.version ?? 0) + 1),
  }));
  const mailIntents = intents.flatMap((r) => {
    const targets = deliveryTargets(r);
    return targets.length
      ? targets.map((target) => ({
          ...r,
          email: target.email,
          sequence: Math.max(r.sequence, target.sequence + 1),
        }))
      : [r];
  });
  let queuedBytes = 0;
  const deliveries = prepareBulkQueueEmailChunkStatements(
    db,
    mailIntents.map((r, index) => {
      const joinUrl = memberMeetingLinkUrl(links, r.user_id, r.email);
      const email = {
        outboxId: uuid(),
        idempotencyKey: `meeting-selected-invitation:${r.id}:${r.version}:${index}`,
        templateKey: withdraw ? OCCURRENCE_CANCELLED_TEMPLATE_KEY : PARTICIPANT_INVITATION_TEMPLATE_KEY,
        subject: withdraw ? `Canceled: ${series.eventName}` : null,
        eventId: series.eventId,
        recipientUserId: r.user_id,
        recipientEmail: r.email,
        messageType: "transactional" as const,
        data: {
          recipientName: r.name,
          ...(dateContext ? { __meetingDateContext: dateContext } : {}),
          eventName: series.eventName,
          startsAt: emailInstant(occurrence.startsAt, series.timezone),
          joinUrl,
          __meetingLinkFingerprint: fingerprints.get(r.user_id),
          ...(snapshot
            ? { __meetingCalendarDelivery: { seriesId, email: r.email, sequence: r.sequence, cancelled: withdraw } }
            : {}),
          __deliveryGuard: { id: r.id, version: r.version * 2 + (withdraw ? 1 : 0) },
          __currentRecipient: { userId: r.user_id, email: r.email },
          __deliveryGuards: withdraw
            ? undefined
            : [
                snapshot
                  ? { id: seriesId, version: snapshot.series.calendar_revision * 2 + (series.active ? 0 : 1) }
                  : {
                      id: occurrenceId,
                      version: occurrence.calendarSequence * 2 + (occurrence.status === "cancelled" ? 1 : 0),
                    },
              ],
        },
        capabilityLinkValues: [joinUrl],
        calendar: snapshot
          ? buildSeriesCalendarPayload({ ...snapshot.series, calendar_revision: r.sequence }, snapshot.occurrences, {
              definition: definition!,
              baseUrl,
              attendeeEmail: r.email,
              organizerEmail,
              joinUrl,
              cancelled: withdraw,
              now,
            })
          : buildOccurrenceCalendarPayload(
              {
                occurrenceId,
                eventId: series.eventId,
                eventName: series.eventName,
                startsAt: occurrence.startsAt,
                endsAt: occurrence.endsAt,
                location: occurrence.location,
                sequence: r.sequence,
                organizerEmail,
                attendeeEmail: r.email,
                joinUrl,
              },
              withdraw ? "CANCEL" : "REQUEST",
            ),
        bounceAddress: organizerEmail,
      };
      const bytes = new TextEncoder().encode(JSON.stringify(serializeBulkEmailQueueRow(email, now))).byteLength;
      queuedBytes += bytes + 1;
      if (bytes + 2 > D1_JSON_BIND_MAX_BYTES || queuedBytes > MEETING_INVITATION_QUEUE_MAX_BYTES)
        throw new AppError(
          422,
          "MEETING_INVITATIONS_TOO_LARGE",
          "These calendars are too large to queue together; choose fewer people",
        );
      return email;
    }),
    now,
  );
  const serialized = JSON.stringify(intents);
  try {
    await commitEventResourceManagementBatch(db, actor, context, "manage", [
      ...authGuards,
      prepareStateGuard(db, {
        sql: `SELECT 1 FROM event_occurrences occurrence JOIN event_series series ON series.id=occurrence.series_id JOIN events event ON event.id=series.event_id
 WHERE occurrence.id=? AND occurrence.updated_at=? AND (?=1 OR (occurrence.status='scheduled' AND occurrence.ends_at>? AND series.active=1)) AND occurrence.calendar_sequence=? AND occurrence.invitations_round=? AND (? IS NULL OR series.calendar_revision=?) AND event.name=? AND series.timezone=? AND COALESCE(occurrence.location_override,series.location) IS ?
 AND NOT EXISTS(SELECT 1 FROM json_each(?) requested WHERE (?=0 AND NOT EXISTS(SELECT 1 FROM event_occurrence_subject_candidates candidate WHERE candidate.occurrence_id=occurrence.id AND candidate.user_id=json_extract(requested.value,'$.user_id')))
 OR COALESCE((SELECT version FROM meeting_invitations WHERE series_id=series.id AND occurrence_id IS ? AND user_id=json_extract(requested.value,'$.user_id')),0)!=json_extract(requested.value,'$.previousVersion') OR (?=1 AND COALESCE((SELECT sequence FROM event_series_calendar_deliveries delivery WHERE delivery.series_id=series.id AND delivery.recipient_email=lower(json_extract(requested.value,'$.email'))),0)!=json_extract(requested.value,'$.delivery_sequence')) OR (?=1 AND json_extract(requested.value,'$.delivery_targets') IS NOT ${meetingInvitationDeliveryTargetsSql("series.id", "json_extract(requested.value,'$.user_id')", "json_extract(requested.value,'$.id')", "json_extract(requested.value,'$.occurrence_id')")} ) OR NOT EXISTS(SELECT 1 FROM users person WHERE person.id=json_extract(requested.value,'$.user_id') AND person.active=1 AND person.email=json_extract(requested.value,'$.email') AND person.pii_redacted_at IS NULL AND person.merged_into_user_id IS NULL AND person.link_secret IS json_extract(requested.value,'$.link_secret')))`,
        bindings: [
          occurrenceId,
          occurrence.updatedAt,
          withdraw ? 1 : 0,
          now,
          occurrence.calendarSequence,
          occurrence.invitationsRound,
          snapshot?.series.calendar_revision ?? null,
          snapshot?.series.calendar_revision ?? null,
          managed.calendarContext.eventName,
          managed.calendarContext.timezone,
          managed.calendarContext.location,
          serialized,
          withdraw ? 1 : 0,
          scope,
          selection.seriesWide ? 1 : 0,
          withdraw ? 1 : 0,
        ],
      }),
      ...secretPlan.statements,
      db
        .prepare(`INSERT INTO meeting_invitations(id,series_id,occurrence_id,user_id,version,revoked_at,sent_at)
 SELECT json_extract(value,'$.id'),?,?,json_extract(value,'$.user_id'),json_extract(value,'$.version'),?,? FROM json_each(?) WHERE 1
 ON CONFLICT(id) DO UPDATE SET version=excluded.version,revoked_at=excluded.revoked_at,sent_at=excluded.sent_at`)
        .bind(seriesId, scope, withdraw ? now : null, now, serialized),
      ...(snapshot
        ? [
            db
              .prepare(
                `INSERT INTO event_series_calendar_deliveries(series_id,recipient_email,user_id,recipient_name,revision,sequence,cancelled,sent_at) SELECT ?,lower(json_extract(value,'$.email')),json_extract(value,'$.user_id'),'',?,json_extract(value,'$.sequence'),?,? FROM json_each(?) WHERE 1 ON CONFLICT(series_id,recipient_email) DO UPDATE SET user_id=excluded.user_id,recipient_name='',revision=excluded.revision,sequence=excluded.sequence,cancelled=excluded.cancelled,sent_at=excluded.sent_at`,
              )
              .bind(seriesId, snapshot.series.calendar_revision, withdraw ? 1 : 0, now, JSON.stringify(mailIntents)),
          ]
        : []),
      db
        .prepare("UPDATE event_occurrences SET invitations_round=invitations_round+1,invitations_sent_at=? WHERE id=?")
        .bind(now, occurrenceId),
      ...deliveries.map((d) => d.statement),
      prepareJobWake(db, "email_outbox"),
      prepareScopedAuditLog(
        db,
        { type: "group", id: series.ownerGroupId },
        "admin",
        actor.id,
        withdraw ? "meeting_invitation_withdrawn" : "meeting_invitations_sent",
        "event_series",
        seriesId,
        { userIds: selection.userIds, seriesWide: selection.seriesWide },
        now,
      ),
    ]);
  } catch (error) {
    if (isAuthorizationGuardFailure(error))
      throw new AppError(409, "AUTHORIZATION_CONTEXT_CHANGED", "Your access changed; refresh and try again");
    if (isStateGuardFailure(error))
      throw new AppError(
        409,
        "MEETING_INVITATION_CHANGED",
        "The meeting or its invitations changed; refresh and try again",
      );
    throw error;
  }
  return { round: occurrence.invitationsRound + 1, recipientCount: intents.length, sentAt: now };
}

export async function withdrawMeetingInvitation(
  db: DatabaseLike,
  actor: AuthAdmin,
  groupId: string,
  seriesId: string,
  occurrenceId: string,
  invitationId: string,
  expectedVersion: number,
  baseUrl: string,
  options: Pick<OccurrenceNotificationOptions, "signingSecret" | "rsvpEmail">,
) {
  return executeInvitationChange(
    db,
    invitationActor(actor),
    groupId,
    seriesId,
    occurrenceId,
    baseUrl,
    { invitationId, expectedVersion },
    options,
  );
}
