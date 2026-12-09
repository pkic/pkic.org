import { useState } from "preact/hooks";
import { nextDomId } from "./dom-id";
import "./SegmentedChoice.css";

/**
 * One choice of a few short answers that share a frame: "Less, Same, More", or
 * the scores of a 0 to 10 scale. A native radio group, so it is named, reached
 * and moved through as any choice is. `even` gives every answer the same width
 * and lets the scale fill its line, for a run of numbers.
 */
export function SegmentedChoice({
  label,
  options,
  value,
  onChange,
  name: givenName,
  required = false,
  even = false,
  ends,
}: {
  /** The question, for assistive technology; it is usually on screen already. */
  label: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  value: string | null;
  onChange: (value: string) => void;
  /** The control's name in the form that holds it. */
  name?: string;
  required?: boolean;
  even?: boolean;
  /** What the first and the last answer mean. */
  ends?: readonly [string, string];
}) {
  const [ownName] = useState(() => nextDomId("segments"));
  return (
    <fieldset class="pk-segments" data-even={even ? "" : undefined}>
      <legend class="pk-sr-only">{ends ? `${label} ${ends[0]} to ${ends[1]}` : label}</legend>
      <div class="pk-segments__row">
        {options.map((option) => (
          <label key={option.value} class="pk-segments__option">
            <input
              type="radio"
              class="pk-sr-only"
              name={givenName ?? ownName}
              value={option.value}
              checked={option.value === value}
              required={required}
              // On the click, which the keyboard also makes: a form around it may re-render before `input` and put the old choice back.
              onClick={() => onChange(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
      {ends ? (
        <div class="pk-segments__ends" aria-hidden="true">
          <span>{ends[0]}</span>
          <span>{ends[1]}</span>
        </div>
      ) : null}
    </fieldset>
  );
}
