import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  effectivePresentationDeadline,
  effectivePresentationDeadlineSql,
  eventPresentationDeadline,
} from "../functions/_lib/services/presentation-deadline";
import { buildEventEmailVariables } from "../functions/_lib/email/event-email-variables";

const settingsCases = [
  "{}",
  "not json",
  "null",
  '{"proposal":null}',
  '{"proposal":{"presentationDeadline":"2027-03-01T16:00:00.000Z"}}',
  '{"proposal":{"presentationDeadline":"2027-03-01 16:00:00"}}',
  '{"proposal":{"presentationDeadline":"2027-03-01T16:00:00Z"}}',
  '{"proposal":{"presentationDeadline":""}}',
  '{"proposal":{"presentationDeadline":1700000000}}',
  '{"proposal":{"presentationDeadline":null}}',
];
const proposalCases = [null, "", "2027-02-20T09:00:00.000Z"];

describe("presentation upload deadline", () => {
  it("resolves the effective deadline in SQL exactly as in TypeScript", async () => {
    const cases = settingsCases.flatMap((settingsJson) =>
      proposalCases.map((proposalDeadline) => ({ settingsJson, proposalDeadline })),
    );
    const sql = `SELECT ${effectivePresentationDeadlineSql("sp", "e")} AS deadline
      FROM (SELECT ? AS presentation_deadline) sp, (SELECT ? AS settings_json) e`;
    const results = await env.DB.batch(
      cases.map(({ settingsJson, proposalDeadline }) => env.DB.prepare(sql).bind(proposalDeadline, settingsJson)),
    );
    const mismatches = cases.filter(({ settingsJson, proposalDeadline }, index) => {
      const fromSql = (results[index]?.results?.[0] as { deadline: string | null } | undefined)?.deadline ?? null;
      return fromSql !== effectivePresentationDeadline(proposalDeadline, settingsJson);
    });
    expect(mismatches).toEqual([]);
  });

  it("prefers the proposal's own deadline over the event's", () => {
    const settings = '{"proposal":{"presentationDeadline":"2027-03-01T16:00:00.000Z"}}';
    expect(eventPresentationDeadline(settings)).toBe("2027-03-01T16:00:00.000Z");
    expect(effectivePresentationDeadline(null, settings)).toBe("2027-03-01T16:00:00.000Z");
    expect(effectivePresentationDeadline("2027-02-20T09:00:00.000Z", settings)).toBe("2027-02-20T09:00:00.000Z");
    expect(effectivePresentationDeadline(null, "{}")).toBeNull();
  });

  it("offers every event email the event's deadline in the event's zone, and nothing when unset", () => {
    const event = { name: "Summit", slug: "summit", base_path: null, starts_at: null, timezone: "Europe/Amsterdam" };
    const withDeadline = buildEventEmailVariables(
      { ...event, settings_json: '{"proposal":{"presentationDeadline":"2027-03-01T16:00:00.000Z"}}' },
      "https://pkic.org",
    );
    expect(withDeadline.presentationUploadDeadline).toEqual({
      __pkicEmailInstant: "2027-03-01T16:00:00.000Z",
      timeZone: "Europe/Amsterdam",
    });
    expect(
      buildEventEmailVariables({ ...event, settings_json: "{}" }, "https://pkic.org").presentationUploadDeadline,
    ).toBe("");
  });
});
