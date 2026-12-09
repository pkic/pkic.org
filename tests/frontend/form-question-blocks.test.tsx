// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FormField } from "../../assets/ts/shared/types";
import { formFieldOptionsSchema, type FormFieldRules } from "../../assets/shared/schemas/form-field-rules";
import { CustomFieldList, readCustomFieldValues } from "../../assets/ts/shared/widgets/custom-fields";

function question(
  key: string,
  fieldType: FormField["fieldType"],
  validation: FormFieldRules,
  options?: string[],
): FormField {
  return {
    key,
    label: key,
    fieldType,
    required: false,
    sortOrder: 0,
    optionSource: null,
    options: options ? formFieldOptionsSchema.parse(options) : null,
    validation,
  };
}

const ATTENDED = question("attended", "select", { uiWidget: "radios" }, ["In person", "Virtually", "Both"]);
const stars = (key: string, answers?: string[]) =>
  question(key, "number", {
    uiWidget: "rating_stars",
    block: "How would you rate these?",
    ...(answers ? { showWhen: { answer: { field: "attended", in: answers } } } : {}),
  });

let form: HTMLFormElement;
const show = (fields: FormField[], props: Partial<Parameters<typeof CustomFieldList>[0]> = {}) =>
  act(() =>
    render(
      <CustomFieldList
        fields={fields.map((field, sortOrder) => ({ ...field, sortOrder }))}
        context={{ dayAttendance: [] }}
        {...props}
      />,
      form,
    ),
  );
const pick = (name: string, value: string) =>
  act(() => form.querySelector<HTMLInputElement>(`input[name="custom.${name}"][value="${value}"]`)!.click());
const rows = (root: ParentNode = form) =>
  [...root.querySelectorAll<HTMLElement>("[data-custom-field-key]")].map((row) => row.dataset.customFieldKey);

beforeEach(() => {
  form = document.createElement("form");
  document.body.append(form);
});
afterEach(() => {
  void act(() => render(null, form));
  form.remove();
});

describe("questions that depend on another answer", () => {
  const fields = [
    ATTENDED,
    stars("Sessions"),
    stars("Venue", ["In person", "Both"]),
    stars("Room", ["Virtually", "Both"]),
  ];

  it("joins and leaves the form as the answer changes, and takes its own answer along", async () => {
    await show(fields);
    expect(rows()).toEqual(["attended", "Sessions"]);
    await pick("attended", "In person");
    expect(rows()).toEqual(["attended", "Sessions", "Venue"]);
    await pick("Venue", "4");
    await pick("Sessions", "5");
    expect(readCustomFieldValues(form)).toEqual({ attended: "In person", Sessions: 5, Venue: 4 });
    await pick("attended", "Virtually");
    expect(rows()).toEqual(["attended", "Sessions", "Room"]);
    expect(readCustomFieldValues(form)).toEqual({ attended: "Virtually", Sessions: 5 });
  });

  it("opens on the questions the saved answers call for, and tells the form when a saved answer returns", async () => {
    const seen: unknown[] = [];
    form.addEventListener("change", () => seen.push(readCustomFieldValues(form)));
    await show(fields, { initialValues: { attended: "Both", Venue: 3, Room: 2 } });
    expect(rows()).toEqual(["attended", "Sessions", "Venue", "Room"]);
    expect(readCustomFieldValues(form)).toEqual({ attended: "Both", Venue: 3, Room: 2 });
    await pick("attended", "Virtually");
    await pick("attended", "Both");
    expect(seen.at(-1)).toEqual({ attended: "Both", Venue: 3, Room: 2 });
  });

  const typeInto = (key: string, value: string) => {
    form.querySelector<HTMLTextAreaElement>(`textarea[name="custom.${key}"]`)!.value = value;
  };
  const comment = (validation: FormFieldRules = {}) => question("comment", "textarea", validation);

  it("keeps what was typed in a later question when an earlier one leaves", async () => {
    const followup = question("followup", "text", { showWhen: { answer: { field: "attended", in: ["In person"] } } });
    await show([ATTENDED, followup, comment()]);
    await pick("attended", "In person");
    typeInto("comment", "Kept");
    await pick("attended", "Virtually");
    expect(rows()).toEqual(["attended", "comment"]);
    expect(readCustomFieldValues(form)).toEqual({ attended: "Virtually", comment: "Kept" });
  });

  it("keeps what was typed in a group when the group's first question leaves", async () => {
    await show([ATTENDED, stars("Venue", ["In person"]), comment({ block: "How would you rate these?" })]);
    await pick("attended", "In person");
    typeInto("comment", "Kept");
    await pick("attended", "Virtually");
    expect(rows()).toEqual(["attended", "comment"]);
    expect(readCustomFieldValues(form)).toEqual({ attended: "Virtually", comment: "Kept" });
  });
});

it("asks neighboring questions with one heading as a named group", async () => {
  await show([stars("Sessions"), stars("Speakers"), question("comment", "textarea", {})]);
  const block = form.querySelector(".pk-question-block")!;
  expect(block.querySelector(":scope > legend")?.textContent).toBe("How would you rate these?");
  expect(rows(block)).toEqual(["Sessions", "Speakers"]);
  expect(form.querySelectorAll(".pk-question-block")).toHaveLength(1);
});

it("offers a short choice side by side and reads the chosen words", async () => {
  await show([question("panels", "select", { uiWidget: "segments" }, ["Less", "Same", "More"])]);
  await pick("panels", "More");
  expect(readCustomFieldValues(form)).toEqual({ panels: "More" });
});

describe("words to tap", () => {
  const topics = question("topics", "multi_select", { uiWidget: "chips", maxItems: 2 }, ["A", "B", "C", "D"]);
  const offered = () => [...form.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].map((box) => box.value);
  const tap = (value: string) => act(() => form.querySelector<HTMLInputElement>(`input[value="${value}"]`)!.click());

  it("leads with the person's own choices and keeps the rest behind one button", async () => {
    await show([topics], { firstOptions: { topics: ["C"] }, initialValues: { topics: ["D"] } });
    expect(offered()).toEqual(["C", "D"]);
    await act(() => form.querySelector<HTMLButtonElement>("button")!.click());
    expect(offered()).toEqual(["C", "A", "B", "D"]);
    expect(form.querySelector("button")).toBeNull();
  });

  it("shows everything at once when there is nothing to lead with", async () => {
    await show([topics]);
    expect(offered()).toEqual(["A", "B", "C", "D"]);
  });

  it("stops at the most that may be chosen and says how to go on", async () => {
    await show([topics]);
    await tap("A");
    await tap("B");
    await tap("C");
    expect(readCustomFieldValues(form)).toEqual({ topics: ["A", "B"] });
    expect(form.querySelector("[role=status]")?.textContent).toBe("2 of 2 chosen. Remove one to choose another.");
    await tap("A");
    await tap("C");
    expect(readCustomFieldValues(form)).toEqual({ topics: ["B", "C"] });
  });

  it("leaves a form reading the boxes on the click with the choice it refused left out", async () => {
    const seen: unknown[] = [];
    form.addEventListener("click", () => seen.push(readCustomFieldValues(form)));
    await show([topics]);
    await tap("A");
    await tap("B");
    await tap("C");
    expect(seen.at(-1)).toEqual({ topics: ["A", "B"] });
  });

  it("does not count a choice that an edit took away", async () => {
    await show([topics]);
    await tap("A");
    await tap("B");
    await show([{ ...topics, options: formFieldOptionsSchema.parse(["B", "C", "D"]) }]);
    await tap("C");
    expect(readCustomFieldValues(form)).toEqual({ topics: ["B", "C"] });
  });
});
