/** The attendee survey, drawn by its page module once the personal link is read. */
export function EventSurvey() {
  return (
    <div class="event-flow pk" data-event-survey data-api-base="/api/v1" data-module="event-flows/survey-page">
      <p class="pk-muted pk-small">Loading the survey…</p>
    </div>
  );
}
