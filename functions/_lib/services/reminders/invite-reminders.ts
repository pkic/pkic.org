import { all } from "../../db/queries";
import { eventCommunicationSettingsSql } from "../events/communication-settings";
import { sha256Hex } from "../../utils/crypto";
import { resolveTemplateSet } from "../../email/templates";
import { renderSubject } from "../../email/render";
import { EMAIL_PARTIAL_TEMPLATE_KEYS, emailPartialsFromResolutions } from "../../email/partials";
import { formatInviterList, type InviteInviterInfo } from "../invites";
import { buildInviteEmailQueueRow } from "../invite-email";
import { isStaleInviteTransition, prepareInviteTransitionGuard } from "../invite-lifecycle";
import {
  daysUntil,
  inviteReminderSubject,
  type DueInviteRow,
  type EventRouteRow,
  type ReminderCandidatePreview,
} from "../reminders-support";
import { attendeeEffectiveDeadline, batchQueueEmailsAndUpdateState } from "./shared";
import type { DatabaseLike } from "../../types";
import {
  activeEffectiveInviteExpirySql,
  effectiveInviteExpirySql,
  eventInviteWindowsEvidence,
} from "../../invite-validity";
import {
  isAuthorizationGuardFailure,
  isStateGuardFailure,
  prepareAuthorizationGuard,
  prepareStateGuard,
} from "../../db/authorization-guard";
import { affiliationOrganizationNameSql } from "../identities/affiliation-projection";
import {
  DEFAULT_ATTENDEE_INVITATION_REMINDERS,
  MAX_ATTENDEE_INVITATION_REMINDER_INTERVAL_DAYS,
  MIN_ATTENDEE_INVITATION_REMINDER_INTERVAL_DAYS,
} from "../../../../assets/shared/event-invitation-reminders";
import { AppError } from "../../errors";
import { logError } from "../../logging";
import { addHours } from "../../utils/time";

