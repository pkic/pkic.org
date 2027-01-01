/**
 * Inviting chosen people to one date or to every date, and withdrawing them.
 *
 * `meeting_invitations` holds only the choice. One date's calendar mail goes through the outbox like the group's
 * own round, and every date's goes through the recurring calendar reconciliation, which also sends the
 * cancellation once the choice is gone. Nothing here tracks delivery: the outbox does.
 */
import type { z } from "zod";
import type { meetingInvitationsSendSchema } from "../../../../assets/shared/schemas/meeting-invitations";
import type { UserCatalogListQuery } from "../../../../assets/shared/schemas/user-catalog";
import { all } from "../../db/queries";
import { AppError } from "../../errors";
import { prepareBulkQueueEmailChunkStatements } from "../../email/outbox";
import type { AuthAdmin, DatabaseLike, StatementLike } from "../../types";
import { nowIso } from "../../utils/time";
import { isAuditChangeGuardFailure, prepareScopedAuditLog, prepareScopedAuditLogAfterOneChange } from "../audit";
import { personNameSql } from "../people/person-name-sql";
import { buildUserCatalogPageQuery, serializeUserCatalogPage, type UserCatalogRow } from "../user-catalog";
import { runAutomaticMeetingInvitations } from "./automatic-invitations";
import { commitEventResourceManagementBatch, queryEventResourceManagementPage } from "./management";
import {
  buildOccurrenceChangeEmails,
  invitationKeyPrefix,
  occurrenceJoinUrl,
  OCCURRENCE_UPDATED_TEMPLATE_KEY,
  PARTICIPANT_INVITATION_TEMPLATE_KEY,
  type InvitedRecipient,
  type OccurrenceNotificationOptions,
} from "./occurrence-notifications";
import { getManagedSeriesOccurrence } from "./occurrences";
import {
  invitationAddressSql,
  prepareParticipantInvitationEmails,
  type InvitationParticipant,
  type SendMeetingParticipantInvitationsResult,
} from "./participant-invitations";

type ChosenInvitations = z.output<typeof meetingInvitationsSendSchema>;
type CalendarOptions = Pick<OccurrenceNotificationOptions, "signingSecret" | "rsvpEmail">;
type ManagedOccurrence = Awaited<ReturnType<typeof getManagedSeriesOccurrence>>;

/** Everyone the meeting's group and registration policy would admit to this date. */
const ATTENDEES = "SELECT user_id FROM current_event_occurrence_subject_eligibility WHERE occurrence_id = ?";

export async function listMeetingInvitationCandidates(
  db: DatabaseLike,
  actor: AuthAdmin,
  groupId: string,
  seriesId: string,
  occurrenceId: string,
  query: UserCatalogListQuery,
) {
  const { context } = await getManagedSeriesOccurrence(db, actor, groupId, seriesId, occurrenceId);
  const { rows, total } = await queryEventResourceManagementPage<UserCatalogRow>(
    db,
    actor,
    context,
    "manage",
    buildUserCatalogPageQuery(query, undefined, {
      sql: `SELECT 1 WHERE u.id IN (${ATTENDEES})`,
      bindings: [occurrenceId],
    }),
  );
  return serializeUserCatalogPage(query, rows, total);
}

