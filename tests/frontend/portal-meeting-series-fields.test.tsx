// @vitest-environment jsdom
/**
 * The fields describing a recurring meeting series, shared by the create form
 * and the settings form.
 *
 * What is asserted here is what a visual review cannot see: that every
 * control is reachable through its own label's `for`/`id` pair, that the two
 * ways a field can be taken out of play — the whole form saving, and a
 * schedule already materialized into occurrences — reach exactly the controls
 * they should, and that an edit is reported through the callback rather than
 * written into the draft the component was handed.
 */
import { render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EVENT_VISIBILITY_LABELS } from "../../assets/shared/schemas/event-series";
import type { MeetingSeriesDraft } from "../../assets/ts/member-flows/portal/sections/management/meeting-series-draft";
import { MeetingSeriesFields } from "../../assets/ts/member-flows/portal/sections/management/MeetingSeriesFields";
import { chooseOption, controlFor, groupNames, labelNames, toggleChoice, typeInto } from "./helpers/labeled-control";

function draft(overrides: Partial<MeetingSeriesDraft> = {}): MeetingSeriesDraft {
  return {
    name: "Architecture call",
    profileKey: "meeting",
    startsAt: "2026-09-01T15:00",
    recurrenceRule: "FREQ=WEEKLY;INTERVAL=1",
    timezone: "Europe/Amsterdam",
    durationMinutes: 60,
    location: "Online",
    providerJoinUrl: "",
    registrationPolicy: "no_registration",
    visibility: "group_members",
    memberEligibility: "owner_group",
    guestPolicy: "occurrence_invitation",
    meetingEntryPolicy: { authentication: "remember_browser", rememberDays: 30 },
    reminderPolicy: { enabled: true, minutesBefore: 15, delivery: "personal" },
    ...overrides,
  };
}

let container: HTMLElement | null = null;

function mount(node: ComponentChild): HTMLElement {
  container = document.createElement("div");
  document.body.append(container);
  void act(() => render(node, container!));
  return container;
}

function mountFields(props: Partial<Parameters<typeof MeetingSeriesFields>[0]> = {}): HTMLElement {
  return mount(<MeetingSeriesFields draft={draft()} settingsOpen onChange={vi.fn()} {...props} />);
}

/** The labels this component owns, without the ones its children bring. */
const OWN_LABELS = [
  "Meeting name",
  "First meeting",
  "Duration",
  "Meeting link",
  "Location (optional)",
  "Who can see this meeting",
  "Registration",
  "External guests",
  "Minutes before the meeting",
  "Reminder delivery",
  "Confirm identity when joining",
  "Remember for (days)",
  "Meeting type",
];

afterEach(() => {
  if (container) {
    void act(() => render(null, container!));
    container.remove();
    container = null;
  }
});

