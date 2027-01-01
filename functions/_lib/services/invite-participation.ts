import { emailAccountIdsSql } from "../auth/email-sign-in-policy";
import { PROPOSAL_INACTIVE_STATUS_SQL_LIST } from "./proposal-status-policy";

/** Participation follows account ownership, including unverified reservations; this grants no access. */
export function inviteeParticipatesSql(type: "attendee" | "speaker", eventId: string, email: string): string {
  const participation =
    type === "attendee"
      ? `SELECT 1 FROM registrations r WHERE r.user_id=u.id AND r.event_id=${eventId} AND r.status<>'cancelled'`
      : `SELECT 1 FROM proposal_speakers ps JOIN session_proposals sp ON sp.id=ps.proposal_id
       WHERE ps.user_id=u.id AND sp.event_id=${eventId}
         AND sp.status NOT IN (${PROPOSAL_INACTIVE_STATUS_SQL_LIST}) AND ps.status<>'declined'`;
  return `EXISTS (SELECT 1 FROM users u WHERE u.id IN (${emailAccountIdsSql(email)})
    AND EXISTS (${participation}))`;
}
