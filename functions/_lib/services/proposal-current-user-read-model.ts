/**
 * Identity-first, READ-ONLY participation feed: every proposal the caller
 * submitted or is a listed speaker on (see IMPLEMENTATION_TRACKER.md section
 * 13). Mirrors the shape of `event-series/member-read-model.ts`'s
 * `listUpcomingMeetingsForMember`.
 *
 * CRITICAL BOUNDARY: never select `manage_token_hash` (session_proposals) or
 * `manage_token_hash` (proposal_speakers) here, or any other capability
 * field — see the schema file's header comment. This projection has no
 * write path.
 *
 * Both `session_proposals.proposer_user_id` and `proposal_speakers.user_id`
 * are `NOT NULL` — proposal submission always finds-or-creates a user row
 * before writing either (see `proposal-submission.ts`) — and
 * `users.normalized_email` is globally unique, so (as with `registrations`)
 * there is no email-fallback branch to write; user-id matching is complete.
 *
 * Gap: there is no index on `session_proposals.proposer_user_id`. The
 * `proposer_user_id = ?` branch is a plain table scan (confirmed by EXPLAIN
 * QUERY PLAN: `SCAN sp`); the closest existing access path is the
 * `UNIQUE(proposal_id, user_id)` auto-index on `proposal_speakers`, which the
 * `EXISTS` branch's correlated subquery uses (`SEARCH ps USING
 * INDEX sqlite_autoindex_proposal_speakers_2`). That branch also covers the
 * common case, since submitting a proposal always adds the proposer as a
 * `proposal_speakers` row too. Flagging rather than adding a migration per
 * repository policy.
 */
import {
  currentUserProposalSchema,
  type CurrentUserProposal,
  type CurrentUserProposalsListQuery,
} from "../../../assets/shared/schemas/current-user-proposals";
import type { OffsetPageQuery } from "../db/pagination";
import { buildD1TextSearchFilter } from "../db/search";
import { resolveMappedOrderBy } from "../db/sort";
import { queryPage } from "../db/pagination";
import type { DatabaseLike } from "../types";
import { persistedUtcInstant } from "../utils/time";
import { speakerInvitedAddressOwnedSql } from "./proposal-speaker-invited-address";
import { proposalRequiresPresentationSql } from "./event-presentation";

interface CurrentUserProposalRow {
  id: string;
  title: string;
  status: string;
  updated_at: string;
  event_id: string;
  event_slug: string;
  event_name: string;
  role: "submitter" | "speaker";
  speaker_status: string | null;
  presentation_listed: number;
  presentation_required: number;
  presentation_due_at: string | null;
  presentation_uploaded_at: string | null;
}

function toCurrentUserProposal(row: CurrentUserProposalRow): CurrentUserProposal {
  return currentUserProposalSchema.parse({
    id: row.id,
    event: { id: row.event_id, slug: row.event_slug, name: row.event_name },
    title: row.title,
    status: row.status,
    role: row.role,
    speakerStatus: row.speaker_status,
    presentation: row.presentation_listed
      ? {
          required: row.presentation_required === 1,
          dueAt: persistedUtcInstant(row.presentation_due_at),
          uploadedAt: persistedUtcInstant(row.presentation_uploaded_at),
        }
      : null,
    updatedAt: persistedUtcInstant(row.updated_at),
  });
}

/** The caller still speaks on this accepted proposal: one binding, the caller's user ID. */
const PRESENTATION_LISTED_SQL = `sp.status = 'accepted' AND EXISTS (
  SELECT 1 FROM proposal_speakers ps WHERE ps.proposal_id = sp.id AND ps.user_id = ? AND ps.status <> 'declined')`;
const PRESENTATION_REQUIRED_SQL = proposalRequiresPresentationSql("sp", "e");
/** Reminders count down to the same instant: the proposal's deadline, or the event start. */
const PRESENTATION_DUE_AT_SQL = "COALESCE(sp.presentation_deadline, e.starts_at)";
const CURRENT_PRESENTATION_SQL =
  "presentation_versions pv WHERE pv.proposal_id = sp.id AND pv.is_current = 1 AND pv.deleted_at IS NULL";
const PRESENTATION_DUE_FILTER_SQL = `${PRESENTATION_LISTED_SQL} AND ${PRESENTATION_REQUIRED_SQL}
  AND NOT EXISTS (SELECT 1 FROM ${CURRENT_PRESENTATION_SQL})
  AND (${PRESENTATION_DUE_AT_SQL} IS NULL OR ${PRESENTATION_DUE_AT_SQL} > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

/** Canonical page/count query, also used by the D1 EXPLAIN plan regression test. */
export function buildCurrentUserProposalsPageQuery(
  userId: string,
  query: CurrentUserProposalsListQuery,
): OffsetPageQuery {
  const search = query.q ? buildD1TextSearchFilter(query.q, ["sp.title", "sp.status", "e.name"]) : null;
  return {
    sql: `SELECT sp.id AS id, sp.title AS title, sp.status AS status, sp.updated_at AS updated_at,
            e.id AS event_id, e.slug AS event_slug, e.name AS event_name,
            CASE WHEN sp.proposer_user_id = ? THEN 'submitter' ELSE 'speaker' END AS role,
            (SELECT ps.status FROM proposal_speakers ps WHERE ps.proposal_id = sp.id AND ps.user_id = ?) AS speaker_status,
            CASE WHEN ${PRESENTATION_LISTED_SQL} THEN 1 ELSE 0 END AS presentation_listed,
            CASE WHEN ${PRESENTATION_REQUIRED_SQL} THEN 1 ELSE 0 END AS presentation_required,
            ${PRESENTATION_DUE_AT_SQL} AS presentation_due_at,
            (SELECT pv.uploaded_at FROM ${CURRENT_PRESENTATION_SQL}) AS presentation_uploaded_at
          FROM session_proposals sp
          JOIN events e ON e.id = sp.event_id
          WHERE sp.deleted_at IS NULL AND (? IS NULL OR sp.event_id = ?) AND (sp.proposer_user_id = ?
             OR EXISTS (
                  SELECT 1 FROM proposal_speakers ps
                   WHERE ps.proposal_id = sp.id AND ps.user_id = ? AND ${speakerInvitedAddressOwnedSql("ps")}
                )) ${query.presentationDue ? `AND ${PRESENTATION_DUE_FILTER_SQL}` : ""}
            ${search ? `AND ${search.sql}` : ""}`,
    bindings: [
      userId,
      userId,
      userId,
      query.eventId ?? null,
      query.eventId ?? null,
      userId,
      userId,
      ...(query.presentationDue ? [userId] : []),
      ...(search?.bindings ?? []),
    ],
    orderBy: resolveMappedOrderBy(
      query.sort,
      {
        title: "sp.title COLLATE NOCASE",
        status: "sp.status",
        updated_at: "strftime('%Y-%m-%dT%H:%M:%fZ', sp.updated_at)",
      },
      "strftime('%Y-%m-%dT%H:%M:%fZ', sp.updated_at) DESC",
      "sp.id ASC",
    ),
    limit: query.limit,
    offset: query.offset,
  };
}

export async function listCurrentUserProposals(
  db: DatabaseLike,
  userId: string,
  query: CurrentUserProposalsListQuery,
): Promise<{ proposals: CurrentUserProposal[]; total: number }> {
  const { rows, total } = await queryPage<CurrentUserProposalRow>(
    db,
    buildCurrentUserProposalsPageQuery(userId, query),
  );
  return { proposals: rows.map(toCurrentUserProposal), total };
}
