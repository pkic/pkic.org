import { useEffect, useState } from "preact/hooks";
import type { FormField } from "../types";
import { ratingScale } from "../../../shared/form-answer-rules";
import { ChipChoice } from "../../ui/ChipChoice";
import { SegmentedChoice } from "../../ui/SegmentedChoice";
import { StarRating } from "../../ui/StarRating";
import { optionsFor, type FieldRules } from "./custom-field-rules";

/**
 * The respondent controls that draw their own choice: stars, a scale, a few
 * words side by side, words to tap. Each is a set of native radios or
 * checkboxes under the question's own name, read from the page like any other.
 */

/** Whether the question is answered with one of these, whose answer clearing the inputs does not reach. */
export function holdsAnswer(rules: FieldRules): boolean {
  return ["rating_stars", "nps", "segments", "chips"].includes(rules.uiWidget ?? "");
}

/** Holds the answer while the control is on the page, and takes a saved one whenever it arrives. */
function useAnswer<Value>(saved: Value): [Value, (value: Value) => void] {
  const [value, setValue] = useState(saved);
  const key = JSON.stringify(saved);
  useEffect(() => {
    if (key !== "null" && key !== "[]") setValue(JSON.parse(key) as Value);
  }, [key]);
  return [value, setValue];
}

function savedText(value: unknown): string | null {
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

/** A score as stars or on a numbered scale. Marked as a rating, so it is read back as a number. */
export function RatingInput({
  field,
  rules,
  initialValue,
}: {
  field: FormField;
  rules: FieldRules;
  initialValue?: unknown;
}) {
  const [value, setValue] = useAnswer(savedText(initialValue));
  const scale = ratingScale(rules);
  if (!scale) return null;
  const scores = Array.from({ length: Math.max(0, scale.max - scale.min + 1) }, (_, at) => scale.min + at);
  const shared = {
    label: field.label,
    name: `custom.${field.key}`,
    required: field.required,
    ends: rules.scaleEnds,
  };
  return (
    <div data-custom-widget="rating">
      {rules.uiWidget === "rating_stars" ? (
        <StarRating
          {...shared}
          scores={scores}
          value={value === null ? null : Number(value)}
          onChange={(score) => setValue(String(score))}
        />
      ) : (
        <SegmentedChoice
          {...shared}
          options={scores.map((score) => ({ value: String(score), label: String(score) }))}
          value={value}
          onChange={setValue}
          even
        />
      )}
    </div>
  );
}

/** A single choice between a few short words. */
export function SegmentInput({ field, initialValue }: { field: FormField; initialValue?: unknown }) {
  const [value, setValue] = useAnswer(savedText(initialValue));
  return (
    <SegmentedChoice
      label={field.label}
      name={`custom.${field.key}`}
      required={field.required}
      options={optionsFor(field.options)}
      value={value}
      onChange={setValue}
    />
  );
}

/** Several choices from a list of words, the respondent's own first when `first` names them. */
export function ChipInput({
  field,
  rules,
  initialValue,
  first,
}: {
  field: FormField;
  rules: FieldRules;
  initialValue?: unknown;
  first?: readonly string[];
}) {
  const options = optionsFor(field.options);
  const [value, setValue] = useAnswer(Array.isArray(initialValue) ? initialValue.map(String) : []);
  // A choice no longer offered, in a saved answer or after a live poll's edit, has no chip to take it back with:
  // it neither counts toward the limit nor is sent.
  const offered = value.filter((entry) => options.some((option) => option.value === entry));
  return (
    <ChipChoice
      label={field.label}
      name={`custom.${field.key}[]`}
      options={options}
      value={offered}
      onChange={setValue}
      first={first}
      showAllLabel={rules.showAllLabel}
      max={rules.maxItems}
    />
  );
}
