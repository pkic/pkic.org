import { useState } from "preact/hooks";
import type { FieldPresentation } from "../../hooks/useContractForm";
import { formFieldConditionValues } from "../../../shared/schemas/forms";
import { Checkbox } from "../../ui/Checkbox";
import { Field } from "../../ui/Field";
import { Select, TextInput } from "../../ui/TextControl";
import { FormFold } from "./FormFold";
import { fieldDraftToInput, type FieldDraft } from "./form-field-draft";

const answerLabel = (value: string) => (value === "true" ? "Yes" : value === "false" ? "No" : value);

/** How a question relates to the others: the heading it shares, and the earlier answer it waits for. */
export function FormQuestionContext({
  field,
  earlier,
  update,
  ruleOf,
}: {
  field: FieldDraft;
  earlier: readonly FieldDraft[];
  update: (patch: Partial<FieldDraft>) => void;
  ruleOf: (name: string) => FieldPresentation;
}) {
  const [opened, setOpened] = useState(false);
  const sources = earlier.flatMap((question) => {
    const values = formFieldConditionValues(fieldDraftToInput(question, 0));
    return question.key.trim() && values.length
      ? [{ key: question.key.trim(), label: question.label.trim() || question.key.trim(), values }]
      : [];
  });
  const source = sources.find((question) => question.key === field.dependsOn);
  // An answer the other question no longer offers stays listed, chosen, until it is taken back.
  const answers = source
    ? [...source.values, ...field.dependsAnswers.filter((value) => !source.values.includes(value))]
    : [];
  const condition = ruleOf("showWhen");
  const refused = Boolean(condition.message) || Boolean(ruleOf("block").message);
  const summary = [
    field.block.trim() ? `Under “${field.block.trim()}”` : "",
    field.dependsOn
      ? `Asked after ${source?.label ?? field.dependsOn}: ${field.dependsAnswers.map(answerLabel).join(", ") || "no answer chosen"}`
      : "Always asked",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <FormFold
      title="Heading and condition"
      summary={summary}
      open={opened || refused}
      onToggle={() => setOpened((open) => !open)}
    >
      <Field
        label="Shared heading"
        help="Questions next to each other with the same heading are asked together, one line each."
        {...ruleOf("block")}
      >
        {(control) => (
          <TextInput
            {...control}
            name="block"
            value={field.block}
            placeholder="Optional"
            onInput={(e) => update({ block: e.currentTarget.value })}
          />
        )}
      </Field>
      <Field
        label="Ask this question"
        help={sources.length ? undefined : "It can depend on an earlier question with a fixed set of answers."}
        {...condition}
      >
        {(control) => (
          <Select
            {...control}
            name="showWhen"
            value={field.dependsOn}
            onChange={(e) => update({ dependsOn: e.currentTarget.value, dependsAnswers: [] })}
          >
            <option value="">Always</option>
            {field.dependsOn && !source ? <option value={field.dependsOn}>{field.dependsOn}</option> : null}
            {sources.map((question) => (
              <option key={question.key} value={question.key}>
                Depending on “{question.label}”
              </option>
            ))}
          </Select>
        )}
      </Field>
      {source ? (
        <Field label="When the answer is" group>
          {() => (
            <div class="pk-stack pk-stack--tight">
              {answers.map((value) => (
                <Checkbox
                  key={value}
                  label={
                    source.values.includes(value) ? answerLabel(value) : `${answerLabel(value)} (no longer offered)`
                  }
                  checked={field.dependsAnswers.includes(value)}
                  onChange={() =>
                    update({
                      dependsAnswers: field.dependsAnswers.includes(value)
                        ? field.dependsAnswers.filter((entry) => entry !== value)
                        : [...field.dependsAnswers, value],
                    })
                  }
                />
              ))}
            </div>
          )}
        </Field>
      ) : null}
    </FormFold>
  );
}
