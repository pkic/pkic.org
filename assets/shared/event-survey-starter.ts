import type { FormDefinitionCreateInput, FormFieldInput } from "./schemas/forms";
import type { FormFieldRules } from "./schemas/form-field-rules";

/** What the survey promises the people who answer it, on the page itself. */
export const SURVEY_WITHOUT_NAMES =
  "Organizers see totals and comments, not who gave which answer. Leave names out of your comments if you want to stay unnamed.";

const ATTENDED = { inPerson: "In person", virtual: "Virtually", both: "Both", recordings: "Recordings only" };
const ON_SITE = [ATTENDED.inPerson, ATTENDED.both];
const ONLINE = [ATTENDED.virtual, ATTENDED.both];

const RATED: ReadonlyArray<[key: string, label: string, askedOf?: string[]]> = [
  ["rate_sessions", "Sessions"],
  ["rate_speakers", "Speakers"],
  ["rate_audio_video", "Audio and video"],
  ["rate_virtual_room", "Virtual room", ONLINE],
  ["rate_venue", "Venue", ON_SITE],
  ["rate_food", "Food and drinks", ON_SITE],
];

const NEXT_YEAR: ReadonlyArray<[key: string, label: string]> = [
  ["next_technical", "Technical deep dives"],
  ["next_strategy", "Strategy and roadmaps"],
  ["next_deployments", "Deployments and lessons learned"],
  ["next_policy", "Policy and standards"],
  ["next_panels", "Panels"],
  ["next_roundtables", "Roundtables"],
  ["next_workshops", "Workshops"],
];

type Question = Pick<FormFieldInput, "key" | "label" | "fieldType"> & {
  required?: boolean;
  choices?: readonly string[];
  rules?: FormFieldRules;
};

function choice(value: string) {
  return { value, label: value, active: true };
}

/**
 * The attendee survey an organizer starts from. Nothing about it is special: it
 * is an ordinary form they read, change and save. `topics` are the choices of
 * the event's registration question under `topicsField`; without any, the
 * question about topics is left out.
 */
export function eventSurveyStarter(event: {
  slug: string;
  name: string;
  topics: readonly string[];
  topicsField: string;
}): FormDefinitionCreateInput {
  // Two registration choices may share a label; a survey choice is its label, so each is asked once.
  const topics = [...new Set(event.topics.map((topic) => topic.trim()).filter(Boolean))];
  const questions: Question[] = [
    {
      key: "recommend",
      label: "How likely are you to recommend this event to a colleague?",
      fieldType: "number",
      required: true,
      rules: { uiWidget: "nps", scaleEnds: ["Not likely", "Very likely"] },
    },
    {
      key: "attended",
      label: "How did you attend?",
      fieldType: "select",
      choices: Object.values(ATTENDED),
      rules: { uiWidget: "segments", attendanceAnswers: ATTENDED },
    },
    ...RATED.map(([key, label, askedOf]): Question => ({
      key,
      label,
      fieldType: "number",
      rules: {
        uiWidget: "rating_stars",
        block: "How would you rate these?",
        ...(askedOf ? { showWhen: { answer: { field: "attended", in: askedOf } } } : {}),
      },
    })),
    ...NEXT_YEAR.map(([key, label]): Question => ({
      key,
      label,
      fieldType: "select",
      choices: ["Less", "Same", "More"],
      rules: { uiWidget: "segments", block: "What would you like next year?" },
    })),
    ...(topics.length
      ? [
          {
            key: "topics",
            label: "Which topics should get more attention?",
            fieldType: "multi_select" as const,
            choices: topics,
            rules: {
              uiWidget: "chips" as const,
              maxItems: 5,
              registrationField: event.topicsField,
              showAllLabel: "Show all topics",
            },
          },
        ]
      : []),
    {
      key: "announcement",
      label: "Which announcement from the NSA or NIST would you like to see next year?",
      fieldType: "text",
      rules: { maxLength: 500 },
    },
    {
      key: "keep_or_change",
      label: "What should we keep, or do differently?",
      fieldType: "textarea",
      rules: { maxLength: 4000, adminVisualization: "list" },
    },
  ];
  return {
    key: `${event.slug}-survey`.slice(0, 120),
    purpose: "survey",
    title: `Your feedback on ${event.name}`.slice(0, 200),
    description: "It takes about three minutes. Only the first question is required.",
    status: "active",
    fields: questions.map(({ choices, rules, required = false, ...question }, index) => ({
      ...question,
      required,
      sortOrder: (index + 1) * 10,
      ...(choices ? { options: choices.map(choice) } : {}),
      validation: rules,
    })),
  };
}
