// @vitest-environment jsdom
import { render, type ComponentChildren } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recurrenceRuleSchema } from "../../assets/shared/schemas/event-series";
import { chooseOption, controlFor, labelNames, typeInto } from "./helpers/labeled-control";
import {
  ADVANCED_RECURRENCE_MODE,
  CUSTOM_RECURRENCE_CHOICE,
  MAX_RECURRENCE_INTERVAL,
  RecurrenceEditor,
  SINGLE_OCCURRENCE_RULE,
  buildRecurrenceRule,
  describeRecurrenceShape,
  matchRecurrenceShape,
  ordinalWeekdayFromDate,
  recurrenceLabel,
  type RecurrenceShape,
} from "../../assets/ts/components/RecurrenceEditor";

const mounted: HTMLElement[] = [];

function mount(node: ComponentChildren): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  mounted.push(container);
  void act(() => render(node, container));
  return container;
}

afterEach(() => {
  for (const container of mounted.splice(0)) {
    void act(() => render(null, container));
    container.remove();
  }
});

describe("recurrence shape <-> RRULE round trip", () => {
  it("builds a rule the shared recurrenceRuleSchema accepts for every shape", () => {
    const shapes: RecurrenceShape[] = [
      { mode: "none" },
      { mode: "weekly", interval: 1 },
      { mode: "weekly", interval: 3 },
      { mode: "monthly_by_day", interval: 2 },
      { mode: "monthly_by_ordinal_weekday", interval: 1, ordinalWeekday: { ordinal: 2, weekday: "TU" } },
    ];
    for (const shape of shapes) {
      const rule = buildRecurrenceRule(shape);
      expect(recurrenceRuleSchema.safeParse(rule).success).toBe(true);
    }
  });

  it("an ad-hoc series is a one-occurrence rule that round-trips to the none shape", () => {
    expect(buildRecurrenceRule({ mode: "none" })).toBe(SINGLE_OCCURRENCE_RULE);
    expect(matchRecurrenceShape(SINGLE_OCCURRENCE_RULE)).toEqual({ mode: "none" });
  });

  it("free intervals round-trip: every 3 weeks and every other month are structured shapes", () => {
    expect(matchRecurrenceShape("FREQ=WEEKLY;INTERVAL=3")).toEqual({ mode: "weekly", interval: 3 });
    expect(matchRecurrenceShape("FREQ=MONTHLY;INTERVAL=2")).toEqual({ mode: "monthly_by_day", interval: 2 });
    expect(matchRecurrenceShape("FREQ=MONTHLY;INTERVAL=2;BYDAY=-1FR")).toEqual({
      mode: "monthly_by_ordinal_weekday",
      interval: 2,
      ordinalWeekday: { ordinal: -1, weekday: "FR" },
    });
  });

  it("matches a hand-authored string that omits the default INTERVAL=1", () => {
    expect(matchRecurrenceShape("FREQ=WEEKLY")).toEqual({ mode: "weekly", interval: 1 });
    expect(matchRecurrenceShape("FREQ=MONTHLY;BYDAY=1MO")).toEqual({
      mode: "monthly_by_ordinal_weekday",
      interval: 1,
      ordinalWeekday: { ordinal: 1, weekday: "MO" },
    });
  });

  it("a rule the structured controls cannot express falls back to custom (null match)", () => {
    expect(matchRecurrenceShape("FREQ=DAILY;INTERVAL=3")).toBeNull();
    expect(matchRecurrenceShape("FREQ=DAILY;COUNT=2")).toBeNull();
    expect(matchRecurrenceShape("FREQ=YEARLY")).toBeNull();
    expect(matchRecurrenceShape("FREQ=MONTHLY;BYMONTHDAY=15")).toBeNull();
    expect(matchRecurrenceShape(`FREQ=WEEKLY;INTERVAL=${MAX_RECURRENCE_INTERVAL + 1}`)).toBeNull();
  });

  it("describes shapes in plain words", () => {
    expect(describeRecurrenceShape({ mode: "none" })).toBe("One meeting only — does not repeat.");
    expect(describeRecurrenceShape({ mode: "weekly", interval: 1 })).toBe("Repeats every week.");
    expect(describeRecurrenceShape({ mode: "weekly", interval: 2 })).toBe("Repeats every other week.");
    expect(describeRecurrenceShape({ mode: "weekly", interval: 3 })).toBe("Repeats every 3 weeks.");
    expect(describeRecurrenceShape({ mode: "monthly_by_day", interval: 2 })).toBe(
      "Repeats every other month on the same date.",
    );
    expect(
      describeRecurrenceShape({
        mode: "monthly_by_ordinal_weekday",
        interval: 1,
        ordinalWeekday: { ordinal: -1, weekday: "FR" },
      }),
    ).toBe("Repeats every month on the last Friday.");
  });

  it("derives a plausible ordinal/weekday default from a reference date", () => {
    // 2026-09-08 is a Tuesday, the second Tuesday of September 2026.
    expect(ordinalWeekdayFromDate(new Date(2026, 8, 8))).toEqual({ ordinal: 2, weekday: "TU" });
    // 2026-09-29 is the last Tuesday of September 2026.
    expect(ordinalWeekdayFromDate(new Date(2026, 8, 29))).toEqual({ ordinal: -1, weekday: "TU" });
  });
});

