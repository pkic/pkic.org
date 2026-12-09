import { describe, expect, it } from "vitest";
import { formAnswersContract } from "../assets/shared/schemas/form-answer-contract";
import { formDefinitionCreateSchema } from "../assets/shared/schemas/forms";
import { membershipApplicationFormDefinitionUpdateSchema } from "../assets/shared/schemas/membership-application-form";

const text = { key: "reason", label: "Reason", fieldType: "text" as const, required: false, validation: null };
const choice = {
  key: "track",
  label: "Track",
  fieldType: "select" as const,
  required: true,
  options: [{ value: "a", label: "A", active: true }],
};
const remote = { ...text, key: "remote_note", validation: { showWhen: { dayAttendanceIn: ["remote"] } } };

describe("the answer contract generated from form fields", () => {
  it("keeps only the answers given, each in the shape its field stores", () => {
    expect(formAnswersContract([text]).parse({})).toEqual({});
    expect(formAnswersContract([text, choice]).parse({ reason: "  Because ", track: "a", other: "x" })).toEqual({
      reason: "Because",
      track: "a",
    });
  });

  it("refuses each answer under its own field key, in the answer rules' words", () => {
    const refused = formAnswersContract([text, choice]).safeParse({ track: "z" });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues.map((issue) => [issue.path.join("."), issue.message])).toEqual([
      ["track", "Track must be one of the configured options"],
    ]);
  });

  it("does not ask a question its visibility rules hide", () => {
    expect(formAnswersContract([remote]).parse({ remote_note: "hello" })).toEqual({});
    expect(formAnswersContract([remote], { dayAttendanceTypes: ["remote"] }).parse({ remote_note: "hello" })).toEqual({
      remote_note: "hello",
    });
  });
});

describe("web address answers", () => {
  const contract = formAnswersContract([{ key: "website", label: "Website", fieldType: "url", required: true }]);

  it.each([
    ["example.com", "https://example.com/"],
    ["  www.example.com/about?x=1#team  ", "https://www.example.com/about?x=1#team"],
    ["//example.com", "https://example.com/"],
    ["http://example.com", "http://example.com/"],
    ["https://example.com", "https://example.com/"],
    ["example.com:8080", "https://example.com:8080/"],
    ["www.example.com:8443/apply", "https://www.example.com:8443/apply"],
    ["https:example.com", "https://example.com/"],
    ["https:/example.com", "https://example.com/"],
    ["https://192.0.2.1", "https://192.0.2.1/"],
    ["https://[2001:db8::1]", "https://[2001:db8::1]/"],
    ["https://пример.рф", "https://xn--e1afmkfd.xn--p1ai/"],
    ["пример.рф", "https://xn--e1afmkfd.xn--p1ai/"],
    ["https://example.com./", "https://example.com./"],
    ["https://some_host.example/", "https://some_host.example/"],
  ])("normalizes %s before storing it", (website, expected) => {
    expect(contract.parse({ website })).toEqual({ website: expected });
  });

  it.each([
    undefined,
    null,
    "",
    "  ",
    "not a website",
    "Acme",
    "https://Acme",
    "javascript:1",
    "/about",
    "person@example.com",
    "javascript:alert(1)",
    "ftp://example.com",
    "https://user:password@example.com",
  ])("refuses an absent or invalid web address (%j) under its field key", (website) => {
    const checked = contract.safeParse({ website });
    expect(checked.success).toBe(false);
    expect(checked.error?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: ["website"] })]));
  });
});

it("applies URL length and pattern rules to the trimmed response", () => {
  const contract = formAnswersContract([
    {
      key: "website",
      label: "Website",
      fieldType: "url",
      required: true,
      validation: { minLength: 11, maxLength: 11, pattern: "^example\\.com$" },
    },
  ]);
  expect(contract.parse({ website: "  example.com  " })).toEqual({ website: "https://example.com/" });
  expect(contract.safeParse({ website: "a.test" }).success).toBe(false);
  expect(contract.safeParse({ website: "long.example.com" }).success).toBe(false);
});

