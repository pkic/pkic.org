import { AppError } from "../../errors";
import type { DatabaseLike } from "../../types";
import { nowIso } from "../../utils/time";
import { getFormDefinitionByPlacement } from "../forms/read";
import { deriveFormSubmissionWindowState } from "../forms/submission-window";
import { answeredWithoutNames } from "../forms/without-names";

/** People are invited only to a survey of this event that they can answer when the email arrives. */
export async function requireSurveyForInvitation(
  db: DatabaseLike,
  eventId: string,
  placementId: string,
): Promise<void> {
  const form = await getFormDefinitionByPlacement(db, placementId, { forSubmission: true });
  if (!form?.placement || form.placement.contextRef !== eventId || !answeredWithoutNames(form.purpose, form.placement))
    throw new AppError(404, "SURVEY_NOT_FOUND", "This event has no such survey that accepts answers.");
  const { opensAt, closesAt } = form.placement;
  const state = deriveFormSubmissionWindowState({ opensAt, closesAt }, nowIso());
  if (state !== "open")
    throw new AppError(
      409,
      "SURVEY_NOT_OPEN",
      state === "closed"
        ? "The survey is closed. Set a later closing time before you invite people, or create a new survey if its results are already published."
        : "The survey is not open yet. Set an earlier opening time before you invite people.",
    );
}
