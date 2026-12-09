import type { FormFieldDefinition } from "../../../shared/schemas/forms";
import { formCommentsResponseSchema, type FormSubmissionStatsResponse } from "../../../shared/schemas/form-management";
import { parseFormFieldRules } from "../../../shared/schemas/form-field-rules";
import { formatNumber } from "../../../shared/format-number";
import { useHashQueryParam } from "../../hooks/useHashQueryParam";
import { DownloadAction } from "../../ui/DownloadAction";
import { EmptyState } from "../../ui/EmptyState";
import { Panel, PanelBody, PanelHeader } from "../../ui/Panel";
import { Toolbar } from "../../ui/Toolbar";
import { ApiDataTable } from "../ApiDataTable";
import { FilterSelect } from "../FilterSelect";
import { formQuestionBlocks } from "../../../shared/form-question-visibility";
import { comparableBlock } from "./FormBlockStats";
import { FormResponseStats } from "./FormResponseStats";

type Results = Pick<FormSubmissionStatsResponse, "total" | "stats"> & {
  withoutNames: NonNullable<FormSubmissionStatsResponse["withoutNames"]>;
};

/** Whether people answer in their own words, which are read as a list and not counted. */
function isOpenQuestion(field: FormFieldDefinition): boolean {
  return (
    !["boolean", "number", "select", "multi_select"].includes(field.fieldType) ||
    parseFormFieldRules(field.validation).allowCustom === true
  );
}

/**
 * What everyone said, where respondents were promised that nobody sees who said
 * it: totals for everyone or for one way of attending, and the comments apart
 * from them.
 */
export function FormResultsWithoutNames({
  fields,
  results,
  endpoint,
}: {
  fields: FormFieldDefinition[];
  results: Results;
  /** The form's responses; comments and the download are addressed under it. */
  endpoint: string;
}) {
  const { minimum, published, groups } = results.withoutNames;
  const [attended, setAttended] = useHashQueryParam("attended", "");
  const group = groups.find((candidate) => candidate.label === attended);
  if (!published)
    return (
      <EmptyState
        title="Results appear when the survey closes"
        body={`Responses so far: ${formatNumber(results.total)}. Set the closing time under Opening times. Showing results earlier could reveal who answered what.`}
      />
    );
  if (results.total < minimum)
    return (
      <EmptyState
        title={`Results need at least ${formatNumber(minimum)} responses`}
        body={`This survey has ${formatNumber(results.total)}. With so few, totals could show who answered what.`}
      />
    );

  const stats = group?.stats ?? results.stats;
  const shown = (field: FormFieldDefinition) =>
    stats.some((stat) => stat.fieldKey === field.key && stat.entries.length > 0);
  const candidates = fields.filter(
    (field) => !isOpenQuestion(field) && (parseFormFieldRules(field.validation).block !== undefined || shown(field)),
  );
  // A row of a compared block keeps its place and says "—"; a chart of its own needs something to draw.
  const tabled = new Set(
    formQuestionBlocks(candidates)
      .filter(
        (block) =>
          block.heading !== null &&
          block.fields.length > 1 &&
          comparableBlock(
            block.fields.map((field) => ({ field, stat: stats.find((stat) => stat.fieldKey === field.key) })),
          ),
      )
      .flatMap((block) => block.fields.map((field) => field.key)),
  );
  const counted = candidates.filter((field) => shown(field) || tabled.has(field.key));
  const commented = group
    ? []
    : fields.filter((field) => isOpenQuestion(field) && results.stats.some((stat) => stat.fieldKey === field.key));

  return (
    <div class="pk-stack">
      <Toolbar label="Results" class="pk-toolbar--single-row">
        {groups.length > 0 ? (
          <FilterSelect
            ariaLabel="How people attended"
            value={group?.label ?? ""}
            options={[{ value: "", label: "Everyone" }, ...groups.map(({ label }) => ({ value: label, label }))]}
            onChange={setAttended}
          />
        ) : null}
        <DownloadAction label="Download results (CSV)" href={`${endpoint}/exports`} filename />
      </Toolbar>
      <p class="pk-small pk-muted">
        Names are not shown. A total needs at least {formatNumber(minimum)} answers; a smaller one shows “—” or is left
        out.
      </p>
      <FormResponseStats fields={counted} stats={stats} total={results.total} />
      {commented.map((field) => (
        <Panel key={field.key} aria-label={field.label}>
          <PanelHeader title={field.label} headingLevel={4} />
          <PanelBody flush>
            <ApiDataTable
              caption={field.label}
              urlState={`comments-${field.key}`}
              endpoint={`${endpoint}/comments`}
              params={{ field: field.key }}
              responseSchema={formCommentsResponseSchema}
              resolve={(response) => response.comments}
              resolvePage={(response) => response.page}
              paginate
              searchPlaceholder=""
              initialPageSize={25}
              columns={[
                {
                  header: "Comment",
                  cell: (comment) => <span class="pk-break">{comment.text}</span>,
                  width: "primary",
                },
                {
                  header: "People",
                  align: "end",
                  cell: (comment) => formatNumber(comment.count),
                  width: "fit",
                },
              ]}
              empty="No comments"
              rowKey={(comment) => comment.text}
            />
          </PanelBody>
        </Panel>
      ))}
    </div>
  );
}
