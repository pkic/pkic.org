/**
 * SQL for a speaker's presentation duty on a proposal, shared by the caller's proposals feed and the
 * event participation summary. Expressions use the aliases `sp` (session_proposals) and `e` (events);
 * each `?` is the caller's user ID.
 */
import { proposalRequiresPresentationSql } from "./event-presentation";
import { speakerInvitedAddressOwnedSql } from "./proposal-speaker-invited-address";

/** The caller still speaks on this accepted proposal through an address they own. One binding. */
export const PRESENTATION_LISTED_SQL = `sp.status = 'accepted' AND EXISTS (
  SELECT 1 FROM proposal_speakers duty WHERE duty.proposal_id = sp.id AND duty.user_id = ?
    AND duty.status <> 'declined' AND ${speakerInvitedAddressOwnedSql("duty")})`;

export const PRESENTATION_REQUIRED_SQL = proposalRequiresPresentationSql("sp", "e");

/** Reminders count down to the same instant: the proposal's deadline, or the event start. */
export const PRESENTATION_DUE_AT_SQL = "COALESCE(sp.presentation_deadline, e.starts_at)";

export const CURRENT_PRESENTATION_SQL =
  "presentation_versions pv WHERE pv.proposal_id = sp.id AND pv.is_current = 1 AND pv.deleted_at IS NULL";

/**
 * A required presentation is missing and not yet past due. Legacy `YYYY-MM-DD HH:MM:SS` values are
 * normalized before the comparison, so they are not read as earlier than they are. One binding.
 */
export const PRESENTATION_DUE_SQL = `${PRESENTATION_LISTED_SQL} AND ${PRESENTATION_REQUIRED_SQL}
  AND NOT EXISTS (SELECT 1 FROM ${CURRENT_PRESENTATION_SQL})
  AND (${PRESENTATION_DUE_AT_SQL} IS NULL
    OR strftime('%Y-%m-%dT%H:%M:%fZ', ${PRESENTATION_DUE_AT_SQL}) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;
