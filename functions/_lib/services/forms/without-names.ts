import type { FormPlacement } from "../../../../assets/shared/schemas/forms";
import { MINIMUM_RESULT_GROUP } from "../../../../assets/shared/schemas/form-management";
import { prepareStateGuard } from "../../db/authorization-guard";
import { AppError } from "../../errors";
import type { DatabaseLike, StatementLike } from "../../types";
import { nowIso } from "../../utils/time";

/**
 * Whether a form's answers are kept without the respondent's name.
 *
 * A survey an event places for its attendees promises that organizers see
 * totals and comments, never who gave an answer. The promise belongs to the
 * response set, so every reader asks here rather than the screen that shows it.
 */
export function answeredWithoutNames(
  purpose: string,
  placement: Pick<FormPlacement, "contextType" | "ownerGroupId"> | null,
): boolean {
  return (
    (purpose === "survey" || purpose === "feedback") &&
    placement?.contextType === "event" &&
    placement.ownerGroupId === null
  );
}

/**
 * Results of such a survey are published when its closing time passes, and not by switching it off.
 * A reader passes the time it started reading, so a snapshot taken before the close is never shown.
 */
export function resultsPublished(placement: Pick<FormPlacement, "closesAt"> | null, at = nowIso()): boolean {
  return Boolean(placement?.closesAt) && Date.parse(placement!.closesAt!) <= Date.parse(at);
}

/**
 * Holds while the form has no published results without names. Opening the
 * survey again, or changing what was asked, would give a second set of results
 * whose difference from the first can be one person's answers.
 */
const PUBLISHED_RESULTS = `SELECT 1 FROM form_placements placement JOIN forms form ON form.id = placement.form_id
   WHERE placement.form_id = ? AND form.purpose IN ('survey', 'feedback')
     AND placement.context_type = 'event' AND placement.owner_group_id IS NULL
     AND placement.closes_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now')
     AND (SELECT COUNT(*) FROM form_submissions response
           WHERE response.form_id = placement.form_id AND response.placement_id = placement.id) >= ?`;

export function prepareUnpublishedResultsGuard(db: DatabaseLike, formId: string): StatementLike {
  return prepareStateGuard(db, {
    sql: `SELECT 1 WHERE NOT EXISTS (${PUBLISHED_RESULTS})`,
    bindings: [formId, MINIMUM_RESULT_GROUP],
  });
}

/** Whether that guard holds now; read after a refused write, to say which of its guards refused it. */
export async function hasPublishedResults(db: DatabaseLike, formId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT EXISTS (${PUBLISHED_RESULTS}) AS published`)
    .bind(formId, MINIMUM_RESULT_GROUP)
    .first<{ published: number }>();
  return Boolean(row?.published);
}

export function publishedResultsError(): AppError {
  return new AppError(
    409,
    "SURVEY_RESULTS_PUBLISHED",
    "This survey has closed and its results are published, so it cannot be opened again or changed. Create a new survey instead.",
  );
}

export function responsesWithoutNamesError(): AppError {
  return new AppError(
    403,
    "FORM_RESPONSES_WITHOUT_NAMES",
    "This survey shows totals and comments only. Single responses are not available.",
  );
}
