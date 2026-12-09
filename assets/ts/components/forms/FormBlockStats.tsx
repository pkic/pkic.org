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

/**
 * Whether questions asked together can be read in one table: all scores, or
 * all the same choices, with no answer outside them. A choice that was taken
 * away keeps its answers, and a table without its column would hide them.
 */
export function comparableBlock(rows: readonly BlockStatRow[]): boolean {
  if (rows.every(({ field }) => isScore(field))) return true;
  const choices = rows.map(({ field }) => (field.fieldType === "select" ? formFieldAnswerChoices(field) : []));
  if (choices[0].length === 0 || choices.some((entry) => JSON.stringify(entry) !== JSON.stringify(choices[0])))
    return false;
  const labels = new Set(choices[0].map((choice) => choice.label));
  return rows.every(({ stat }) => (stat?.entries ?? []).every((entry) => labels.has(entry.label)));
}

/**
 * Questions that were asked together, read together: one row each, with the
 * average of a score or the share each choice got.
 */
export function FormBlockStats({ heading, rows }: { heading: string; rows: readonly BlockStatRow[] }) {
  const scores = isScore(rows[0].field);
  const scoreOf = ({ field, stat }: BlockStatRow) => (stat ? formFieldScore(field, stat.entries) : null);
  const recommends = rows.some(({ field }) => parseFormFieldRules(field.validation).uiWidget === "nps");
  const results: Array<DataTableColumn<BlockStatRow>> = scores
    ? [
        {
          id: "average",
          header: "Average",
          align: "end",
          width: "fit",
          cell: (row) => {
            const score = scoreOf(row);
            return score ? formatNumber(score.average) : "—";
          },
        },
        ...(recommends
          ? [
              {
                id: "recommend",
                header: "Recommendation score (NPS)",
                align: "end",
                width: "fit",
                cell: (row) => {
                  const recommend = scoreOf(row)?.recommend ?? null;
                  return recommend === null ? "—" : `${recommend > 0 ? "+" : ""}${formatNumber(recommend)}`;
                },
              } satisfies DataTableColumn<BlockStatRow>,
            ]
          : []),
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
