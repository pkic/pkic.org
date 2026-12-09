import { useRef, useState } from "preact/hooks";
import { formatNumber } from "../../shared/format-number";
import { Button } from "./Button";
import "./ChipChoice.css";

/**
 * Several choices from a long list of short names, each a word to tap. Native
 * checkboxes, so the set is announced and moved through as one. With `first`
 * the list opens on those choices, and on any already chosen, with the rest
 * behind one button; choosing stops at `max`, and the line under the list says so.
 */
export function ChipChoice({
  label,
  options,
  name,
  value,
  onChange,
  first = [],
  showAllLabel = "Show all",
  max,
}: {
  /** The question, for assistive technology; it is usually on screen already. */
  label: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  name: string;
  value: readonly string[];
  onChange: (value: string[]) => void;
  first?: readonly string[];
  showAllLabel?: string;
  max?: number;
}) {
  const [all, setAll] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const leading = options.filter((option) => first.includes(option.value));
  // Chosen when the list opened, so a choice does not move or vanish as it is taken back.
  const [kept] = useState(() => new Set(value));
  const rest = options.filter((option) => !first.includes(option.value));
  const open = all || leading.length === 0;
  const shown = open
    ? [...leading, ...rest]
    : [...leading, ...rest.filter((option) => kept.has(option.value) || value.includes(option.value))];
  const full = max !== undefined && value.length >= max;

  return (
    <div class="pk-chip-choice" role="group" aria-label={label} ref={group}>
      <div class="pk-chip-choice__list">
        {shown.map((option) => {
          const chosen = value.includes(option.value);
          return (
            <label key={option.value} class="pk-chip-choice__option" data-full={full && !chosen ? "" : undefined}>
              <input
                type="checkbox"
                class="pk-sr-only"
                name={name}
                value={option.value}
                checked={chosen}
                // On the click, which the keyboard also makes: a form around it may re-render before `input` and put the old choice back.
                onClick={(event) => {
                  if (chosen) onChange(value.filter((entry) => entry !== option.value));
                  else if (full) {
                    // The box stays ticked until the click is over, so a form reading its boxes on the click would keep it.
                    event.preventDefault();
                    event.stopPropagation();
                  } else onChange([...value, option.value]);
                }}
              />
              <span>{option.label}</span>
            </label>
          );
        })}
      </div>
      {shown.length < options.length ? (
        <Button
          variant="ghost"
          onClick={() => {
            setAll(true);
            // The button goes; focus stays in the list it opened.
            group.current?.querySelector<HTMLInputElement>("input")?.focus();
          }}
        >
          {showAllLabel}
        </Button>
      ) : null}
      {max !== undefined ? (
        <p class="pk-small pk-muted" role="status">
          {full
            ? `${formatNumber(max)} of ${formatNumber(max)} chosen. Remove one to choose another.`
            : `${formatNumber(value.length)} of ${formatNumber(max)} chosen`}
        </p>
      ) : null}
    </div>
  );
}