export async function runInviteReminders(
  db: DatabaseLike,
  params: {
    appBaseUrl: string;
    limit: number;
    maxInviteReminders: number;
    cutoff: string;
    now: string;
    dryRun?: boolean;
  },
): Promise<{
  inviteRemindersQueued: number;
  attendeeInvites: ReminderCandidatePreview[];
  speakerInvites: ReminderCandidatePreview[];
}> {
  const { appBaseUrl, limit, maxInviteReminders, cutoff, now, dryRun } = params;
  // Read beyond the send budget so a failed subject cannot occupy every slot on each run.
  const scanLimit = limit <= 0 ? 0 : Math.max(limit, Math.min(500, Math.max(50, limit * 2)));

  const dueInvites = await all<DueInviteRow>(
    db,
    `WITH candidates AS (
       SELECT
         i.id, i.event_id, i.invitee_email, i.invitee_first_name, i.invitee_last_name,
         i.invite_type, i.link_secret, i.reminder_count, i.transition_revision,
         ${effectiveInviteExpirySql("i", "e")} AS expires_at,
         e.name AS event_name, e.slug AS event_slug, e.base_path AS event_base_path,
         e.starts_at AS event_starts_at, e.ends_at AS event_ends_at, ${eventCommunicationSettingsSql("e.settings_json")} AS event_settings_json,
         e.visibility AS event_visibility,
         CASE WHEN json_valid(e.settings_json)
           THEN COALESCE(
             json_extract(e.settings_json, '$.registration.closesAt'),
             json_extract(e.settings_json, '$.registrationClosesAt')
           )
           ELSE NULL
         END AS registration_closes_at,
         CASE WHEN json_valid(e.settings_json)
           THEN json_extract(e.settings_json, '$.invitationReminders.intervalDays') END AS configured_attendee_interval_days,
         COALESCE(CASE WHEN json_valid(e.settings_json)
           THEN json_extract(e.settings_json, '$.invitationReminders.maxReminders') END, ?) AS attendee_max_reminders,
         COALESCE(i.last_communication_at, i.created_at) AS candidate_due_at
       FROM invites i
       JOIN events e ON e.id = i.event_id
       WHERE i.status = 'sent'
         AND ${activeEffectiveInviteExpirySql(effectiveInviteExpirySql("i", "e"))}
         AND (i.reminders_paused_until IS NULL OR i.reminders_paused_until <= ?)
     ), scheduled AS (
       SELECT id, event_id, invitee_email, invitee_first_name, invitee_last_name,
         invite_type, link_secret, reminder_count, transition_revision, expires_at,
         event_name, event_slug, event_base_path, event_starts_at, event_ends_at,
         event_settings_json, event_visibility, registration_closes_at,
         attendee_max_reminders, candidate_due_at,
         COALESCE(configured_attendee_interval_days,
         CASE WHEN event_starts_at IS NULL OR strftime('%s', event_starts_at) IS NULL
                    OR attendee_max_reminders <= reminder_count THEN ?
              ELSE MIN(?, MAX(?,
                (MAX(0, CAST(strftime('%s', event_starts_at) AS INTEGER) - CAST(strftime('%s', ?) AS INTEGER))
                   + (attendee_max_reminders - reminder_count) * 86400 - 1)
                   / ((attendee_max_reminders - reminder_count) * 86400))) END
       ) AS attendee_interval_days FROM candidates
     )
     SELECT
       id, event_id, invitee_email, invitee_first_name, invitee_last_name,
       invite_type, link_secret, reminder_count, transition_revision, expires_at, event_name, event_slug,
       event_base_path, event_starts_at, event_ends_at, event_settings_json, event_visibility
     FROM scheduled
     WHERE ((invite_type = 'attendee' AND reminder_count < attendee_max_reminders
       AND candidate_due_at <= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || attendee_interval_days || ' days'))
       OR (invite_type <> 'attendee' AND reminder_count < ? AND candidate_due_at <= ?))
       AND (invite_type <> 'attendee' OR (
         (event_starts_at IS NULL OR datetime(event_starts_at) IS NULL OR datetime(event_starts_at) > datetime(?))
         AND (
           registration_closes_at IS NULL
           OR datetime(registration_closes_at) IS NULL
           OR datetime(registration_closes_at) > datetime(?)
         )
       ))
     ORDER BY candidate_due_at ASC, id ASC
     LIMIT ?`,
    [
      maxInviteReminders,
      now,
      now,
      DEFAULT_ATTENDEE_INVITATION_REMINDERS.intervalDays,
      MAX_ATTENDEE_INVITATION_REMINDER_INTERVAL_DAYS,
      MIN_ATTENDEE_INVITATION_REMINDER_INTERVAL_DAYS,
      now,
      now,
      maxInviteReminders,
      cutoff,
      now,
      now,
      scanLimit,
    ],
  );

  const attendeeResolutions = dueInvites.some((invite) => invite.invite_type === "attendee")
    ? await resolveTemplateSet(db, ["attendee_invite", ...EMAIL_PARTIAL_TEMPLATE_KEYS])
    : null;
  const attendeeTemplateResolution = attendeeResolutions?.get("attendee_invite");
  const attendeeSubjectTemplate = attendeeTemplateResolution?.ok
    ? attendeeTemplateResolution.template.subjectTemplate
    : null;
  const attendeePartials = attendeeResolutions ? emailPartialsFromResolutions(attendeeResolutions) : {};

  const invitersByInviteId = new Map<string, InviteInviterInfo[]>();
  if (dueInvites.length > 0) {
    const inviteIds = dueInvites.map((i) => i.id);
    const inviterRows = await all<InviteInviterInfo & { invite_id: string }>(
      db,
      `SELECT ii.invite_id, ii.inviter_user_id AS userId, u.first_name AS firstName,
              u.last_name AS lastName, ${affiliationOrganizationNameSql("u.id")} AS organizationName
       FROM invite_inviters ii
       JOIN users u ON u.id = ii.inviter_user_id
       WHERE ii.invite_id IN (SELECT value FROM json_each(?))
       ORDER BY ii.invited_at ASC`,
      [JSON.stringify(inviteIds)],
    );
    for (const row of inviterRows) {
      const arr = invitersByInviteId.get(row.invite_id) ?? [];
      arr.push({
        userId: row.userId,
        firstName: row.firstName,
        lastName: row.lastName,
        organizationName: row.organizationName,
      });
      invitersByInviteId.set(row.invite_id, arr);
    }
  }

  const preparedInvites: Array<{
    invite: DueInviteRow;
    row: ReturnType<typeof buildInviteEmailQueueRow>;
    candidate: ReminderCandidatePreview;
  }> = [];
  const failedInviteIds: string[] = [];
  for (const invite of dueInvites) {
    const event: EventRouteRow & { visibility: string } = {
      id: invite.event_id,
      name: invite.event_name,
      slug: invite.event_slug,
      base_path: invite.event_base_path,
      starts_at: invite.event_starts_at,
      settings_json: invite.event_settings_json,
      visibility: invite.event_visibility,
    };
    const isAttendee = invite.invite_type === "attendee";
    const deadlineForUrgency = isAttendee ? attendeeEffectiveDeadline(invite) : invite.expires_at;
    const daysToExpiry = daysUntil(deadlineForUrgency);
    const reminderNumber = Number(invite.reminder_count ?? 0) + 1;
    const fallbackSubject = inviteReminderSubject(event.name, reminderNumber, daysToExpiry);
    const row = buildInviteEmailQueueRow({
      event,
      invite,
      appBaseUrl,
      source: isAttendee ? "invite_reminder" : "speaker_invite_reminder",
      subject: fallbackSubject,
      inviterName: formatInviterList(invitersByInviteId.get(invite.id) ?? []),
      reminderCount: String(reminderNumber),
      daysUntilExpiry: daysToExpiry !== null ? String(daysToExpiry) : "",
      linkSecretFingerprint: await sha256Hex(invite.link_secret),
    });
    let subject = fallbackSubject;
    if (isAttendee) {
      try {
        subject = renderSubject(attendeeSubjectTemplate, fallbackSubject, {
          ...row.data,
          _partials: attendeePartials,
        });
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "EMAIL_TEMPLATE_RENDER_LIMIT_EXCEEDED") throw error;
        failedInviteIds.push(invite.id);
        continue;
      }
    }
    row.subject = subject;
    if (isAttendee) row.data.__resolvedSubject = subject;
    const candidate: ReminderCandidatePreview = {
      category: isAttendee ? "attendee_invite" : "speaker_invite",
      templateKey: isAttendee ? "attendee_invite" : "speaker_invite",
      eventName: event.name,
      eventSlug: event.slug,
      recipientEmail: invite.invitee_email,
      recipientName: [invite.invitee_first_name, invite.invitee_last_name].filter(Boolean).join(" ") || null,
      proposalTitle: null,
      reminderNumber,
      dueAt: deadlineForUrgency,
      subject,
    };
    preparedInvites.push({ invite, row, candidate });
    if (preparedInvites.length >= limit) break;
  }
  // A full failed scan must not keep the same bad invites at the front forever.
  // Give operators time to correct the subject while the next run reaches later invites.
  const scanExhausted = dueInvites.length === scanLimit && preparedInvites.length < limit;
  if (!dryRun && scanExhausted && failedInviteIds.length > 0) {
    await db
      .prepare(
        `UPDATE invites SET reminders_paused_until = ?
         WHERE id IN (SELECT value FROM json_each(?)) AND status = 'sent'
           AND (reminders_paused_until IS NULL OR reminders_paused_until <= ?)`,
      )
      .bind(addHours(now, 1), JSON.stringify(failedInviteIds), now)
      .run();
  }
  if (failedInviteIds.length > 0) {
    logError("ATTENDEE_INVITE_REMINDER_SUBJECT_INVALID", {
      count: failedInviteIds.length,
      paused: !dryRun && scanExhausted,
    });
  }
  const attendeeInvites = preparedInvites
    .filter(({ candidate }) => candidate.category === "attendee_invite")
    .map(({ candidate }) => candidate);
  const speakerInvites = preparedInvites
    .filter(({ candidate }) => candidate.category === "speaker_invite")
    .map(({ candidate }) => candidate);

  let queuedCount = 0;
  if (!dryRun && preparedInvites.length > 0) {
    const emailRows = preparedInvites.map(({ row }) => row);
    const eligibleInvites = preparedInvites.map(({ invite }) => invite);

    queuedCount = await batchQueueEmailsAndUpdateState(
      db,
      emailRows,
      eligibleInvites.map((invite) => [
        prepareInviteTransitionGuard(db, invite),
        db
          .prepare(
            "UPDATE invites SET reminder_count = reminder_count + 1, last_communication_at = ?, reminders_paused_until = NULL WHERE id = ? AND status = 'sent'",
          )
          .bind(now, invite.id),
      ]),
      now,
      {
        isExpectedConflict: (error) =>
          isStaleInviteTransition(error) || isAuthorizationGuardFailure(error) || isStateGuardFailure(error),
        prepareSliceStatements: (start, end) => [
          prepareStateGuard(db, {
            sql: `SELECT 1 WHERE NOT EXISTS (
              SELECT 1 FROM json_each(?) candidate
              LEFT JOIN events e ON e.id = json_extract(candidate.value, '$.eventId')
              WHERE e.id IS NULL OR
                (CASE WHEN json_valid(e.settings_json)
                  THEN json_extract(e.settings_json, '$.invitationReminders') END)
                  IS NOT json_extract(candidate.value, '$.policy')
            )`,
            bindings: [
              JSON.stringify(
                eligibleInvites
                  .slice(start, end)
                  .filter((invite) => invite.invite_type === "attendee")
                  .map((invite) => ({
                    eventId: invite.event_id,
                    policy: JSON.parse(invite.event_settings_json).invitationReminders ?? null,
                  })),
              ),
            ],
          }),
          prepareAuthorizationGuard(
            db,
            eventInviteWindowsEvidence(
              eligibleInvites.slice(start, end).map((invite) => ({
                eventId: invite.event_id,
                event: { starts_at: invite.event_starts_at, ends_at: invite.event_ends_at },
                expiresAt: invite.expires_at!,
              })),
              now,
            ),
          ),
        ],
      },
    );
  }

  return { inviteRemindersQueued: dryRun ? preparedInvites.length : queuedCount, attendeeInvites, speakerInvites };
}
