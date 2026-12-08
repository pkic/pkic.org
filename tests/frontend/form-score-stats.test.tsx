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
});
