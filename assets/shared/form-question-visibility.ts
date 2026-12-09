import {
  isFormFieldVisible,
  parseFormFieldRules,
  type FormAnswerCondition,
  type FormFieldVisibilityContext,
} from "./schemas/form-field-rules";

/** A stored or typed answer as the values a condition compares: one per choice, Yes and No as true and false. */
function answerValues(answer: unknown): string[] {
  if (answer === undefined || answer === null || answer === "") return [];
  return (Array.isArray(answer) ? answer : [answer]).map(String);
}

function conditionMet(condition: FormAnswerCondition, answer: unknown): boolean {
  return answerValues(answer).some((value) => condition.in.includes(value));
}

/**
 * The questions a respondent is asked, given the registration choices and the
 * answers so far. A question that depends on an answer is asked only while the
 * question it depends on is asked too, so an answer left behind by a hidden
 * question decides nothing. The form shows these questions and the answer
 * contract judges the same ones.
 */
export function askedFormFields<Field extends { key: string; validation?: unknown }>(
  fields: readonly Field[],
  answers: Readonly<Record<string, unknown>>,
  context: FormFieldVisibilityContext = {},
): Field[] {
  const entries = new Map(fields.map((field) => [field.key, parseFormFieldRules(field.validation)]));
  const asked = (key: string, followed: readonly string[]): boolean => {
    const rules = entries.get(key);
    if (!rules || followed.includes(key) || !isFormFieldVisible(rules, context)) return false;
    const condition = rules.showWhen?.answer;
    return (
      !condition || (conditionMet(condition, answers[condition.field]) && asked(condition.field, [...followed, key]))
    );
  };
  return fields.filter((field) => asked(field.key, []));
}

/** Consecutive questions with the same block heading, and every other question on its own. */
export function formQuestionBlocks<Field extends { key: string; validation?: unknown }>(
  fields: readonly Field[],
): Array<{ heading: string | null; fields: Field[] }> {
  const blocks: Array<{ heading: string | null; fields: Field[] }> = [];
  for (const field of fields) {
    const heading = parseFormFieldRules(field.validation).block ?? null;
    const last = blocks.at(-1);
    if (heading !== null && last?.heading === heading) last.fields.push(field);
    else blocks.push({ heading, fields: [field] });
  }
  return blocks;
}