describe("a question that depends on another answer", () => {
  const attended = {
    ...choice,
    key: "attended",
    options: ["In person", "Virtually"],
  };
  const venue = {
    key: "venue",
    label: "Venue",
    fieldType: "number" as const,
    required: true,
    validation: { uiWidget: "rating_stars", showWhen: { answer: { field: "attended", in: ["In person"] } } },
  };
  const why = { ...text, key: "why", validation: { showWhen: { answer: { field: "venue", in: ["1", "2"] } } } };
  const contract = formAnswersContract([attended, venue, why]);

  it("is required and kept only while it is asked", () => {
    expect(contract.safeParse({ attended: "In person" }).error?.issues[0]).toMatchObject({
      path: ["venue"],
      message: "Venue is required",
    });
    expect(contract.parse({ attended: "Virtually", venue: 2 })).toEqual({ attended: "Virtually" });
  });

  it("is not asked because of an answer to a question that is itself hidden", () => {
    expect(contract.parse({ attended: "In person", venue: 2, why: "Cold" })).toEqual({
      attended: "In person",
      venue: 2,
      why: "Cold",
    });
    expect(contract.parse({ attended: "Virtually", venue: 2, why: "Cold" })).toEqual({ attended: "Virtually" });
  });

  it("reads the answer it depends on as that answer is kept", () => {
    expect(contract.safeParse({ attended: " In person " }).error?.issues[0]).toMatchObject({ path: ["venue"] });
    expect(contract.parse({ attended: " In person ", venue: 2 })).toEqual({ attended: "In person", venue: 2 });
    const consent = { key: "consent", label: "Consent", fieldType: "boolean" as const, required: false };
    const detail = { ...text, key: "detail", validation: { showWhen: { answer: { field: "consent", in: ["true"] } } } };
    expect(formAnswersContract([consent, detail]).parse({ consent: "on", detail: "Yes" })).toEqual({
      consent: true,
      detail: "Yes",
    });
  });
});

describe("authoring a question that depends on another", () => {
  const draft = (answer: { field: string; in: string[] }, order: [number, number] = [10, 20]) =>
    formDefinitionCreateSchema
      .safeParse({
        key: "survey",
        purpose: "survey",
        title: "Survey",
        fields: [
          { key: "attended", label: "Attended", fieldType: "select", options: ["In person"], sortOrder: order[0] },
          { key: "notes", label: "Notes", fieldType: "text", sortOrder: 1 },
          {
            key: "venue",
            label: "Venue",
            fieldType: "number",
            sortOrder: order[1],
            validation: { uiWidget: "rating_stars", showWhen: { answer } },
          },
        ],
      })
      .error?.issues.map((issue) => [issue.path.join("."), issue.message]);

  it("accepts answers an earlier question offers and refuses conditions that could never hold", () => {
    const path = "fields.2.validation.showWhen";
    expect(draft({ field: "attended", in: ["In person"] })).toBeUndefined();
    expect(draft({ field: "attended", in: ["Online"] })).toEqual([
      [path, "Choose answers that the other question offers"],
    ]);
    expect(draft({ field: "notes", in: ["x"] })).toEqual([[path, "Depend on a question with a fixed set of answers"]]);
    expect(draft({ field: "attended", in: ["In person"] }, [20, 10])).toEqual([
      [path, "Depend on a question that comes before this one"],
    ]);
  });

  it("holds the membership application to the same conditions, with its own identity questions", () => {
    const update = (fields: unknown[]) =>
      membershipApplicationFormDefinitionUpdateSchema
        .safeParse({
          expectedUpdatedAt: "2026-12-01T00:00:00.000Z",
          fields: [{ key: "organization_website", label: "Website", fieldType: "url", sortOrder: 0 }, ...fields],
        })
        .error?.issues.map((issue) => [issue.path.join("."), issue.message]);
    const organization = { key: "organization", label: "Organization", fieldType: "text", sortOrder: 10 };
    const size = {
      key: "size",
      label: "Size",
      fieldType: "text",
      required: true,
      sortOrder: 20,
      validation: { showWhen: { answer: { field: "kind", in: ["Company"] } } },
    };
    expect(update([organization])).toBeUndefined();
    expect(update([organization, size])).toEqual([
      ["fields.2.validation.showWhen", "Depend on a question that comes before this one"],
    ]);
  });
});
