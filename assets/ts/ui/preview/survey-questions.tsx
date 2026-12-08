import type { PreviewSection } from "./PreviewShell";
import { FormResponseStats } from "../../components/forms/FormResponseStats";
import { FormSubmissionForm } from "../../components/forms/FormSubmissionForm";
import { formFieldStatFromTallies } from "../../../shared/form-field-statistics";
import { formFieldOptionsSchema, type FormFieldRules } from "../../../shared/schemas/form-field-rules";
import type { FormFieldDefinition } from "../../../shared/schemas/forms";
import { Panel, PanelBody, PanelHeader } from "../Panel";

const RATE = "How would you rate these?";
const NEXT = "What would you like next year?";

function question(
  key: string,
  label: string,
  fieldType: FormFieldDefinition["fieldType"],
  validation: FormFieldRules,
  options?: string[],
): Omit<FormFieldDefinition, "sortOrder"> {
  return {
    id: `preview-${key}`,
    key,
    label,
    fieldType,
    required: key === "recommend",
    options: options ? formFieldOptionsSchema.parse(options) : null,
    optionSource: null,
    validation,
    updatedAt: "2026-12-08T09:00:00.000Z",
    archivedAt: null,
  };
}

const onSite: FormFieldRules["showWhen"] = { answer: { field: "attended", in: ["In person", "Both"] } };
const fields: FormFieldDefinition[] = [
  question("recommend", "How likely are you to recommend this conference?", "number", {
    uiWidget: "nps",
    scaleEnds: ["Not at all likely", "Extremely likely"],
  }),
  question("attended", "How did you attend?", "select", { uiWidget: "radios" }, ["In person", "Virtually", "Both"]),
  question("sessions", "Sessions", "number", { uiWidget: "rating_stars", block: RATE }),
  question("speakers", "Speakers", "number", { uiWidget: "rating_stars", block: RATE }),
  question("venue", "Venue", "number", { uiWidget: "rating_stars", block: RATE, showWhen: onSite }),
  question("panels", "Panels", "select", { uiWidget: "segments", block: NEXT }, ["Less", "Same", "More"]),
  question("workshops", "Deployments and lessons learned", "select", { uiWidget: "segments", block: NEXT }, [
    "Less",
    "Same",
    "More",
  ]),
  question("topics", "Which topics should get more attention?", "multi_select", { uiWidget: "chips", maxItems: 3 }, [
    "Algorithms",
    "Certificate management",
    "Hardware security modules",
    "Migration",
    "Policy",
  ]),
].map((field, index) => ({ ...field, sortOrder: index * 10 }));

const TALLIES: Record<string, Array<[string, number]>> = {
  recommend: [
    ["10", 18],
    ["9", 14],
    ["8", 9],
    ["6", 3],
  ],
  attended: [
    ["In person", 26],
    ["Virtually", 12],
    ["Both", 6],
  ],
  sessions: [
    ["5", 22],
    ["4", 17],
    ["3", 5],
  ],
  speakers: [
    ["5", 27],
    ["4", 12],
  ],
  venue: [
    ["4", 18],
    ["3", 11],
    ["2", 3],
  ],
  panels: [
    ["Less", 12],
    ["Same", 21],
    ["More", 8],
  ],
  workshops: [
    ["Same", 10],
    ["More", 33],
  ],
  topics: [
    ["Migration", 31],
    ["Policy", 12],
  ],
};

export const surveyQuestionsSections: PreviewSection[] = [
  {
    id: "survey-questions",
    title: "Survey questions",
    note: "A 0 to 10 scale, unboxed stars, questions asked together, and choices side by side. Venue is asked after In person or Both.",
    render: () => (
      <Panel>
        <PanelBody>
          <FormSubmissionForm fields={fields} onSubmit={() => Promise.resolve()} />
        </PanelBody>
      </Panel>
    ),
  },
  {
    id: "survey-results",
    title: "Survey results",
    note: "Questions asked together share one table; a score says its average.",
    render: () => (
      <Panel>
        <PanelHeader title="Conference survey" />
        <PanelBody>
          <FormResponseStats
            fields={fields}
            total={44}
            stats={fields.map((field) => {
              const tallies = new Map(TALLIES[field.key]);
              const answers = [...tallies.values()].reduce((sum, count) => sum + count, 0);
              return formFieldStatFromTallies(field, tallies, field.key === "topics" ? 40 : answers);
            })}
          />
        </PanelBody>
      </Panel>
    ),
  },
];
