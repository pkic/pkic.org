import { z } from "zod";
import {
  formAnswerProblems,
  isEmptyFormAnswer,
  normalizeFormAnswer,
  type AnswerableFormField,
  type CustomAnswerValue,
} from "../form-answer-rules";
import { askedFormFields } from "../form-question-visibility";
import { parseFormFieldRules, type FormFieldVisibilityContext } from "./form-field-rules";

/** A field as its answer contract reads it: the answer rules' view plus its rules JSON. */
export interface ContractFormField extends AnswerableFormField {
  validation?: unknown;
}

/**
 * The request contract for answers to a set of form fields, generated from
 * their definitions: one entry per question the respondent is asked, judged by
 * the shared answer rules. Every respondent surface — a form, a live poll —
 * validates its answers through this one contract, and the server reads a
 * submission through it, so a question refuses the same answer, with the same
 * words, on either side. Issues are keyed by the field key.
 *
 * A question hidden for `context`, or by the answer to another question, is not
 * asked, so it is neither required nor kept. The output holds only the answers
 * given, each in the shape its field stores.
 */
export function formAnswersContract(
  fields: readonly ContractFormField[],
  context: FormFieldVisibilityContext = {},
): z.ZodType<Record<string, CustomAnswerValue>> {
  return z.record(z.string(), z.unknown()).transform((given, issue) => {
    const answers: Record<string, CustomAnswerValue> = {};
    for (const field of askedFormFields(fields, given, context)) {
      const rules = parseFormFieldRules(field.validation);
      const normalized = normalizeFormAnswer(field, given[field.key], rules);
      for (const message of formAnswerProblems(field, normalized, rules, given[field.key]))
        issue.addIssue({ code: "custom", path: [field.key], message });
      if (normalized !== undefined && !isEmptyFormAnswer(normalized)) answers[field.key] = normalized;
    }
    return answers;
  });
}
