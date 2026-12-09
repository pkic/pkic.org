import { deriveEventBasePath } from "../../../../assets/shared/event-flow-paths";
import {
  formFieldOptionValues,
  parseFormFieldOptions,
  parseFormFieldRules,
  type AttendanceAnswerMode,
} from "../../../../assets/shared/schemas/form-field-rules";
import type { EventSurveyResponse } from "../../../../assets/shared/schemas/event-surveys";
import { parseCapabilityToken, verifyCapabilityToken } from "../../auth/capability-token";
import { isStateGuardFailure, prepareStateGuard } from "../../db/authorization-guard";
import { batchFirst, batchRows } from "../../db/pagination";
import { AppError } from "../../errors";
import type { D1StatementResult, DatabaseLike } from "../../types";
import { hmacSha256Hex } from "../../utils/crypto";
import { parseJsonSafe } from "../../utils/json";
import { nowIso } from "../../utils/time";
import { eventDayOptionAccessSql, registrationDayHoldsOptionSql } from "../event-attendance-option-sql";
import {
  mapManagedFormFields,
  prepareFormDefinitionByPlacement,
  prepareFormOptionCatalogs,
  type ActiveFormDefinition,
  type FormFieldRow,
} from "../forms/read";
import {
  formSubmissionContextChangedError,
  isFormSubmissionContextConflict,
  prepareCreateFormSubmission,
  prepareUpdateFormSubmission,
} from "../forms/submission-command";
import { deriveFormSubmissionWindowState } from "../forms/submission-window";
import { validateCustomAnswersAgainstForm } from "../forms/validation";
import { answeredWithoutNames } from "../forms/without-names";
import { parseSurveyLinkResource } from "./link";

interface SurveyRegistrationRow {
  id: string;
  event_id: string;
  custom_answers_json: string | null;
  manage_link_secret: string | null;
  event_name: string;
  slug: string;
  base_path: string | null;
  starts_at: string | null;
}

type SurveyForm = ActiveFormDefinition & { placement: NonNullable<ActiveFormDefinition["placement"]> };

const ELIGIBLE_REGISTRATION = `registration.status = 'registered'
  AND EXISTS (SELECT 1 FROM users person WHERE person.id = registration.user_id AND person.pii_redacted_at IS NULL)`;

function surveyNotFound(): AppError {
  return new AppError(404, "SURVEY_NOT_FOUND", "This link does not open a survey. Use the link in your email.");
}

/**
 * The identity of one person's response: the same for every save, so they have
 * one, and computed with the signing secret, so the stored response does not
 * name them.
 */
function surveyResponseId(signingSecret: string, registrationId: string, placementId: string): Promise<string> {
  return hmacSha256Hex(signingSecret, `pkic-survey-response:v1\0${placementId}\0${registrationId}`);
}

/** Everything the link opens, in one read; the link is checked against the registration that read returned. */
async function openSurvey(db: DatabaseLike, signingSecret: string, token: string) {
  const link = parseCapabilityToken(token, "registration_survey");
  const resource = link && parseSurveyLinkResource(link.resourceId);
  if (!resource) throw surveyNotFound();
  const { registrationId, placementId } = resource;
  const responseId = await surveyResponseId(signingSecret, registrationId, placementId);
  const form = prepareFormDefinitionByPlacement(db, placementId, { forSubmission: true });
  // A registration question may take its choices from a catalog, such as the working groups.
  const registrationForm = `SELECT placement.form_id FROM registrations registration
    JOIN form_placements placement ON placement.id = registration.form_placement_id WHERE registration.id = ?`;
  const catalogs = prepareFormOptionCatalogs(db, registrationForm, [registrationId], {
    includeArchived: true,
    includeInactive: true,
  });
  const results: D1StatementResult[] = await db.batch([
    db
      .prepare(
        `SELECT registration.id, registration.event_id,
                registration.custom_answers_json, registration.manage_link_secret,
                event.name AS event_name, event.slug, event.base_path, event.starts_at
           FROM registrations registration JOIN events event ON event.id = registration.event_id
          WHERE registration.id = ? AND ${ELIGIBLE_REGISTRATION}`,
      )
      .bind(registrationId),
    db
      .prepare(
        `SELECT ${eventDayOptionAccessSql("day", "attendance.attendance_type")} AS access,
                ${registrationDayHoldsOptionSql("attendance", "strftime('%Y-%m-%dT%H:%M:%fZ','now')")} AS holds
           FROM registration_day_attendance attendance JOIN event_days day ON day.id = attendance.event_day_id
          WHERE attendance.registration_id = ?`,
      )
      .bind(registrationId),
    db
      .prepare(
        `SELECT field.id, field.key, field.label, field.field_type, field.required, field.options_json,
                field.option_source, field.validation_json, field.sort_order, field.created_at, field.updated_at,
                field.archived_at
           FROM registrations registration
           JOIN form_placements placement ON placement.id = registration.form_placement_id
           JOIN form_fields field ON field.form_id = placement.form_id
          WHERE registration.id = ? AND (field.options_json IS NOT NULL OR field.option_source IS NOT NULL)`,
      )
      .bind(registrationId),
    db
      .prepare(
        `SELECT response.id, field.key, answer.data_json
           FROM form_submissions response
           LEFT JOIN form_submission_answers answer ON answer.submission_id = response.id
           LEFT JOIN form_fields field ON field.id = answer.field_id
          WHERE response.id = ? AND response.placement_id = ?`,
      )
      .bind(responseId, placementId),
    ...catalogs.statements,
    ...form.statements,
  ]);
  const formResults = results.slice(4 + catalogs.statements.length);
  const registration = batchFirst<SurveyRegistrationRow>(results[0]);
  if (!registration?.manage_link_secret) throw surveyNotFound();
  const verified = await verifyCapabilityToken({
    signingSecret,
    linkSecret: registration.manage_link_secret,
    purpose: "registration_survey",
    token,
  });
  if (!verified.ok) {
    if (verified.reason === "expired") throw new AppError(410, "SURVEY_LINK_EXPIRED", "This survey link has expired.");
    throw surveyNotFound();
  }
  const definition = form.decode(formResults);
  if (
    !definition?.placement ||
    !answeredWithoutNames(definition.purpose, definition.placement) ||
    definition.placement.contextRef !== registration.event_id
  )
    throw surveyNotFound();
  return {
    registration,
    responseId,
    form: definition as SurveyForm,
    days: batchRows<{ access: string; holds: number }>(results[1]),
    registrationFields: mapManagedFormFields(
      batchRows<FormFieldRow>(results[2]),
      catalogs.decode(results.slice(4, 4 + catalogs.statements.length)),
    ),
    saved: batchRows<{ id: string; key: string | null; data_json: string | null }>(results[3]),
  };
}

