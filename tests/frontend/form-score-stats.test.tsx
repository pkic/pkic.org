// @vitest-environment jsdom
import { render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { FormResponseStats, type ServerFieldStat } from "../../assets/ts/components/forms/FormResponseStats";
import { field } from "./helpers/form-response-fixtures";

let root: HTMLElement;
function mount(node: ComponentChild): HTMLElement {
  root = document.createElement("div");
  document.body.append(root);
  void act(() => render(node, root));
  return root;
}
afterEach(() => {
  void act(() => render(null, root));
  root.remove();
});

describe("questions that ask for a score", () => {
  const score = (key: string, uiWidget: "nps" | "rating_stars", block?: string) =>
    field({ key, label: key, fieldType: "number", options: null, validation: { uiWidget, block } });
  const stat = (fieldKey: string, counts: Array<[string, number]>): ServerFieldStat => ({
    fieldKey,
    totalAnswers: counts.reduce((sum, [, count]) => sum + count, 0),
    uniqueAnswers: counts.length,
    entries: counts.map(([label, count]) => ({ label, count, percent: 0, weight: 0 })),
  });

  it("says the average and the recommendation score, and shows every score in order", () => {
    const root = mount(
      <FormResponseStats
        fields={[score("recommend", "nps")]}
        stats={[
          stat("recommend", [
            ["10", 5],
            ["7", 3],
            ["2", 2],
          ]),
        ]}
        total={10}
      />,
    );
    expect(root.textContent).toContain("10 answers · average 7.5 · recommendation score (NPS) +30");
    expect([...root.querySelectorAll(".pk-chart__bar-label")].map((label) => label.textContent)).toEqual(
      Array.from({ length: 11 }, (_, value) => String(value)),
    );
  });

  it("compares questions asked together in one table instead of a chart each", () => {
    const root = mount(
      <FormResponseStats
        fields={[
          score("Sessions", "rating_stars", "Rate these"),
          score("Venue", "rating_stars", "Rate these"),
          score("Food", "rating_stars", "Rate these"),
        ]}
        stats={[
          stat("Sessions", [
            ["5", 1],
            ["4", 1],
          ]),
          stat("Venue", [["3", 4]]),
        ]}
        total={5}
      />,
    );
    const rows = [...root.querySelectorAll("tbody tr")].map((row) =>
      [...row.querySelectorAll("td, th")].map((cell) => cell.textContent),
    );
    expect(root.querySelector("caption")?.textContent).toBe("Rate these");
    expect(rows).toEqual([
      ["QuestionSessions", "Average4.5", "Answers2"],
      ["QuestionVenue", "Average3", "Answers4"],
      ["QuestionFood", "Average—", "Answers—"],
    ]);
    expect(root.querySelector(".pk-chart__bar-label")).toBeNull();
  });

  it("averages only the scores when the question once took written answers", () => {
    const root = mount(
      <FormResponseStats
        fields={[score("Sessions", "rating_stars")]}
        stats={[
          stat("Sessions", [
            ["5", 1],
            ["Excellent", 3],
            ["4", 1],
          ]),
        ]}
        total={5}
      />,
    );
    expect(root.textContent).toContain("average 4.5");
  });

  it("gives the recommendation score of a 0 to 10 question asked with others", () => {
    const root = mount(
      <FormResponseStats
        fields={[score("Event", "nps", "Rate these"), score("Venue", "rating_stars", "Rate these")]}
        stats={[
          stat("Event", [
            ["10", 3],
            ["2", 1],
          ]),
          stat("Venue", [["4", 2]]),
        ]}
        total={4}
      />,
    );
    const rows = [...root.querySelectorAll("tbody tr")].map((row) =>
      [...row.querySelectorAll("td, th")].map((cell) => cell.textContent),
    );
    expect(rows).toEqual([
      ["QuestionEvent", "Average8", "Recommendation score (NPS)+50", "Answers4"],
      ["QuestionVenue", "Average4", "Recommendation score (NPS)—", "Answers2"],
    ]);
  });
});

describe("choices asked together", () => {
  const choice = (key: string) =>
    field({
      key,
      label: key,
      options: [
        { value: "yes", label: "Yes", active: true },
        { value: "maybe", label: "Maybe", active: false },
      ],
      validation: { block: "Would you come back?" },
    });
  const stat = (fieldKey: string, label: string): ServerFieldStat => ({
    fieldKey,
    totalAnswers: 2,
    uniqueAnswers: 1,
    entries: [{ label, count: 2, percent: 100, weight: 1 }],
  });

  it("are compared in one table while every answer has a column", () => {
    const root = mount(
      <FormResponseStats
        fields={[choice("Talks"), choice("Expo")]}
        stats={[stat("Talks", "Yes"), stat("Expo", "Yes")]}
        total={2}
      />,
    );
    expect(root.querySelector("caption")?.textContent).toBe("Would you come back?");
  });

  it("keep a chart each when an answer is a choice no longer offered", () => {
    const root = mount(
      <FormResponseStats
        fields={[choice("Talks"), choice("Expo")]}
        stats={[stat("Talks", "Yes"), stat("Expo", "Maybe")]}
        total={2}
      />,
    );
    expect(root.querySelector("caption")).toBeNull();
    expect(root.textContent).toContain("Maybe");
  });
});
