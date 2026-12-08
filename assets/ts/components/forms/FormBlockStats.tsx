import { formatNumber } from "../../../shared/format-number";
import { formFieldAnswerChoices, formFieldScore } from "../../../shared/form-field-statistics";
import { ratingScale } from "../../../shared/form-answer-rules";
import { parseFormFieldRules } from "../../../shared/schemas/form-field-rules";
import type { FormSubmissionStat } from "../../../shared/schemas/form-management";
import { DataTable, type DataTableColumn } from "../../ui/DataTable";
import { Panel, PanelBody, PanelHeader } from "../../ui/Panel";
import type { StatField } from "./FormResponseStats";

export interface BlockStatRow {
  field: StatField;
  stat: FormSubmissionStat | undefined;
}

/** Whether a question asks for a score, so its answers average. */
function isScore(field: StatField): boolean {
  return field.fieldType === "number" && ratingScale(parseFormFieldRules(field.validation)) !== null;
}

/** Whether questions asked together can be read in one table: all scores, or all the same choices. */
export function comparableBlock(fields: readonly StatField[]): boolean {
  if (fields.every(isScore)) return true;
  const choices = fields.map((field) => (field.fieldType === "select" ? formFieldAnswerChoices(field) : []));
  return choices[0].length > 0 && choices.every((entry) => JSON.stringify(entry) === JSON.stringify(choices[0]));
}

/**
 * Questions that were asked together, read together: one row each, with the
 * average of a score or the share each choice got.
 */
export function FormBlockStats({ heading, rows }: { heading: string; rows: readonly BlockStatRow[] }) {
  const scores = isScore(rows[0].field);
  const results: Array<DataTableColumn<BlockStatRow>> = scores
    ? [
        {
          id: "average",
          header: "Average",
          align: "end",
          width: "fit",
          cell: ({ field, stat }) => {
            const score = stat ? formFieldScore(field, stat.entries) : null;
            return score ? formatNumber(score.average) : "—";
          },
        },
      ]
    : formFieldAnswerChoices(rows[0].field).map((choice) => ({
        id: choice.value,
        header: choice.label,
        align: "end",
        width: "fit",
        cell: ({ stat }) =>
          stat?.entries.length
            ? `${formatNumber(stat.entries.find((entry) => entry.label === choice.label)?.percent ?? 0)}%`
            : "—",
      }));
  return (
    <Panel aria-label={heading}>
      <PanelHeader title={heading} />
      <PanelBody flush>
        <DataTable
          caption={heading}
          rows={[...rows]}
          rowKey={({ field }) => field.key}
          columns={[
            { id: "question", header: "Question", width: "primary", cell: ({ field }) => field.label },
            ...results,
            {
              id: "answers",
              header: "Answers",
              align: "end",
              width: "fit",
              cell: ({ stat }) => (stat ? formatNumber(stat.totalAnswers) : "—"),
            },
          ]}
        />
      </PanelBody>
    </Panel>
  );
}