type OpenedSurvey = Awaited<ReturnType<typeof openSurvey>>;

/** How the registration says the person attended; null when it does not say. */
function registeredAttendance({ days }: OpenedSurvey): AttendanceAnswerMode | null {
  const modes = new Set(days.filter((day) => day.holds === 1).map((day) => day.access));
  if (modes.has("physical")) return modes.has("remote") ? "both" : "inPerson";
  if (modes.has("remote")) return "virtual";
  return modes.has("none") ? "recordings" : null;
}

/** What the registration already answers, and which choices it puts first. */
function fromRegistration(opened: OpenedSurvey): Pick<EventSurveyResponse, "answers" | "firstOptions"> {
  const given = parseJsonSafe<Record<string, unknown>>(opened.registration.custom_answers_json, {}) ?? {};
  const mode = registeredAttendance(opened);
  const answers: Record<string, unknown> = {};
  const firstOptions: Record<string, string[]> = {};
  for (const field of opened.form.fields) {
    const rules = parseFormFieldRules(field.validation);
    const offered = formFieldOptionValues(field.options);
    const attended = mode ? rules.attendanceAnswers?.[mode] : undefined;
    if (attended && offered.includes(attended)) answers[field.key] = attended;
    if (!rules.registrationField) continue;
    const source = opened.registrationFields.find((candidate) => candidate.key === rules.registrationField);
    const labels = new Map(parseFormFieldOptions(source?.options).map((option) => [option.value, option.label]));
    const chosen = [given[rules.registrationField] ?? []].flat().map(String);
    const own = chosen.map((value) => [value, labels.get(value)].find((word) => word && offered.includes(word)));
    const first = own.filter((value): value is string => value !== undefined);
    if (first.length) firstOptions[field.key] = [...new Set(first)];
  }
  return { answers, firstOptions };
}

export async function readEventSurvey(
  db: DatabaseLike,
  signingSecret: string,
  token: string,
): Promise<EventSurveyResponse> {
  const opened = await openSurvey(db, signingSecret, token);
  const { registration, form, saved } = opened;
  const suggested = fromRegistration(opened);
  const { opensAt, closesAt } = form.placement;
  return {
    event: { name: registration.event_name, path: deriveEventBasePath(registration) },
    survey: { title: form.title, description: form.description, fields: form.fields },
    window: { state: deriveFormSubmissionWindowState({ opensAt, closesAt }, nowIso()), opensAt, closesAt },
    answered: saved.length > 0,
    answers: saved.length
      ? Object.fromEntries(saved.flatMap((row) => (row.key ? [[row.key, parseJsonSafe(row.data_json, null)]] : [])))
      : suggested.answers,
    firstOptions: suggested.firstOptions,
  };
}

/**
 * Saves the person's one response. Neither the response nor the audit trail
 * records who they are, so this write deliberately has no audit entry.
 */
export async function saveEventSurveyAnswers(
  db: DatabaseLike,
  signingSecret: string,
  token: string,
  input: Record<string, unknown>,
): Promise<void> {
  const { registration, form, responseId, saved } = await openSurvey(db, signingSecret, token);
  const answers = validateCustomAnswersAgainstForm(form, { customAnswers: input, errorStatus: 422 });
  const at = nowIso();
  const statements = saved.length
    ? prepareUpdateFormSubmission(
        db,
        form,
        responseId,
        Object.fromEntries(form.fields.map((field) => [field.key, answers[field.key]])),
        at,
      )
    : prepareCreateFormSubmission(
        db,
        form,
        {
          id: responseId,
          submittedByUserId: null,
          contextType: form.purpose === "feedback" ? "feedback" : "survey",
          contextRef: registration.event_id,
        },
        answers,
        at,
      ).statements;
  try {
    await db.batch([
      prepareStateGuard(db, {
        sql: `SELECT 1 FROM registrations registration
               WHERE registration.id = ? AND registration.manage_link_secret = ? AND ${ELIGIBLE_REGISTRATION}`,
        bindings: [registration.id, registration.manage_link_secret],
      }),
      ...statements,
    ]);
  } catch (error) {
    if (isStateGuardFailure(error)) throw surveyNotFound();
    if (isFormSubmissionContextConflict(error)) throw formSubmissionContextChangedError();
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed: form_submissions.id"))
      throw new AppError(
        409,
        "SURVEY_ALREADY_SAVED",
        "Your answers were just saved from another window. Reload and retry.",
      );
    throw error;
  }
}
