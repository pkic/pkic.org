import { meetingDateCalendarSequence } from "../../../../assets/shared/meeting-calendar-policy";
/** Explicit invitations own scope and revocation; the durable outbox owns delivery retries. */
import type { z } from "zod";
import type { meetingInvitationsSendSchema } from "../../../../assets/shared/schemas/meeting-invitations";
import type { UserCatalogListQuery } from "../../../../assets/shared/schemas/user-catalog";
import { all, first } from "../../db/queries";
import { prepareStateGuard, isStateGuardFailure } from "../../db/authorization-guard";
import { AppError } from "../../errors";
import { prepareBulkQueueEmailChunkStatements } from "../../email/outbox";
import { emailInstant } from "../../email/plain-text";
import type { AuthAdmin, DatabaseLike } from "../../types";
import { uuid } from "../../utils/ids";
import { nowIso } from "../../utils/time";
import { prepareScopedAuditLog } from "../audit";
import { buildUserCatalogPageQuery, serializeUserCatalogPage, type UserCatalogRow } from "../user-catalog";
import { commitEventResourceManagementBatch, queryEventResourceManagementPage } from "./management";
import { getManagedSeriesOccurrence } from "./occurrences";
import { memberMeetingLinkUrl, memberMeetingLinkUrls } from "./personal-entry-links";
import { buildOccurrenceCalendarPayload } from "./invite-calendar";
import { buildSeriesCalendarPayload, prepareSeriesCalendarDefinition } from "./series-calendar";
import { loadInvitationCalendar } from "./invitation-calendar";
import {
  occurrenceOrganizerAddress,
  PARTICIPANT_INVITATION_TEMPLATE_KEY,
  OCCURRENCE_CANCELLED_TEMPLATE_KEY,
  type OccurrenceNotificationOptions,
} from "./occurrence-notifications";
import { personNameSql } from "../people/person-name-sql";

type Selection = z.infer<typeof meetingInvitationsSendSchema>;
interface Invitee {
  user_id: string;
  email: string;
  name: string;
  id: string | null;
  version: number | null;
  delivery_sequence: number;
}

export async function listMeetingInvitationCandidates(
  db: DatabaseLike,
  actor: AuthAdmin,
  groupId: string,
  seriesId: string,
  occurrenceId: string,
  query: UserCatalogListQuery,
) {
  const { context } = await getManagedSeriesOccurrence(db, actor, groupId, seriesId, occurrenceId);
  const page = await queryEventResourceManagementPage<UserCatalogRow>(
    db,
    actor,
    context,
    "manage",
    buildUserCatalogPageQuery(query, undefined, {
      sql: "SELECT 1 FROM event_occurrence_subject_candidates candidate WHERE candidate.occurrence_id=? AND candidate.user_id=u.id",
      bindings: [occurrenceId],
    }),
  );
  return serializeUserCatalogPage(query, page.rows, page.total);
}

export async function sendSelectedMeetingInvitations(
  db: DatabaseLike,
  actor: AuthAdmin,
  groupId: string,
  seriesId: string,
  occurrenceId: string,
  baseUrl: string,
  selection: Selection,
  options: Pick<OccurrenceNotificationOptions, "signingSecret" | "rsvpEmail">,
  withdraw = selection.action === "withdraw",
) {
  const managed = await getManagedSeriesOccurrence(db, actor, groupId, seriesId, occurrenceId);
  return changeMeetingInvitations(db, actor, managed, seriesId, occurrenceId, baseUrl, selection, options, withdraw);
}

