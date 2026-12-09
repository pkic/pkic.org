/**
 * The results of a survey answered without names: totals, totals per way of
 * attending, and comments. No query here returns one person's answers together.
 *
 * Totals about fewer people than the minimum are left out, and so is a total
 * that would give such a group away by subtracting it from the whole. Nothing but
 * the number of responses is shown before the survey has closed for good, so one
 * response is never the difference between two looks at the results.
 */
import { formFieldStatEntries } from "../../../../assets/shared/form-field-statistics";
import { parseFormFieldOptions, parseFormFieldRules } from "../../../../assets/shared/schemas/form-field-rules";
import {
  MINIMUM_RESULT_GROUP,
  type FormComment,
  type FormSubmissionStat,
  type formSubmissionStatsResponseSchema,
} from "../../../../assets/shared/schemas/form-management";
import type { z } from "zod";
import { batchFirst, batchRows, queryPage } from "../../db/pagination";
import { AppError } from "../../errors";
import { resultsPublished } from "../forms/without-names";
import { nowIso } from "../../utils/time";
import type { D1StatementResult, DatabaseLike } from "../../types";
import { mapManagedFormFields, prepareFormOptionCatalogs, type FormFieldRow } from "../forms/read";
import { nativeAnswerJson } from "./answer-query";
import { resolveFormSubmissionPopulation, type FormSubmissionPopulation } from "./population-query";
import type { FormSubmissionFilters } from "./types";

type ResultField = ReturnType<typeof mapManagedFormFields>[number];
type StatsResponse = z.infer<typeof formSubmissionStatsResponseSchema>;
export type ResultsWithoutNames = Pick<StatsResponse, "total" | "stats"> & {
  withoutNames: NonNullable<StatsResponse["withoutNames"]>;
  fields: ResultField[];
};

interface CountRow {
  part: string;
  field_key: string;
  label: string;
  count: number;
}

type AnsweredForm = Pick<FormSubmissionPopulation, "form" | "placement">;

const RESPONSES = `responses AS (
  SELECT fs.id FROM form_submissions fs INDEXED BY idx_form_submissions_placement_status
   WHERE fs.placement_id = ? AND fs.status = 'submitted' AND fs.form_id = ?
)`;

/**
 * The two sides results are split by. Every response is on one of them, so a few
 * people who attended both ways or watched recordings do not hide a side.
 */
/** The most answers of one question counted per side, as the statistics of a form answered by name. */
const MAX_ENTRIES_PER_FIELD = 50;

const SIDES = [
  { label: "In person or both", modes: ["inPerson", "both"] },
  { label: "Virtual, recordings or not stated", modes: null },
] as const;

function requirePublished({ placement }: AnsweredForm): void {
  if (!resultsPublished(placement))
    throw new AppError(409, "SURVEY_RESULTS_NOT_PUBLISHED", "Results are available once the survey has closed.");
}

/** A narrowing that picks people out would undo the minimum, so none is accepted. */
export function refuseNarrowedResults(params: FormSubmissionFilters): void {
  if (
    params.q ||
    params.status ||
    params.answerField ||
    params.answerValue ||
    params.attendanceType ||
    params.responseId
  )
    throw new AppError(
      400,
      "FORM_RESULTS_NOT_FILTERABLE",
      "Results of a survey answered without names cannot be filtered.",
    );
}

/** A question whose answers are counted; any other answer is a person's own words. */
function isCounted(field: ResultField): boolean {
  if (parseFormFieldRules(field.validation).allowCustom) return false;
  return ["boolean", "number", "select", "multi_select"].includes(field.fieldType);
}

/**
 * The parts of one total that may be shown. A part below the minimum is hidden,
 * and then enough of the others that what is left unexplained by the visible
 * parts is again at least the minimum.
 */
export function disclosableParts(counts: ReadonlyMap<string, number>, minimum = MINIMUM_RESULT_GROUP): Set<string> {
  const parts = [...counts].filter(([, count]) => count > 0).sort((a, b) => a[1] - b[1]);
  let hidden = 0;
  const shown = parts.filter(([, count]) => {
    if (count >= minimum && (hidden === 0 || hidden >= minimum)) return true;
    hidden += count;
    return false;
  });
  return new Set(shown.map(([part]) => part));
}

function sum(values: Iterable<number>): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

function fieldStat(
  field: ResultField,
  totalAnswers: number,
  rows: readonly CountRow[],
  shown: boolean,
): FormSubmissionStat {
  const labels = new Map(parseFormFieldOptions(field.options).map((option) => [option.value, option.label]));
  const counts = new Map<string, number>();
  for (const row of rows) {
    const label = labels.get(row.label) ?? row.label;
    counts.set(label, (counts.get(label) ?? 0) + Number(row.count));
  }
  const entries = shown ? formFieldStatEntries([...counts]) : [];
  return { fieldKey: field.key, totalAnswers, uniqueAnswers: entries.length, entries };
}