describe("meeting series fields", () => {
  it("names every control through its own label, and marks the ones a series cannot be without", () => {
    const page = mountFields();

    for (const label of OWN_LABELS) {
      // Resolved through the `for`/`id` pair itself, so the lookup fails
      // exactly when the labeling contract is broken.
      expect(controlFor(page, label).id).toBeTruthy();
    }
    // The child components still bring their own named controls.
    expect(labelNames(page)).toContain("Time zone");

    // A series with no name, no first occurrence and no length is not a
    // series, and those three are the three the markup announces as required.
    const required = [...page.querySelectorAll<HTMLElement>("[required]")].map((control) => control.id);
    expect(required).toContain(controlFor(page, "Meeting name").id);
    expect(required).toContain(controlFor(page, "First meeting").id);
    expect(required).toContain(controlFor(page, "Duration").id);
    expect(page.textContent).toContain("(required)");

    // Nothing is announced as invalid before anything has been checked.
    expect(page.querySelector("[aria-invalid]")).toBeNull();
  });

  it("shows each policy by the words it means rather than by its stored value", () => {
    const page = mountFields();

    const visibility = controlFor<HTMLSelectElement>(page, "Who can see this meeting");
    expect(visibility.value).toBe("group_members");
    expect(visibility.selectedOptions[0]?.textContent).toBe(EVENT_VISIBILITY_LABELS.group_members);

    expect(groupNames(page)).toContain("Who can attend");
    expect(controlFor(page, "Members of this group").checked).toBe(true);
    expect(controlFor(page, "Anyone").checked).toBe(false);

    const guests = controlFor<HTMLSelectElement>(page, "External guests");
    expect(guests.selectedOptions[0]?.textContent).toBe("Invite per occurrence");
  });

  it("reports an edit through the callback rather than mutating the draft it was given", async () => {
    const onChange = vi.fn();
    const given = draft();
    const page = mount(<MeetingSeriesFields draft={given} settingsOpen onChange={onChange} />);

    await typeInto(controlFor(page, "Meeting name"), "Renamed call");

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toMatchObject({ name: "Renamed call", location: "Online" });
    expect(given.name).toBe("Architecture call");
  });

  it("reports a duration as a number, which is what the series contract stores", async () => {
    const onChange = vi.fn();
    const page = mountFields({ onChange });

    await chooseOption(controlFor(page, "Duration"), "90");

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toMatchObject({ durationMinutes: 90 });
    // A select hands back a string; the draft must not carry one.
    expect(typeof (onChange.mock.calls[0]![0] as MeetingSeriesDraft).durationMinutes).toBe("number");
  });

  it("asks for the minutes of an unusual length and keeps the field while they are typed", async () => {
    const onChange = vi.fn();
    const page = mountFields({ onChange });
    expect(labelNames(page)).not.toContain("Length in minutes");

    await chooseOption(controlFor(page, "Duration"), "other");
    await typeInto(controlFor(page, "Length in minutes"), "75");

    expect(onChange.mock.calls.at(-1)?.[0]).toMatchObject({ durationMinutes: 75 });
    expect(labelNames(page)).toContain("Length in minutes");
  });

  it("reads the schedule back as a sentence and says nothing while the zone is half typed", () => {
    const summary = (overrides: Partial<MeetingSeriesDraft>) => {
      const page = mountFields({ draft: draft(overrides) });
      const text = page.querySelector(".pk-meeting-fields__schedule")?.textContent ?? null;
      void act(() => render(null, page));
      page.remove();
      return text;
    };

    // 2026-09-01 is a Tuesday.
    const weekly = summary({});
    expect(weekly).toContain("Every week on Tuesday");
    expect(weekly).toContain("15:00");
    expect(weekly).toContain("16:00");
    expect(weekly).toContain("Amsterdam time");
    expect(summary({ recurrenceRule: "FREQ=DAILY;COUNT=1" })).toMatch(/^Once, on /);
    expect(summary({ timezone: "Europe/Amst" })).toBeNull();
    expect(summary({ startsAt: "" })).toBeNull();

    // Past midnight the length says it; two dates would read as one meeting.
    const late = summary({ startsAt: "2026-09-01T23:30" });
    expect(late).toContain("23:30 Amsterdam time for 1 hour");
    expect(late?.match(/2026/g)).toHaveLength(1);
    // The rule skips a month that has no such day.
    const monthly = "FREQ=MONTHLY;INTERVAL=1";
    expect(summary({ recurrenceRule: monthly, startsAt: "2026-08-31T15:00" })).toContain("Months without day 31");
    expect(summary({ recurrenceRule: monthly, startsAt: "2026-08-28T15:00" })).not.toContain("Months without");
  });

  it("changes who can attend without changing who can see the meeting", async () => {
    const onChange = vi.fn();
    const page = mountFields({ onChange });

    await toggleChoice(controlFor(page, "Anyone"));

    expect(onChange.mock.calls[0]?.[0]).toMatchObject({
      memberEligibility: "public",
      visibility: "group_members",
      guestPolicy: "occurrence_invitation",
    });
  });

  it("takes every control out of play while the form that holds it is saving", () => {
    const page = mountFields({ disabled: true });

    for (const label of OWN_LABELS) {
      expect(controlFor(page, label).matches(":disabled")).toBe(true);
    }
    expect(controlFor(page, "Time zone").matches(":disabled")).toBe(true);
  });

  it("locks only the schedule once occurrences exist, leaving the mutable policy editable", () => {
    const page = mountFields({ scheduleLocked: true });

    // The schedule is what generated occurrences depend on, so it is what
    // freezes — including the two controls the child components own.
    for (const label of ["First meeting", "Duration"]) {
      expect(controlFor(page, label).matches(":disabled")).toBe(true);
    }
    expect(controlFor(page, "Time zone").matches(":disabled")).toBe(true);
    expect(controlFor(page, "Repeats").matches(":disabled")).toBe(true);

    // Everything else stays editable: a locked schedule is not a locked
    // series.
    for (const label of [
      "Meeting name",
      "Members of this group",
      "Meeting link",
      "Location (optional)",
      "Who can see this meeting",
      "Registration",
      "External guests",
      "Meeting type",
    ]) {
      expect(controlFor(page, label).matches(":disabled")).toBe(false);
    }
  });

  it("folds the settings that have a default and says whether they still hold it", () => {
    const page = mountFields({ settingsOpen: false });
    const fold = page.querySelector<HTMLButtonElement>(".pk-fold__summary")!;
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    // This draft turned registration off, so the closed fold must not claim defaults.
    expect(fold.textContent).toContain("Changed from the defaults");
    expect(controlFor(page, "Registration").closest("[hidden]")).not.toBeNull();
    expect(controlFor(page, "Meeting link").closest("[hidden]")).toBeNull();

    void act(() => render(null, page));
    page.remove();
    const untouched = mountFields({ settingsOpen: false, draft: draft({ registrationPolicy: "automatic" }) });
    expect(untouched.querySelector(".pk-fold__summary")?.textContent).toContain("Default settings");
  });

  it("says that a saved link exists, because the link itself is never sent back", () => {
    const page = mountFields({ linkSaved: true });
    const help = page.querySelector(`#${controlFor(page, "Meeting link").getAttribute("aria-describedby")!}`);
    expect(help?.textContent).toContain("already saved");
  });
});
