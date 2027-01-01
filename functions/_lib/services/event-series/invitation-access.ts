/**
 * Who an invitation-only meeting lets in.
 *
 * `current_event_occurrence_subject_eligibility` says who could attend a date: group, registration, and guest
 * policy. An invitation-only meeting also needs a `meeting_invitations` row, for that date or (with an empty
 * `occurrence_id`) for every date. Every reader of the view that admits a person composes this predicate.
 * Guests carry their own invitation, so a null user passes.
 *
 * Arguments are trusted SQL expressions, never request values.
 */
export function invitedSubjectSql(occurrenceId: string, userId: string): string {
  return `(${userId} IS NULL OR NOT EXISTS (
    SELECT 1 FROM event_occurrences gated
      JOIN event_series gated_series ON gated_series.id = gated.series_id
      JOIN events gated_event ON gated_event.id = gated_series.event_id
     WHERE gated.id = ${occurrenceId} AND gated_event.registration_mode = 'invitation_only'
       AND NOT EXISTS (
         SELECT 1 FROM meeting_invitations invitation
          WHERE invitation.series_id = gated.series_id AND invitation.user_id = ${userId}
            AND invitation.occurrence_id IN ('', gated.id)
       )
  ))`;
}

/** A calendar of every date needs an invitation to every date. Composes with the `event` and `series` aliases. */
export function invitedToSeriesSql(userId: string): string {
  return `(event.registration_mode != 'invitation_only' OR EXISTS (
    SELECT 1 FROM meeting_invitations invitation
     WHERE invitation.series_id = series.id AND invitation.user_id = ${userId} AND invitation.occurrence_id = ''
  ))`;
}
