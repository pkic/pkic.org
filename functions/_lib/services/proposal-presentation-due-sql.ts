/**
 * SQL for a speaker's presentation duty on a proposal, shared by the caller's proposals feed and the
 * event participation summary. Expressions use the aliases `sp` (session_proposals) and `e` (events);
 * each `?` is the caller's user ID.
 */
import { lateSpeakerResponseAwaitingReviewSql } from "../../../assets/shared/proposal-speaker-acceptance";
import { effectiveProposalSpeakerInviteExpirySql, inactiveEffectiveInviteExpirySql } from "../invite-validity";
import { proposalRequiresPresentationSql } from "./event-presentation";
import { speakerInvitedAddressOwnedSql } from "./proposal-speaker-invited-address";
import { effectivePresentationDeadlineSql } from "./presentation-deadline";

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

/** Normalizes a stored instant, including legacy `YYYY-MM-DD HH:MM:SS` values, before it is compared. */
function normalizedInstantSql(value: string): string {
  return `strftime('%Y-%m-%dT%H:%M:%fZ', ${value})`;
}

/** The caller's speaker row on this proposal, as `duty`: one binding. */
const CALLER_SPEAKER_SQL = `proposal_speakers duty WHERE duty.proposal_id = sp.id AND duty.user_id = ?
    AND duty.status <> 'declined' AND ${speakerInvitedAddressOwnedSql("duty")}`;

const AWAITING_REVIEW_SQL = lateSpeakerResponseAwaitingReviewSql("duty");

/** The same expiry the speaker's proposal page refuses with SPEAKER_INVITATION_EXPIRED. */
const INVITATION_EXPIRED_SQL = `(duty.status IN ('invited', 'pending') AND (${inactiveEffectiveInviteExpirySql(
  effectiveProposalSpeakerInviteExpirySql("duty", "e"),
  NOW_SQL,
)}))`;

/** The caller still speaks on this accepted proposal through an address they own. One binding. */
export const PRESENTATION_LISTED_SQL = `sp.status = 'accepted' AND EXISTS (SELECT 1 FROM ${CALLER_SPEAKER_SQL})`;

/** Where the caller stands as a speaker on a listed proposal: the next step depends on it. One binding. */
export const PRESENTATION_SPEAKER_STANDING_SQL = `(SELECT CASE
    WHEN ${AWAITING_REVIEW_SQL} THEN 'awaiting_review'
    WHEN ${INVITATION_EXPIRED_SQL} THEN 'invitation_expired'
    WHEN duty.status = 'confirmed' THEN 'confirmed'
    ELSE 'unconfirmed' END
  FROM ${CALLER_SPEAKER_SQL})`;

export const PRESENTATION_REQUIRED_SQL = proposalRequiresPresentationSql("sp", "e");

/** Reminders count down to the same instant: the effective upload deadline, or the event start. */
export const PRESENTATION_DUE_AT_SQL = `COALESCE(${effectivePresentationDeadlineSql("sp", "e")}, e.starts_at)`;

/** Uploads are refused once the effective deadline has passed; the event start alone does not close them. */
export const PRESENTATION_UPLOAD_CLOSED_SQL = `(${effectivePresentationDeadlineSql("sp", "e")} IS NOT NULL
  AND ${normalizedInstantSql(effectivePresentationDeadlineSql("sp", "e"))} <= ${NOW_SQL})`;

export const CURRENT_PRESENTATION_SQL =
  "presentation_versions pv WHERE pv.proposal_id = sp.id AND pv.is_current = 1 AND pv.deleted_at IS NULL";

/** The latest review outcome of the current presentation version, or null before any review. */
export const PRESENTATION_REVIEW_STATUS_SQL = `(SELECT review.status FROM presentation_version_reviews review
    JOIN ${CURRENT_PRESENTATION_SQL} AND pv.id = review.version_id
    ORDER BY review.reviewed_at DESC, review.id DESC LIMIT 1)`;

/**
 * A required presentation is missing, not yet past due, and the caller can act on it: they are not
 * waiting for an organizer's review of a late response and their invitation has not expired. One binding.
 */
export const PRESENTATION_DUE_SQL = `sp.status = 'accepted' AND EXISTS (
    SELECT 1 FROM ${CALLER_SPEAKER_SQL} AND NOT ${AWAITING_REVIEW_SQL} AND NOT ${INVITATION_EXPIRED_SQL})
  AND ${PRESENTATION_REQUIRED_SQL}
  AND NOT EXISTS (SELECT 1 FROM ${CURRENT_PRESENTATION_SQL})
  AND (${PRESENTATION_DUE_AT_SQL} IS NULL OR ${normalizedInstantSql(PRESENTATION_DUE_AT_SQL)} > ${NOW_SQL})`;