export async function readResultsWithoutNames(
  db: DatabaseLike,
  population: AnsweredForm,
): Promise<ResultsWithoutNames> {
  const formId = population.form.id;
  const placementId = population.placement?.id ?? null;
  // Decided before reading: a response accepted while the read ran is in a later look only once the survey has closed.
  const published = resultsPublished(population.placement, nowIso());
  const catalogs = prepareFormOptionCatalogs(db, "?", [formId], { includeArchived: true, includeInactive: true });
  // Only counted questions are expanded; the others contribute how many people answered, never a word.
  const answers = `WITH ${RESPONSES},
    attendance_field AS (
      SELECT id FROM form_fields
       WHERE form_id = ? AND json_valid(validation_json) AND json_extract(validation_json, '$.attendanceAnswers') IS NOT NULL
       ORDER BY archived_at IS NOT NULL, sort_order, key LIMIT 1
    ),
    parts AS (
      SELECT r.id, COALESCE((SELECT json_extract(${nativeAnswerJson("a.data_json")}, '$')
        FROM form_submission_answers a
       WHERE a.submission_id = r.id AND a.field_id = (SELECT id FROM attendance_field)), '') AS part
      FROM responses r
    ),
    answers AS (
      SELECT p.id, p.part, ff.key AS field_key, ff.field_type, ${nativeAnswerJson("a.data_json")} AS data_json
      FROM parts p
      JOIN form_submission_answers a ON a.submission_id = p.id
      JOIN form_fields ff ON ff.id = a.field_id
    )`;
  const bindings = [placementId, formId, formId];
  const results: D1StatementResult[] = await db.batch([
    db
      .prepare(
        `SELECT id, key, label, field_type, required, options_json, option_source, validation_json, sort_order,
                created_at, updated_at, archived_at
           FROM form_fields WHERE form_id = ? ORDER BY sort_order ASC, key ASC`,
      )
      .bind(formId),
    db.prepare(`WITH ${RESPONSES} SELECT COUNT(*) AS total FROM responses`).bind(placementId, formId),
    db
      .prepare(
        `${answers} SELECT part, field_key, '' AS label, COUNT(DISTINCT id) AS count
           FROM answers WHERE data_json NOT IN ('null', '""', '[]') GROUP BY part, field_key`,
      )
      .bind(...bindings),
    db
      .prepare(
        `${answers}, counted AS (
           SELECT part, field_key,
             CASE value.type WHEN 'true' THEN 'Yes' WHEN 'false' THEN 'No' ELSE CAST(value.value AS TEXT) END AS label,
             COUNT(DISTINCT answers.id) AS count
           FROM answers CROSS JOIN json_each(
             CASE WHEN json_type(data_json) = 'array' THEN data_json ELSE json_array(json(data_json)) END) value
          WHERE field_type IN ('select', 'multi_select', 'boolean', 'number') AND value.type <> 'null'
          GROUP BY part, field_key, 3
         )
         SELECT part, field_key, label, count FROM (
           SELECT counted.*, ROW_NUMBER() OVER (PARTITION BY part, field_key ORDER BY count DESC, label) AS rank
             FROM counted)
          WHERE rank <= ?`,
      )
      .bind(...bindings, MAX_ENTRIES_PER_FIELD),
    ...catalogs.statements,
  ]);
  const fields = mapManagedFormFields(batchRows<FormFieldRow>(results[0]), catalogs.decode(results.slice(4)));
  const total = Number(batchFirst<{ total: number }>(results[1])?.total ?? 0);
  const attendance = fields.find((field) => parseFormFieldRules(field.validation).attendanceAnswers);
  const ways = attendance ? (parseFormFieldRules(attendance.validation).attendanceAnswers ?? {}) : {};
  const onSite = new Set(SIDES[0].modes.map((mode) => ways[mode]));
  const bySide = (rows: CountRow[]) =>
    rows.map((row) => ({ ...row, part: (onSite.has(row.part) ? SIDES[0] : SIDES[1]).label }));
  const answered = bySide(batchRows<CountRow>(results[2]));
  const counted = bySide(batchRows<CountRow>(results[3]));
  const groups = (attendance ? SIDES : []).map(({ label }) => ({ label, stats: [] as FormSubmissionStat[] }));
  const stats: FormSubmissionStat[] = [];
  for (const field of published && total >= MINIMUM_RESULT_GROUP ? fields : []) {
    const perPart = new Map<string, number>();
    for (const row of answered)
      if (row.field_key === field.key) perPart.set(row.part, (perPart.get(row.part) ?? 0) + Number(row.count));
    const totalAnswers = sum(perPart.values());
    // Even how many answered a question is left out below the minimum; the screen shows a dash.
    if (totalAnswers < MINIMUM_RESULT_GROUP) continue;
    const rows = counted.filter((row) => row.field_key === field.key);
    const shown = isCounted(field);
    stats.push(fieldStat(field, totalAnswers, rows, shown));
    if (!shown || field.key === attendance?.key) continue;
    const disclosable = disclosableParts(perPart);
    for (const group of groups)
      if (disclosable.has(group.label))
        group.stats.push(
          fieldStat(
            field,
            perPart.get(group.label) ?? 0,
            rows.filter((row) => row.part === group.label),
            true,
          ),
        );
  }
  return {
    total,
    stats,
    fields,
    withoutNames: {
      minimum: MINIMUM_RESULT_GROUP,
      published,
      groups: groups.filter((group) => group.stats.length),
    },
  };
}

