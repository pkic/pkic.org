/**
 * The one presentation upload deadline: a proposal's own deadline (set only through the decision API)
 * overrides the event's presentation upload deadline, and with neither there is none. Every reader
 * resolves it through `assets/shared/presentation-deadline.ts` or the SQL forms here; parity is covered by tests.
 */
export { effectivePresentationDeadline, eventPresentationDeadline } from "../../../assets/shared/presentation-deadline";

/** SQL form of `eventPresentationDeadline` for an `events` alias; null for unset or malformed settings. */
export function eventPresentationDeadlineSql(event: string): string {
  const value = `json_extract(${event}.settings_json, '$.proposal.presentationDeadline')`;
  return `(CASE WHEN json_valid(${event}.settings_json)
      AND json_type(${event}.settings_json, '$.proposal.presentationDeadline') = 'text'
      AND strftime('%Y-%m-%dT%H:%M:%fZ', ${value}) = ${value}
    THEN ${value} END)`;
}

/** SQL form of `effectivePresentationDeadline` for `session_proposals` and `events` aliases. */
export function effectivePresentationDeadlineSql(proposal: string, event: string): string {
  return `COALESCE(NULLIF(${proposal}.presentation_deadline, ''), ${eventPresentationDeadlineSql(event)})`;
}

/**
 * Commit guard for a speaker upload: no effective deadline has passed at `?` (the commit instant).
 * `proposal` is the `session_proposals` table or alias being updated.
 */
export function presentationDeadlineOpenSql(proposal: string): string {
  return `NOT EXISTS (SELECT 1 FROM events e WHERE e.id = ${proposal}.event_id
    AND julianday(${effectivePresentationDeadlineSql(proposal, "e")}) < julianday(?))`;
}
