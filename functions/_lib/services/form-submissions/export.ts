import { parseAnswerSort, type FormSubmissionsExportQuery } from "../../../../assets/shared/schemas/form-management";
import { statusLabel } from "../../../../assets/shared/status-display";
import { encodeBoundedCsv } from "../../csv";
import { AppError } from "../../errors";
import type { DatabaseLike } from "../../types";
import { formatCustomAnswerValue } from "../../utils/custom-answer-display";
import { writeAuditLog } from "../audit";
import { type ManagedFormWithFields, mapManagedFormFields, resolveFormFieldOptionCatalogs } from "../forms/read";
import { countSubmissionPopulation, resolveFormSubmissionPopulation } from "./population-query";
import { exportResultsWithoutNames, refuseNarrowedResults } from "./results-without-names";
import { readFormSubmissionSnapshot } from "./submission-page";

function exportRowLimitError(maxRows: number) {
  return new AppError(413, "CSV_EXPORT_ROW_LIMIT_EXCEEDED", `CSV export is limited to ${maxRows} records`);
}

export async function exportEventFormResponses(
  db: DatabaseLike,
  params: FormSubmissionsExportQuery & {
    definition: ManagedFormWithFields;
    eventSlug: string;
    eventId: string;
    actorUserId: string;
  },
  limits: { maxRows: number; maxBytes: number },
): Promise<string> {
  const { definition } = params;
  const audit = (recordCount: number) =>
    writeAuditLog(db, "admin", params.actorUserId, "event_form_responses_export", "event", params.eventId, {
      formKey: definition.form.key,
      recordCount,
    });
  const readParams = { ...params, formKey: definition.form.key };
  const population = await resolveFormSubmissionPopulation(db, readParams, { totalsOnly: true });
  if (population.withoutNames) {
    refuseNarrowedResults(readParams);
    const rows = await exportResultsWithoutNames(db, population, limits.maxRows);
    const totals = encodeBoundedCsv(rows, limits.maxBytes);
    await audit(rows.length - 1);
    return totals;
  }
  const selectedFields = definition.fields.filter((field) => !params.field || field.key === params.field);
  if (params.field && !selectedFields.length)
    throw new AppError(400, "UNKNOWN_EXPORT_FIELD", "The selected answer field does not exist");
  const columns = params.columns ?? ["submitter", ...selectedFields.map((field) => `answer:${field.key}`)];
  const fieldByKey = new Map(selectedFields.map((field) => [field.key, field]));
  for (const column of columns) {
    const answer = parseAnswerSort(column);
    if (answer && !fieldByKey.has(answer.key))
      throw new AppError(400, "UNKNOWN_EXPORT_FIELD", "The selected answer field does not exist");
  }
  const answerKeys = columns.flatMap((column) => {
    const answer = parseAnswerSort(column);
    return answer ? [answer.key] : [];
  });
  const count = countSubmissionPopulation(population);
  const total = await db
    .prepare(count.sql)
    .bind(...count.bindings)
    .first<{ total: number }>();
  if (Number(total?.total ?? 0) > limits.maxRows) throw exportRowLimitError(limits.maxRows);
  // One catalog read serves both the exported labels and the sort order.
  const sortKey = parseAnswerSort(params.sort)?.key;
  const labeledFields = definition.fields.filter((field) => answerKeys.includes(field.key) || field.key === sortKey);
  const catalogs = await resolveFormFieldOptionCatalogs(db, labeledFields, { includeInactive: true });
  const fields = new Map(mapManagedFormFields(labeledFields, catalogs).map((field) => [field.key, field]));
  const submissions = await readFormSubmissionSnapshot(
    db,
    population,
    { sort: params.sort, limit: limits.maxRows + 1 },
    answerKeys,
    (sortKey && fields.get(sortKey)?.options) || [],
  );
  // A response added after the count must refuse the export, not drop a row silently.
  if (submissions.length > limits.maxRows) throw exportRowLimitError(limits.maxRows);
  const headers = columns.map((column) => {
    const answer = parseAnswerSort(column);
    return answer
      ? fields.get(answer.key)!.label
      : column === "submitter"
        ? "Name"
        : column === "status"
          ? "Status"
          : "Submitted";
  });
  const csv = encodeBoundedCsv(
    [
      headers,
      ...submissions.map((submission) =>
        columns.map((column) => {
          const answer = parseAnswerSort(column);
          if (answer) return formatCustomAnswerValue(submission.answers[answer.key], fields.get(answer.key));
          if (column === "status") return statusLabel(submission.status);
          if (column === "submitted_at") return submission.submittedAt;
          // Names only: an export handed to venue staff carries no email addresses.
          return [submission.submitter?.firstName, submission.submitter?.lastName].filter(Boolean).join(" ");
        }),
      ),
    ],
    limits.maxBytes,
  );
  await audit(submissions.length);
  return csv;
}