/**
 * The words people wrote for one question, in alphabetical order so two questions cannot be matched up.
 * Nothing is listed until at least the minimum number of people wrote something for this question.
 */
async function listFormComments(
  db: DatabaseLike,
  population: AnsweredForm,
  fieldKey: string,
  page: { limit: number; offset: number },
): Promise<{ comments: FormComment[]; total: number }> {
  const bindings = [
    population.placement?.id ?? null,
    population.form.id,
    population.form.id,
    fieldKey,
    MINIMUM_RESULT_GROUP,
  ];
  // Grouped, so a short remark several people made is one line.
  const withSql = `WITH ${RESPONSES},
    words AS (
      SELECT r.id, TRIM(CAST(value.value AS TEXT)) AS text
      FROM responses r
      JOIN form_submission_answers a ON a.submission_id = r.id
      JOIN form_fields ff ON ff.id = a.field_id AND ff.form_id = ? AND ff.key = ?
      CROSS JOIN json_each(CASE WHEN json_type(${nativeAnswerJson("a.data_json")}) = 'array'
        THEN ${nativeAnswerJson("a.data_json")} ELSE json_array(json(${nativeAnswerJson("a.data_json")})) END) value
      WHERE value.type = 'text'
        AND (ff.field_type NOT IN ('select', 'multi_select', 'boolean', 'number')
             OR json_extract(ff.validation_json, '$.allowCustom') = 1)
    ),
    written AS (SELECT id, text FROM words WHERE text <> ''),
    comments AS (
      SELECT text, COUNT(*) AS count FROM written
       WHERE (SELECT COUNT(DISTINCT id) FROM written) >= ?
       GROUP BY text)`;
  const { rows, total } = await queryPage<FormComment>(db, {
    source: { withSql, selectSql: "SELECT text, count", fromSql: "FROM comments", bindings },
    orderBy: "ORDER BY text COLLATE NOCASE ASC, text ASC",
    ...page,
  });
  return { comments: rows.map((row) => ({ text: row.text, count: Number(row.count) })), total };
}

/** The comments of an event's own survey; a form answered by name lists its responses instead. */
export async function listEventFormComments(
  db: DatabaseLike,
  params: Pick<FormSubmissionFilters, "formKey" | "eventSlug">,
  fieldKey: string,
  page: { limit: number; offset: number },
) {
  const population = await resolveFormSubmissionPopulation(db, params, { totalsOnly: true });
  if (!population.withoutNames)
    throw new AppError(404, "FORM_COMMENTS_NOT_FOUND", "This form's answers are in its individual responses.");
  requirePublished(population);
  return listFormComments(db, population, fieldKey, page);
}

/** Every total and comment as one table: the question, who it is about, the answer, how many gave it. */
export async function exportResultsWithoutNames(
  db: DatabaseLike,
  population: AnsweredForm,
  maxRows: number,
): Promise<string[][]> {
  requirePublished(population);
  const results = await readResultsWithoutNames(db, population);
  const rows: string[][] = [];
  const line = (field: ResultField, who: string, answer: string, count: number) =>
    rows.push([
      [parseFormFieldRules(field.validation).block, field.label].filter(Boolean).join(": "),
      who,
      answer,
      String(count),
    ]);
  for (const field of results.fields) {
    const parts = [{ label: "Everyone", stats: results.stats }, ...results.withoutNames.groups];
    for (const part of parts)
      for (const entry of part.stats.find((stat) => stat.fieldKey === field.key)?.entries ?? [])
        line(field, part.label, entry.label, entry.count);
    if (isCounted(field) || !results.stats.some((stat) => stat.fieldKey === field.key)) continue;
    const { comments, total } = await listFormComments(db, population, field.key, { limit: maxRows + 1, offset: 0 });
    if (total > maxRows)
      throw new AppError(413, "CSV_EXPORT_ROW_LIMIT_EXCEEDED", `CSV export is limited to ${maxRows} records`);
    for (const comment of comments) line(field, "Everyone", comment.text, comment.count);
  }
  if (rows.length > maxRows)
    throw new AppError(413, "CSV_EXPORT_ROW_LIMIT_EXCEEDED", `CSV export is limited to ${maxRows} records`);
  return [["Question", "Attended", "Answer", "Responses"], ...rows];
}
