import {
  eventParticipationSchema,
  type EventParticipation,
} from "../../../../assets/shared/schemas/event-participation";
import { batchFirst, batchRows } from "../../db/pagination";
import { toBool } from "../../db/queries";
import { prepareEventProposalCall, type EventProposalCallRow } from "./proposal-call";
import { eventReadSelectionSql, type EventReadSelection } from "./read-selection";
import type { DatabaseLike } from "../../types";
import { firstReferralCodeForOwnerSql } from "../referral-code-projection";
import { personalPromotionSharePath } from "../../../../assets/shared/personal-promotion-image";
import { eventDayOptionAccessSql } from "../event-attendance-option-sql";
import { heldEventInvitationConditions, heldEventInvitationExistsSql } from "../held-event-invitation";
import { groupEventRegistrationAccessExistsSql } from "../registrations/authorization";
import { PRESENTATION_DUE_SQL } from "../proposal-presentation-due-sql";

/** Why the viewer may register where the event takes no open registrations: one held invitation or group access. */
const registrationAccessSql = `CASE
        WHEN ${heldEventInvitationExistsSql({
          inviteAlias: "access_invite",
          eventAlias: "e",
          userIdSql: "?",
          statuses: ["sent"],
          attendeeOnly: true,
        })} THEN 'invitation'
        WHEN ${groupEventRegistrationAccessExistsSql("e.id", "?")} THEN 'group'
      END`;

/** The viewer's open attendee invitation (at most one per event and address), so the portal can answer it: register, postpone or decline. */
const heldInvitationSql = `(SELECT json_object('id', held.id, 'remindersPausedUntil', held.reminders_paused_until)
        FROM invites held WHERE ${heldEventInvitationConditions({
          inviteAlias: "held",
          eventAlias: "e",
          userIdSql: "?",
          statuses: ["sent"],
          attendeeOnly: true,
        })}
        LIMIT 1)`;

export interface EventParticipationRow {
  id: string;
  registrationId: string | null;
  registrationStatus: string | null;
  calendarAvailable: number;
  referralCode?: string | null;
  registrationUpdatedAt?: string | null;
  proposalStates: string;
  speakerStates: string;
  proposals: number;
  speakerProposals: number;
  speakerSessions: number;
  presentationsDue: number;
  registrationAccess?: string | null;
  invitation?: string | null;
}

export function prepareEventParticipation(db: DatabaseLike, userId: string | null, selection: EventReadSelection) {
  const filter = eventReadSelectionSql("e.id", selection);
  return db
    .prepare(
      `${filter.withSql ? `WITH ${filter.withSql} ` : ""}SELECT e.id, r.id AS registrationId, r.status AS registrationStatus,
      CASE WHEN r.status='registered' AND EXISTS (
        SELECT 1 FROM registration_day_attendance rda JOIN event_days ed ON ed.id=rda.event_day_id
        WHERE rda.registration_id=r.id AND ed.event_id=e.id
          AND ${eventDayOptionAccessSql("ed", "rda.attendance_type")}<>'none'
          AND NOT EXISTS (SELECT 1 FROM event_day_waitlist_entries waiting
            WHERE waiting.registration_id=r.id AND waiting.event_day_id=ed.id
              AND waiting.status IN ('waiting','offered','expired'))
      ) THEN 1 ELSE 0 END AS calendarAvailable,
      CASE WHEN r.status='registered' THEN ${firstReferralCodeForOwnerSql("registration", "r.id", "r.event_id")} END AS referralCode,
      r.updated_at AS registrationUpdatedAt,
      (SELECT group_concat(DISTINCT p.status) FROM session_proposals p WHERE p.event_id = e.id AND p.deleted_at IS NULL AND p.proposer_user_id = ?) AS proposalStates,
      (SELECT group_concat(DISTINCT ps.status) FROM proposal_speakers ps JOIN session_proposals p ON p.id = ps.proposal_id AND p.deleted_at IS NULL WHERE p.event_id = e.id AND ps.user_id = ?) AS speakerStates,
      (SELECT COUNT(*) FROM session_proposals p WHERE p.event_id = e.id AND p.deleted_at IS NULL
        AND p.proposer_user_id = ?) AS proposals,
      (SELECT COUNT(*) FROM proposal_speakers ps JOIN session_proposals p
        ON p.id = ps.proposal_id AND p.deleted_at IS NULL WHERE p.event_id = e.id AND ps.user_id = ?) AS speakerProposals,
      (SELECT COUNT(*) FROM event_agenda_occurrence_speakers speaker JOIN event_agenda_occurrences occurrence ON occurrence.id=speaker.occurrence_id WHERE occurrence.event_id=e.id AND speaker.user_id=?) AS speakerSessions,
      (SELECT COUNT(*) FROM session_proposals sp WHERE sp.event_id = e.id AND sp.deleted_at IS NULL
        AND ${PRESENTATION_DUE_SQL}) AS presentationsDue,
      ${registrationAccessSql} AS registrationAccess,
      ${heldInvitationSql} AS invitation
      FROM events e LEFT JOIN registrations r ON r.event_id = e.id AND r.user_id = ?
      WHERE ${filter.sql}`,
    )
    .bind(
      ...(filter.withSql ? filter.bindings : []),
      userId,
      userId,
      userId,
      userId,
      userId,
      userId,
      userId,
      userId,
      userId,
      userId,
      ...(filter.withSql ? [] : filter.bindings),
    );
}

export function decodeEventParticipation(rows: EventParticipationRow[]) {
  const result = new Map<string, EventParticipation>();
  for (const row of rows)
    result.set(
      row.id,
      eventParticipationSchema.parse({
        ...row,
        calendarAvailable: toBool(row.calendarAvailable),
        promotion:
          row.referralCode && row.registrationUpdatedAt
            ? { sharePath: personalPromotionSharePath(row.referralCode), badgeVersion: row.registrationUpdatedAt }
            : null,
        proposalStates: row.proposalStates?.split(",") ?? [],
        speakerStates: row.speakerStates?.split(",") ?? [],
        invitation: row.invitation ? JSON.parse(row.invitation) : null,
      }),
    );
  return result;
}

export async function fetchEventParticipation(db: DatabaseLike, userId: string | null, eventIds: readonly string[]) {
  if (!userId || !eventIds.length) return new Map<string, EventParticipation>();
  return decodeEventParticipation(
    (await prepareEventParticipation(db, userId, eventIds).all<EventParticipationRow>()).results,
  );
}

/** The event page's independent participation and public proposal-call projections share one read batch. */
export async function readEventParticipationSummary(db: DatabaseLike, userId: string | null, eventId: string) {
  const proposalCall = prepareEventProposalCall(db, eventId);
  const results = await db.batch([
    proposalCall.statement,
    ...(userId ? [prepareEventParticipation(db, userId, [eventId])] : []),
  ]);
  return {
    proposalCall: proposalCall.decode(batchFirst<EventProposalCallRow>(results[0])),
    participation: userId
      ? decodeEventParticipation(batchRows<EventParticipationRow>(results[1])).get(eventId)
      : undefined,
  };
}
