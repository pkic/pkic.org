import { useState } from "preact/hooks";
import { nextDomId } from "./dom-id";
import { STAR_PATH } from "./MediaIcons";
import "../../design/tokens.stars.generated.css";
import "./StarRating.css";

/**
 * A rating given in stars: one choice of a native radio group, so it is named, reached and moved through as any
 * choice is. Choosing is the whole answer; the caller saves it at once. `large` is for a dialog that asks nothing
 * else, with words under the two ends.
 */
export function StarRating<Score extends number>({
  label,
  scores,
  value,
  onChange,
  disabled = false,
  large = false,
  ends,
  name: givenName,
  required = false,
}: {
  /** What is rated, for assistive technology; the question is usually on screen already. */
  label: string;
  /** The stars offered, lowest first. */
  scores: readonly Score[];
  value: Score | null;
  onChange: (score: Score) => void;
  disabled?: boolean;
  large?: boolean;
  /** What the lowest and the highest rating mean. */
  ends?: readonly [string, string];
  /** The control's name in the form that holds it. */
  name?: string;
  required?: boolean;
}) {
  const [ownName] = useState(() => nextDomId("stars"));
  return (
    <fieldset class="pk-stars" data-size={large ? "lg" : undefined} disabled={disabled}>
      <legend class="pk-sr-only">{label}</legend>
      <div class="pk-stars__row">
        {scores.map((score) => (
          <label key={score} class="pk-stars__star" data-filled={value !== null && score <= value ? "" : undefined}>
            <input
              type="radio"
              class="pk-sr-only"
              name={givenName ?? ownName}
              value={score}
              checked={score === value}
              required={required}
              // On the click, which the keyboard also makes: a form around it may re-render before `input` and put the old choice back.
              onClick={() => onChange(score)}
            />
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d={STAR_PATH} />
            </svg>
            <span class="pk-sr-only">{score === 1 ? "1 star" : `${score} stars`}</span>
          </label>
        ))}
      </div>
      {ends ? (
        <div class="pk-stars__ends" aria-hidden="true">
          <span>{ends[0]}</span>
          <span>{ends[1]}</span>
        </div>
      ) : null}
    </fieldset>
  );
}