async function changeMeetingInvitations(
  db: DatabaseLike,
  actor: AuthAdmin,
  managed: Awaited<ReturnType<typeof getManagedSeriesOccurrence>>,
  seriesId: string,
  occurrenceId: string,
  baseUrl: string,
  selection: Selection,
  options: Pick<OccurrenceNotificationOptions, "signingSecret" | "rsvpEmail">,
  withdraw: boolean,
) {
  const { context, series, occurrence } = managed;
  const now = nowIso();
  if (!withdraw && (!series.active || occurrence.status !== "scheduled" || occurrence.endsAt <= now))
    throw new AppError(409, "MEETING_NOT_SCHEDULED", "Choose an upcoming scheduled meeting");
  if (!options.signingSecret)
    throw new AppError(503, "MEETING_SECURITY_CONFIG_UNAVAILABLE", "Personal meeting links are not configured");
  const scope = selection.seriesWide ? null : occurrenceId;
  const recipients = await all<Invitee>(
    db,
    `SELECT u.id AS user_id,u.email,COALESCE(${personNameSql("u")},u.email) AS name,invitation.id,invitation.version,COALESCE(delivery.sequence,0) AS delivery_sequence
 FROM users u LEFT JOIN meeting_invitations invitation ON invitation.series_id=? AND invitation.occurrence_id IS ? AND invitation.user_id=u.id
 LEFT JOIN event_series_calendar_deliveries delivery ON delivery.series_id=? AND delivery.recipient_email=lower(u.email)
 WHERE u.id IN (SELECT value FROM json_each(?)) AND (?=1 OR EXISTS(SELECT 1 FROM event_occurrence_subject_candidates candidate
 WHERE candidate.occurrence_id=? AND candidate.user_id=u.id))`,
    [seriesId, scope, seriesId, JSON.stringify(selection.userIds), withdraw ? 1 : 0, occurrenceId],
  );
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
  if (withdraw && recipients.some((r) => !r.id && r.delivery_sequence === 0))
    throw new AppError(409, "MEETING_INVITATION_NOT_FOUND", "This person has no invitation to withdraw");
  const links = await memberMeetingLinkUrls(
    db,
    seriesId,
    scope,
    recipients.map((r) => ({ userId: r.user_id, email: r.email })),
    baseUrl,
    options.signingSecret,
  );
  const fingerprints = links.fingerprints;
  const snapshot = selection.seriesWide ? await loadInvitationCalendar(db, seriesId, now) : null;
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
  const deliveries = prepareBulkQueueEmailChunkStatements(
    db,
    intents.map((r) => {
      const joinUrl = memberMeetingLinkUrl(links, r.user_id, r.email);
      return {
        outboxId: uuid(),
        idempotencyKey: `meeting-selected-invitation:${r.id}:${r.version}`,
        templateKey: withdraw ? OCCURRENCE_CANCELLED_TEMPLATE_KEY : PARTICIPANT_INVITATION_TEMPLATE_KEY,
        subject: withdraw ? `Canceled: ${series.eventName}` : null,
        eventId: series.eventId,
        recipientUserId: r.user_id,
        recipientEmail: r.email,
        messageType: "transactional" as const,
        data: {
          recipientName: r.name,
          eventName: series.eventName,
          startsAt: emailInstant(occurrence.startsAt, series.timezone),
          joinUrl,
          __meetingLinkFingerprint: fingerprints.get(r.user_id),
          ...(snapshot
            ? { __meetingCalendarDelivery: { seriesId, email: r.email, sequence: r.sequence, cancelled: withdraw } }
            : {}),
          __deliveryGuard: { id: r.id, version: r.version * 2 + (withdraw ? 1 : 0) },
          __currentRecipient: { userId: r.user_id, email: r.email },
          __deliveryGuards: [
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
    }),
    now,
  );
  const serialized = JSON.stringify(intents);
  try {
    await commitEventResourceManagementBatch(db, actor, context, "manage", [
      prepareStateGuard(db, {
        sql: `SELECT 1 FROM event_occurrences occurrence JOIN event_series series ON series.id=occurrence.series_id
 WHERE occurrence.id=? AND occurrence.updated_at=? AND (?=1 OR (occurrence.status='scheduled' AND occurrence.ends_at>? AND series.active=1)) AND occurrence.calendar_sequence=? AND occurrence.invitations_round=? AND (? IS NULL OR series.calendar_revision=?)
 AND NOT EXISTS(SELECT 1 FROM json_each(?) requested WHERE (?=0 AND NOT EXISTS(SELECT 1 FROM event_occurrence_subject_candidates candidate WHERE candidate.occurrence_id=occurrence.id AND candidate.user_id=json_extract(requested.value,'$.user_id')))
 OR COALESCE((SELECT version FROM meeting_invitations WHERE series_id=series.id AND occurrence_id IS ? AND user_id=json_extract(requested.value,'$.user_id')),0)!=json_extract(requested.value,'$.previousVersion') OR (?=1 AND COALESCE((SELECT sequence FROM event_series_calendar_deliveries delivery WHERE delivery.series_id=series.id AND delivery.recipient_email=lower(json_extract(requested.value,'$.email'))),0)!=json_extract(requested.value,'$.delivery_sequence')) OR NOT EXISTS(SELECT 1 FROM users person WHERE person.id=json_extract(requested.value,'$.user_id') AND person.active=1 AND person.email=json_extract(requested.value,'$.email') AND person.pii_redacted_at IS NULL AND person.merged_into_user_id IS NULL))`,
        bindings: [
          occurrenceId,
          occurrence.updatedAt,
          withdraw ? 1 : 0,
          now,
          occurrence.calendarSequence,
          occurrence.invitationsRound,
          snapshot?.series.calendar_revision ?? null,
          snapshot?.series.calendar_revision ?? null,
          serialized,
          withdraw ? 1 : 0,
          scope,
          selection.seriesWide ? 1 : 0,
        ],
      }),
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
              .bind(seriesId, snapshot.series.calendar_revision, withdraw ? 1 : 0, now, serialized),
          ]
        : []),
      db
        .prepare("UPDATE event_occurrences SET invitations_round=invitations_round+1,invitations_sent_at=? WHERE id=?")
        .bind(now, occurrenceId),
      ...deliveries.map((d) => d.statement),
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
  const managed = await getManagedSeriesOccurrence(db, actor, groupId, seriesId, occurrenceId);
  const invitation = await first<{ user_id: string; occurrence_id: string | null }>(
    db,
    "SELECT user_id,occurrence_id FROM meeting_invitations WHERE id=? AND series_id=? AND (occurrence_id IS NULL OR occurrence_id=?)",
    [invitationId, seriesId, occurrenceId],
  );
  if (!invitation) throw new AppError(404, "MEETING_INVITATION_NOT_FOUND", "Invitation not found");
  return changeMeetingInvitations(
    db,
    actor,
    managed,
    seriesId,
    occurrenceId,
    baseUrl,
    {
      userIds: [invitation.user_id],
      seriesWide: invitation.occurrence_id === null,
      expectedVersions: { [invitation.user_id]: expectedVersion },
    },
    options,
    true,
  );
}
