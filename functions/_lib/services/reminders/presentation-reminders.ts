import { buildEventEmailVariables } from "../../email/event-email-variables";
import { all } from "../../db/queries";
import { eventCommunicationSettingsSql } from "../events/communication-settings";
import { emailInstant, emailPlainText } from "../../email/plain-text";
import { speakerParticipationPageUrl } from "../frontend-links";
import {
  daysUntil,
  presentationReminderSubject,
  type DuePresentationRow,
  type EventRouteRow,
  type ReminderCandidatePreview,
} from "../reminders-support";
import { batchQueueEmailsAndUpdateState, prepareSpeakerReminderRecipientGuard } from "./shared";
import type { DatabaseLike } from "../../types";
import { proposalSpeakerProfileColumns, queuedSpeakerManageToken } from "../proposal-speakers";
import { eventSessionTypeRequiresPresentation } from "../event-presentation";
import { stringifyJson } from "../../utils/json";
import { prepareAuthorizationGuard, isAuthorizationGuardFailure } from "../../db/authorization-guard";
import { effectivePresentationDeadline } from "../../../../assets/shared/event-presentation-settings";
import { parseJsonSafe } from "../../utils/json";

export async function runPresentationReminders(
  db: DatabaseLike,
  params: {
    appBaseUrl: string;
    limit: number;
    maxPresentationReminders: number;
    windowEnd: string;
    cutoff: string;
    now: string;
    dryRun?: boolean;
  },
): Promise<{
  presentationRemindersQueued: number;
  presentationUploads: ReminderCandidatePreview[];
}> {
  const { appBaseUrl, limit, maxPresentationReminders, windowEnd, cutoff, now, dryRun } = params;

  const candidates =
    limit > 0
      ? await all<DuePresentationRow>(
          db,
          `SELECT
         ps.id AS speaker_id, ps.proposal_id, ps.user_id, ps.manage_link_secret,
         u.email, u.normalized_email,
         ${proposalSpeakerProfileColumns("u", "ps", "", ["firstName", "lastName"])},
         sp.title AS proposal_title, sp.event_id, sp.proposal_type,
         e.name AS event_name, e.slug AS event_slug,
         e.base_path AS event_base_path, e.starts_at AS event_starts_at, e.timezone AS event_timezone,
         ${eventCommunicationSettingsSql("e.settings_json")} AS event_settings_json,
         sp.presentation_deadline, ps.presentation_reminder_count AS reminder_count
       FROM proposal_speakers ps
       JOIN users u ON u.id = ps.user_id
       JOIN session_proposals sp ON sp.id = ps.proposal_id
       JOIN events e ON e.id = sp.event_id
       WHERE sp.status = 'accepted'
         AND NOT EXISTS (
           SELECT 1 FROM json_each(e.settings_json, '$.proposal.sessionTypes') configured
           WHERE CASE WHEN configured.type = 'object' THEN
             lower(json_extract(configured.value, '$.label')) = lower(sp.proposal_type)
             AND json_extract(configured.value, '$.requiresPresentation') = 0 ELSE 0 END
         )
         AND ps.status IN ('invited', 'confirmed')
         AND NOT EXISTS (
           SELECT 1
           FROM presentation_versions pv
           WHERE pv.proposal_id = sp.id
             AND pv.is_current = 1
             AND pv.deleted_at IS NULL
         )
         AND (e.starts_at > ? OR (e.starts_at IS NULL AND COALESCE(sp.presentation_deadline,
              json_extract(e.settings_json, '$.proposal.presentationDeadline')) > ?))
         AND COALESCE(sp.presentation_deadline, json_extract(e.settings_json, '$.proposal.presentationDeadline'), e.starts_at) <= ?
         AND ps.presentation_reminder_count < ?
         AND (ps.presentation_reminders_paused_until IS NULL OR ps.presentation_reminders_paused_until <= ?)
         AND COALESCE(ps.presentation_last_communication_at, sp.updated_at, ps.created_at) <= ?
       ORDER BY COALESCE(ps.presentation_last_communication_at, sp.updated_at, ps.created_at) ASC
       LIMIT ?`,
          [now, now, windowEnd, maxPresentationReminders, now, cutoff, limit],
        )
      : [];

  const duePresentation = candidates.filter((row) =>
    eventSessionTypeRequiresPresentation(row.event_settings_json, row.proposal_type),
  );

  const preparedRows = duePresentation.map((row) => {
    const event: EventRouteRow = {
      id: row.event_id,
      name: row.event_name,
      slug: row.event_slug,
      base_path: row.event_base_path,
      starts_at: row.event_starts_at,
      settings_json: row.event_settings_json,
    };
    const effectiveDeadline =
      effectivePresentationDeadline(row.presentation_deadline, parseJsonSafe(row.event_settings_json, {})) ??
      row.event_starts_at;
    const daysToDeadline = effectiveDeadline
      ? Date.parse(effectiveDeadline) < Date.parse(now)
        ? -1
        : daysUntil(effectiveDeadline, Date.parse(now))
      : null;
    const reminderNumber = Number(row.reminder_count ?? 0) + 1;
    const subject = presentationReminderSubject(event.name, reminderNumber, daysToDeadline);
    return { row, event, effectiveDeadline, daysToDeadline, reminderNumber, subject };
  });

  const presentationUploads: ReminderCandidatePreview[] = preparedRows.map(
    ({ row, event, effectiveDeadline, reminderNumber, subject }) => ({
      category: "presentation_upload_request",
      templateKey: "presentation_upload_request",
      eventName: event.name,
      eventSlug: event.slug,
      recipientEmail: row.email,
      recipientName: [row.first_name, row.last_name].filter(Boolean).join(" ") || null,
      proposalTitle: row.proposal_title,
      reminderNumber,
      dueAt: effectiveDeadline,
      subject,
    }),
  );

  if (!dryRun && duePresentation.length > 0) {
    const emailRows = await Promise.all(
      preparedRows.map(async ({ row, event, effectiveDeadline, daysToDeadline, reminderNumber, subject }) => {
        const speakerCapability = await queuedSpeakerManageToken(db, row.speaker_id, row.manage_link_secret);
        const uploadUrl = speakerParticipationPageUrl(appBaseUrl, event, row.proposal_id, row.user_id);
        return {
          eventId: row.event_id,
          recipientEmail: row.email,
          recipientUserId: row.user_id,
          templateKey: "presentation_upload_request",
          subject,
          capabilityLinkValues: [speakerCapability],
          data: {
            __speakerCapability: speakerCapability,
            ...buildEventEmailVariables(event, appBaseUrl),
            proposalId: row.proposal_id,
            speakerUserId: row.user_id,
            firstName: emailPlainText(row.first_name ?? ""),
            proposalTitle: emailPlainText(row.proposal_title),
            uploadUrl,
            deadline: effectiveDeadline ? emailInstant(effectiveDeadline, row.event_timezone) : "",
            isReminder: true,
            isOverdue: daysToDeadline !== null && daysToDeadline < 0,
            reminderCount: String(reminderNumber),
            daysUntilDeadline: daysToDeadline !== null ? String(daysToDeadline) : "",
            __resolvedSubject: subject,
          },
        };
      }),
    );

    const queuedCount = await batchQueueEmailsAndUpdateState(
      db,
      emailRows,
      duePresentation.map((row) =>
        db
          .prepare(
            `UPDATE proposal_speakers
           SET presentation_reminder_count = presentation_reminder_count + 1,
               presentation_last_communication_at = ?,
               presentation_reminders_paused_until = NULL
           WHERE id = ?`,
          )
          .bind(now, row.speaker_id),
      ),
      now,
      {
        isExpectedConflict: isAuthorizationGuardFailure,
        prepareSliceStatements: (start, end) => [
          prepareAuthorizationGuard(db, {
            sql: `SELECT 1 WHERE NOT EXISTS (
              SELECT 1 FROM json_each(?) candidate
              LEFT JOIN session_proposals sp ON sp.id = json_extract(candidate.value, '$.proposalId')
              LEFT JOIN events e ON e.id = sp.event_id
              WHERE sp.id IS NULL OR sp.status != 'accepted'
                OR sp.proposal_type IS NOT json_extract(candidate.value, '$.proposalType')
                OR ${eventCommunicationSettingsSql("e.settings_json")} IS NOT json_extract(candidate.value, '$.settingsJson')
            )`,
            bindings: [
              stringifyJson(
                duePresentation.slice(start, end).map((row) => ({
                  proposalId: row.proposal_id,
                  proposalType: row.proposal_type,
                  settingsJson: row.event_settings_json,
                })),
              ),
            ],
          }),
          prepareSpeakerReminderRecipientGuard(
            db,
            duePresentation.slice(start, end).map((row) => ({
              speakerId: row.speaker_id,
              userId: row.user_id,
              normalizedEmail: row.normalized_email,
            })),
          ),
        ],
      },
    );
    return { presentationRemindersQueued: queuedCount, presentationUploads };
  }

  return { presentationRemindersQueued: duePresentation.length, presentationUploads };
}