export async function changeChosenInvitations(
  db: DatabaseLike,
  actor: AuthAdmin,
  groupId: string,
  seriesId: string,
  occurrenceId: string,
  baseUrl: string,
  change: ChosenInvitations,
  options: CalendarOptions,
): Promise<SendMeetingParticipantInvitationsResult> {
  const managed = await getManagedSeriesOccurrence(db, actor, groupId, seriesId, occurrenceId);
  const { context, series, occurrence } = managed;
  const now = nowIso();
  if (!series.active || occurrence.status !== "scheduled" || occurrence.endsAt <= now)
    throw new AppError(409, "MEETING_NOT_SCHEDULED", "Choose an upcoming scheduled meeting");
  if (!options.signingSecret)
    throw new AppError(503, "MEETING_SECURITY_CONFIG_UNAVAILABLE", "Personal meeting links are not configured");

  const withdraw = change.action === "withdraw";
  const people = JSON.stringify(change.userIds);
  const participants = withdraw ? [] : await requireParticipants(db, managed, change.userIds);
  const choice = withdraw
    ? db
        .prepare(
          `DELETE FROM meeting_invitations WHERE series_id = ? AND occurrence_id = ?
             AND user_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(seriesId, change.seriesWide ? "" : occurrenceId, people)
    : db
        .prepare(
          `INSERT INTO meeting_invitations (series_id, occurrence_id, user_id)
             SELECT ?, ?, value FROM json_each(?) WHERE 1 ON CONFLICT DO NOTHING`,
        )
        .bind(seriesId, change.seriesWide ? "" : occurrenceId, people);
  const audit = [
    db,
    { type: "group", id: series.ownerGroupId },
    "admin",
    actor.id,
    withdraw ? "meeting_invitation_withdrawn" : "meeting_invitations_sent",
    change.seriesWide ? "event_series" : "event_occurrence",
    change.seriesWide ? seriesId : occurrenceId,
    { userIds: change.userIds },
    now,
  ] as const;

  if (change.seriesWide) {
    await commitEventResourceManagementBatch(db, actor, context, "manage", [
      choice,
      prepareScopedAuditLog(...audit),
      withdraw
        ? db
            .prepare(
              `DELETE FROM event_series_rsvps WHERE series_id = ? AND attendee_email IN (
                 SELECT recipient_email FROM event_series_calendar_deliveries
                  WHERE series_id = ? AND user_id IN (SELECT value FROM json_each(?)))`,
            )
            .bind(seriesId, seriesId, people)
        : // A calendar already delivered is owed again, which is what Resend asks for.
          db
            .prepare(
              `UPDATE event_series_calendar_deliveries SET revision = 0
                WHERE series_id = ? AND cancelled = 0 AND user_id IN (SELECT value FROM json_each(?))`,
            )
            .bind(seriesId, people),
    ]);
    await runAutomaticMeetingInvitations(db, baseUrl, undefined, undefined, { ...options, seriesId });
    return {
      round: Math.max(1, occurrence.invitationsRound),
      recipientCount: change.userIds.length,
      sentAt: now,
    };
  }

  const round = occurrence.invitationsRound + 1;
  const sequence = occurrence.calendarSequence + 1;
  const deliveries = withdraw
    ? await prepareDateWithdrawal(db, managed, change.userIds, sequence, now, { ...options, appBaseUrl: baseUrl })
    : await prepareParticipantInvitationEmails(
        db,
        managed,
        participants,
        { round, sequence, sentAt: now },
        baseUrl,
        options,
      );
  try {
    await commitEventResourceManagementBatch(db, actor, context, "manage", [
      // The round read above is claimed first, so a concurrent send, move, or withdrawal takes this batch down.
      db
        .prepare(
          `UPDATE event_occurrences SET invitations_round = ?, invitations_sent_at = ?, calendar_sequence = ?, updated_at = ?
            WHERE id = ? AND invitations_round = ? AND updated_at = ?`,
        )
        .bind(
          round,
          withdraw ? occurrence.invitationsSentAt : now,
          sequence,
          now,
          occurrenceId,
          occurrence.invitationsRound,
          occurrence.updatedAt,
        ),
      prepareScopedAuditLogAfterOneChange(...audit),
      choice,
      ...deliveries,
    ]);
  } catch (error) {
    if (isAuditChangeGuardFailure(error))
      throw new AppError(409, "MEETING_INVITATION_CHANGED", "The meeting or its invitations changed; try again");
    throw error;
  }
  return { round, recipientCount: change.userIds.length, sentAt: now };
}

async function requireParticipants(
  db: DatabaseLike,
  { series, occurrence }: ManagedOccurrence,
  userIds: string[],
): Promise<InvitationParticipant[]> {
  const participants = await all<InvitationParticipant>(
    db,
    `SELECT person.id AS user_id, ${invitationAddressSql("person", "?")} AS recipient_email,
            COALESCE(${personNameSql("person")}, person.email) AS recipient_name
       FROM users person
      WHERE person.id IN (SELECT value FROM json_each(?)) AND person.id IN (${ATTENDEES})
        AND person.pii_redacted_at IS NULL AND person.merged_into_user_id IS NULL`,
    [series.ownerGroupId, JSON.stringify(userIds), occurrence.id],
  );
  if (participants.length !== userIds.length)
    throw new AppError(
      409,
      "MEETING_INVITEE_INELIGIBLE",
      "One or more selected people are no longer eligible for this meeting",
    );
  return participants;
}

/** Removes one date from the calendars it reached and retires the mail that made these people its invitees. */
async function prepareDateWithdrawal(
  db: DatabaseLike,
  { series, occurrence }: ManagedOccurrence,
  userIds: string[],
  sequence: number,
  now: string,
  options: OccurrenceNotificationOptions,
): Promise<StatementLike[]> {
  const people = JSON.stringify(userIds);
  const prefix = invitationKeyPrefix(occurrence.id);
  // A key range uses the outbox's unique index; ";" is the character after the prefix's closing ":".
  const sent = `invited.idempotency_key >= ? AND invited.idempotency_key < ?
    AND invited.recipient_user_id IN (SELECT value FROM json_each(?))`;
  const sentBindings = [prefix, `${prefix.slice(0, -1)};`, people];
  const recipients = await all<InvitedRecipient>(
    db,
    `SELECT invited.recipient_user_id AS user_id, invited.recipient_email,
            COALESCE(json_extract(invited.payload_json, '$.recipientName'), invited.recipient_email) AS recipient_name
       FROM email_outbox invited WHERE ${sent} GROUP BY invited.recipient_email`,
    sentBindings,
  );
  if (new Set(recipients.map((recipient) => recipient.user_id)).size !== userIds.length)
    throw new AppError(409, "MEETING_INVITATION_NOT_FOUND", "This person has no invitation to withdraw");
  const cancellations = await buildOccurrenceChangeEmails(
    {
      occurrenceId: occurrence.id,
      eventId: series.eventId,
      eventName: series.eventName,
      timezone: series.timezone,
      startsAt: occurrence.startsAt,
      endsAt: occurrence.endsAt,
      location: occurrence.location,
      sequence,
    },
    "cancelled",
    options,
    recipients,
    () => occurrenceJoinUrl(options.appBaseUrl, occurrence.id),
  );
  return [
    db
      .prepare(
        `UPDATE email_outbox SET status = 'cancelled', last_error = 'Meeting invitation withdrawn', updated_at = ?
          WHERE status IN ('queued', 'retrying') AND event_id = ? AND template_key IN (?, ?)
            AND recipient_user_id IN (SELECT value FROM json_each(?)) AND instr(idempotency_key, ?) > 0`,
      )
      .bind(
        now,
        series.eventId,
        PARTICIPANT_INVITATION_TEMPLATE_KEY,
        OCCURRENCE_UPDATED_TEMPLATE_KEY,
        people,
        `:${occurrence.id}:`,
      ),
    db
      .prepare(`UPDATE email_outbox AS invited SET idempotency_key = 'withdrawn:' || idempotency_key WHERE ${sent}`)
      .bind(...sentBindings),
    db
      .prepare(
        `DELETE FROM event_occurrence_rsvps WHERE occurrence_id = ? AND attendee_email IN (SELECT lower(value) FROM json_each(?))`,
      )
      .bind(occurrence.id, JSON.stringify(recipients.map((recipient) => recipient.recipient_email))),
    ...prepareBulkQueueEmailChunkStatements(db, cancellations, now).map((chunk) => chunk.statement),
  ];
}