describe("RecurrenceEditor component", () => {
  it("shows the matching shape and interval for a known rule", () => {
    const onChange = vi.fn();
    const container = mount(<RecurrenceEditor value="FREQ=WEEKLY;INTERVAL=3" onChange={onChange} />);
    expect(controlFor<HTMLSelectElement>(container, "Repeats").value).toBe(CUSTOM_RECURRENCE_CHOICE);
    expect(controlFor<HTMLSelectElement>(container, "Pattern").value).toBe("weekly");
    expect(intervalControl(container).value).toBe("3");
    expect(labelNames(container)).not.toContain("Advanced rule");
  });

  it("shows an ad-hoc single-occurrence rule as Does not repeat with no interval control", () => {
    const container = mount(<RecurrenceEditor value={SINGLE_OCCURRENCE_RULE} onChange={vi.fn()} />);
    const select = controlFor<HTMLSelectElement>(container, "Repeats");
    expect(select.selectedOptions[0]?.textContent).toBe("Does not repeat");
    expect(labelNames(container)).toEqual(["Repeats"]);
  });

  it("choosing Does not repeat writes the one-occurrence rule via onChange", () => {
    const onChange = vi.fn();
    const container = mount(<RecurrenceEditor value="FREQ=WEEKLY;INTERVAL=1" onChange={onChange} />);
    const select = controlFor<HTMLSelectElement>(container, "Repeats");
    select.value = SINGLE_OCCURRENCE_RULE;
    void act(() => {
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith(SINGLE_OCCURRENCE_RULE);
  });

  it("changing the interval writes the widened rule via onChange", () => {
    const onChange = vi.fn();
    const container = mount(<RecurrenceEditor value="FREQ=MONTHLY;INTERVAL=3" onChange={onChange} />);
    const interval = intervalControl(container);
    interval.value = "2";
    void act(() => {
      interval.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith("FREQ=MONTHLY;INTERVAL=2");
  });

  it("ignores an out-of-range interval instead of emitting an invalid rule", () => {
    const onChange = vi.fn();
    const container = mount(<RecurrenceEditor value="FREQ=WEEKLY;INTERVAL=3" onChange={onChange} />);
    const interval = intervalControl(container);
    interval.value = "0";
    void act(() => {
      interval.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("opens directly in custom mode for a rule that matches no shape", () => {
    const onChange = vi.fn();
    const container = mount(<RecurrenceEditor value="FREQ=MONTHLY;BYMONTHDAY=15" onChange={onChange} />);
    expect(controlFor<HTMLSelectElement>(container, "Repeats").value).toBe(CUSTOM_RECURRENCE_CHOICE);
    expect(controlFor<HTMLSelectElement>(container, "Pattern").value).toBe(ADVANCED_RECURRENCE_MODE);
    const advanced = controlFor(container, "Advanced rule");
    expect(advanced.value).toBe("FREQ=MONTHLY;BYMONTHDAY=15");
    expect(container.textContent).toContain("RFC 5545");
  });

  it("switching to the monthly ordinal-weekday shape exposes ordinal and weekday controls", () => {
    const onChange = vi.fn();
    const container = mount(<RecurrenceEditor value="FREQ=WEEKLY;INTERVAL=3" onChange={onChange} />);
    const select = controlFor<HTMLSelectElement>(container, "Pattern");
    select.value = "monthly_by_ordinal_weekday";
    void act(() => {
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith(expect.stringMatching(/^FREQ=MONTHLY;INTERVAL=3;BYDAY=-?\d[A-Z]{2}$/));

    const weekday = controlFor<HTMLSelectElement>(container, "Weekday");
    weekday.value = "FR";
    void act(() => {
      weekday.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const ordinal = controlFor<HTMLSelectElement>(container, "Week of the month");
    ordinal.value = "-1";
    void act(() => {
      ordinal.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(onChange).toHaveBeenLastCalledWith("FREQ=MONTHLY;INTERVAL=3;BYDAY=-1FR");
  });

  it("editing the raw string in custom mode passes it straight through", () => {
    const onChange = vi.fn();
    const container = mount(<RecurrenceEditor value="FREQ=MONTHLY;BYMONTHDAY=15" onChange={onChange} />);
    const advanced = controlFor(container, "Advanced rule");
    advanced.value = "FREQ=MONTHLY;BYMONTHDAY=1,15";
    void act(() => {
      advanced.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith("FREQ=MONTHLY;BYMONTHDAY=1,15");
  });

  it("disables the controls when disabled is set", () => {
    const container = mount(<RecurrenceEditor value="FREQ=WEEKLY;INTERVAL=3" onChange={vi.fn()} disabled />);
    expect(controlFor<HTMLSelectElement>(container, "Repeats").disabled).toBe(true);
    expect(intervalControl(container).disabled).toBe(true);
  });

  it("binds every structured control to a visible label, including its unit", () => {
    const container = mount(<RecurrenceEditor value="FREQ=MONTHLY;INTERVAL=2;BYDAY=2TU" onChange={vi.fn()} />);

    // The ordinal and weekday choices used to carry only an aria-label, and
    // the interval's unit was a bare span announced to nobody.
    expect(labelNames(container)).toEqual([
      "Repeats",
      "Pattern",
      "Repeat every (months)",
      "Week of the month",
      "Weekday",
    ]);
    expect(controlFor<HTMLSelectElement>(container, "Repeats").tagName).toBe("SELECT");
    expect(controlFor(container, "Repeat every (months)").type).toBe("number");
    expect(controlFor<HTMLSelectElement>(container, "Week of the month").value).toBe("2");
    expect(controlFor<HTMLSelectElement>(container, "Weekday").value).toBe("TU");
  });

  it("says weeks rather than months once the shape is weekly", () => {
    const container = mount(<RecurrenceEditor value="FREQ=WEEKLY;INTERVAL=3" onChange={vi.fn()} />);

    expect(labelNames(container)).toEqual(["Repeats", "Pattern", "Repeat every (weeks)"]);
  });

  it("announces the caller's schedule sentence with the choice that sets it", () => {
    const container = mount(<RecurrenceEditor value="FREQ=WEEKLY" describedBy="schedule" onChange={vi.fn()} />);
    expect(controlFor(container, "Repeats").getAttribute("aria-describedby")).toBe("schedule");
  });

  it("offers the common schedules in words taken from the first meeting's date", () => {
    // 2027-01-04 is the first Monday of January.
    const container = mount(
      <RecurrenceEditor value="FREQ=WEEKLY" referenceDate="2027-01-04T15:00" onChange={vi.fn()} />,
    );
    const select = controlFor<HTMLSelectElement>(container, "Repeats");
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "Does not repeat",
      "Every week on Monday",
      "Every other week on Monday",
      "Every month on day 4",
      "Every month on the first Monday",
      "Custom",
    ]);
    expect(select.selectedOptions[0]?.textContent).toBe("Every week on Monday");
    expect(recurrenceLabel({ mode: "weekly", interval: 3 }, "2027-01-04T15:00")).toBe("Every 3 weeks on Monday");
  });

  it("moves a monthly weekday with the first meeting, also after the date was briefly empty", () => {
    const onChange = vi.fn();
    const container = mount(<i />);
    const show = (value: string, referenceDate: string) =>
      act(() =>
        render(<RecurrenceEditor value={value} referenceDate={referenceDate} onChange={onChange} />, container),
      );
    void show("FREQ=MONTHLY;INTERVAL=1;BYDAY=1MO", "2027-01-04T15:00");
    void show("FREQ=MONTHLY;INTERVAL=1;BYDAY=1MO", "");
    expect(onChange).not.toHaveBeenCalled();
    void show("FREQ=MONTHLY;INTERVAL=1;BYDAY=1MO", "2027-01-12T15:00");
    expect(onChange).toHaveBeenCalledExactlyOnceWith("FREQ=MONTHLY;INTERVAL=1;BYDAY=2TU");
  });

  it("leaves a rule written under Custom alone when the first meeting moves", async () => {
    const onChange = vi.fn();
    const container = mount(<i />);
    const show = (referenceDate: string) =>
      act(() =>
        render(
          <RecurrenceEditor
            value="FREQ=MONTHLY;INTERVAL=1;BYDAY=1MO"
            referenceDate={referenceDate}
            onChange={onChange}
          />,
          container,
        ),
      );
    void show("2027-01-04T15:00");
    await chooseOption(controlFor(container, "Repeats"), CUSTOM_RECURRENCE_CHOICE);
    void show("2027-01-12T15:00");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("stays on the advanced rule while a rule with a familiar beginning is typed", async () => {
    let rule = "FREQ=YEARLY";
    const container = mount(<i />);
    const show = () =>
      void act(() =>
        render(
          <RecurrenceEditor
            value={rule}
            onChange={(next) => {
              rule = next;
            }}
          />,
          container,
        ),
      );
    show();
    await typeInto(controlFor(container, "Advanced rule"), "FREQ=WEEKLY");
    show();
    expect(controlFor(container, "Advanced rule").value).toBe("FREQ=WEEKLY");
  });

  it("carries the schedule between the advanced rule and the patterns", async () => {
    let rule = "FREQ=WEEKLY;INTERVAL=3";
    const container = mount(<i />);
    const show = () =>
      void act(() =>
        render(
          <RecurrenceEditor
            value={rule}
            onChange={(next) => {
              rule = next;
            }}
          />,
          container,
        ),
      );
    show();
    await typeInto(controlFor(container, "Repeat every (weeks)"), "5");
    show();
    await chooseOption(controlFor(container, "Pattern"), ADVANCED_RECURRENCE_MODE);
    show();
    expect(rule).toBe("FREQ=WEEKLY;INTERVAL=5");
    expect(controlFor(container, "Advanced rule").value).toBe("FREQ=WEEKLY;INTERVAL=5");

    await typeInto(controlFor(container, "Advanced rule"), "FREQ=WEEKLY;INTERVAL=4");
    show();
    await chooseOption(controlFor(container, "Pattern"), "monthly_by_day");
    expect(rule).toBe("FREQ=MONTHLY;INTERVAL=4");
  });

  it("names the custom rule and hangs the RFC reference off it", () => {
    const container = mount(<RecurrenceEditor value="FREQ=MONTHLY;BYMONTHDAY=15" onChange={vi.fn()} />);

    const advanced = controlFor(container, "Advanced rule");
    // The rule is what the series stores, so the field says it is required —
    // in words as well as with the asterisk.
    expect(advanced.required).toBe(true);
    expect(container.querySelector(".pk-field__required .pk-field__sr")?.textContent).toBe("(required)");
    // In custom mode there is no structured shape, so the select describes
    // nothing rather than pointing at a summary that is not rendered.
    expect(controlFor<HTMLSelectElement>(container, "Repeats").getAttribute("aria-describedby")).toBeNull();
    const help = container.querySelector(`#${advanced.getAttribute("aria-describedby")!}`);
    expect(help?.textContent).toContain("RFC 5545");
  });

  it("keeps an unparsable interval out of the rule and leaves the control showing it", () => {
    const onChange = vi.fn();
    const container = mount(<RecurrenceEditor value="FREQ=WEEKLY;INTERVAL=3" onChange={onChange} />);

    // Above MAX_RECURRENCE_INTERVAL, and a non-number: neither may reach the
    // caller as a rule the shared schema would then have to reject.
    typeInterval(container, String(MAX_RECURRENCE_INTERVAL + 1));
    typeInterval(container, "not-a-number");
    expect(onChange).not.toHaveBeenCalled();
  });
});

/**
 * The interval control, found through whichever unit its label currently
 * names — the label is the only handle the reader has on it.
 */
function intervalControl(container: HTMLElement): HTMLInputElement {
  const label = labelNames(container).find((name) => name.startsWith("Repeat every ("));
  if (!label) throw new Error("no interval control is on the page");
  return controlFor(container, label);
}

/** Types a value into the interval control the way the browser would. */
function typeInterval(container: HTMLElement, value: string): void {
  const interval = intervalControl(container);
  interval.value = value;
  void act(() => {
    interval.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
