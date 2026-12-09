// @vitest-environment jsdom
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eventSurveyStarter } from "../../assets/shared/event-survey-starter";
import { eventEmailCampaignPreviewInputSchema } from "../../assets/shared/schemas/event-email-campaigns";
import { eventSurveyAnswersSchema, type EventSurveyResponse } from "../../assets/shared/schemas/event-surveys";
import { formFieldOptionsSchema } from "../../assets/shared/schemas/form-field-rules";
import { formDefinitionCreateSchema, type FormFieldDefinition } from "../../assets/shared/schemas/forms";
import { EventEmailCampaign } from "../../assets/ts/components/events/EventEmailCampaign";
import { fieldDraftToInput, fieldToDraft } from "../../assets/ts/components/forms/form-field-draft";
import { FormDefinitionEditor } from "../../assets/ts/components/forms/FormDefinitionEditor";
import { FormResultsWithoutNames } from "../../assets/ts/components/forms/FormResultsWithoutNames";
import { SurveyCard } from "../../assets/ts/event-flows/SurveyCard";
import {
  CAMPAIGN_PATH,
  EVENT_PATH,
  PREVIEW_BODY,
  clickButton,
  composeAndPreview,
  json,
  mount,
  settle,
  stubCampaignFetch,
  unmountComposers,
} from "./helpers/event-email-campaign";
import { controlFor, labelNames } from "./helpers/labeled-control";

afterEach(unmountComposers);

const SURVEY_ID = "30000000-0000-4000-8000-000000000001";

const starter = eventSurveyStarter({
  slug: "conference",
  name: "Conference",
  topics: ["Algorithms", "Migration"],
  topicsField: "interests",
});
const fields: FormFieldDefinition[] = (starter.fields ?? []).map((field, index) => ({
  id: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  key: field.key,
  label: field.label,
  fieldType: field.fieldType,
  required: field.required ?? false,
  options: field.options ? formFieldOptionsSchema.parse(field.options) : null,
  optionSource: null,
  validation: field.validation ?? null,
  sortOrder: (index + 1) * 10,
  updatedAt: "2026-12-08T09:00:00.000Z",
  archivedAt: null,
}));

const survey: EventSurveyResponse = {
  event: { name: "Conference", path: "/events/2026/conference/" },
  survey: { title: starter.title, description: "About three minutes.", fields },
  window: { state: "open", opensAt: null, closesAt: null },
  answered: false,
  answers: { attended: "Virtually" },
  firstOptions: { topics: ["Migration"] },
};

function stubSurvey(read: () => Response, save: () => Response = () => json({ success: true })) {
  const saved: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      if (init.method !== "PUT") return read();
      saved.push(eventSurveyAnswersSchema.parse(JSON.parse(String(init.body))));
      return save();
    }),
  );
  return saved;
}

async function open(read: () => Response, save?: () => Response) {
  const saved = stubSurvey(read, save);
  const page = mount(<SurveyCard apiBase="/api/v1" token="link" />);
  await settle();
  return { page, saved };
}

function pick(page: HTMLElement, name: string, value: string) {
  const choice = [...page.querySelectorAll<HTMLInputElement>(`input[name="custom.${name}"]`)].find(
    (input) => input.value === value,
  );
  if (!choice) throw new Error(`No choice ${value} for ${name}`);
  return act(async () => choice.click());
}

const asks = (page: HTMLElement, name: string) => page.querySelector(`[name="custom.${name}"]`) !== null;

describe("the survey a personal link opens", () => {
  it("starts from the registration, asks what fits it, and saves what was answered", async () => {
    const { page, saved } = await open(() => json(survey));
    expect(page.querySelector("h2")?.textContent).toBe("Your feedback on Conference");
    expect(page.textContent).toContain("Organizers see totals and comments, not who gave which answer.");
    expect([asks(page, "rate_virtual_room"), asks(page, "rate_venue")]).toEqual([true, false]);
    expect([...page.querySelectorAll("button")].some((button) => button.textContent === "Show all topics")).toBe(true);

    await clickButton(page, "Send answers");
    expect(saved).toEqual([]);
    expect(page.querySelector("[aria-invalid=true], .pk-field--error, [data-state=error]")).not.toBeNull();

    await pick(page, "attended", "In person");
    expect([asks(page, "rate_virtual_room"), asks(page, "rate_venue")]).toEqual([false, true]);
    await pick(page, "recommend", "9");
    await pick(page, "rate_venue", "4");
    await clickButton(page, "Send answers");
    await settle();
    expect(saved).toEqual([{ answers: { recommend: 9, attended: "In person", rate_venue: 4 } }]);
    expect(document.activeElement?.textContent).toBe("Thank you");

    await clickButton(page, "Change my answers");
    expect(page.querySelector<HTMLInputElement>('input[name="custom.recommend"]:checked')?.value).toBe("9");
    expect([...page.querySelectorAll("button")].some((button) => button.textContent === "Save changes")).toBe(true);
  });

  it("keeps the answers on the page when they could not be saved", async () => {
    const { page } = await open(
      () => json(survey),
      () => json({ error: { code: "INTERNAL_ERROR", message: "Broken" } }, 500),
    );
    await pick(page, "recommend", "7");
    await clickButton(page, "Send answers");
    await settle();
    expect(page.querySelector('[role="alert"]')).not.toBeNull();
    expect(page.querySelector<HTMLInputElement>('input[name="custom.recommend"]:checked')?.value).toBe("7");
  });

  it.each([
    [404, "This link does not open a survey"],
    [410, "This survey link has expired"],
    [503, "The survey did not load"],
  ])("explains a link the server answers with %s", async (status, title) => {
    const { page } = await open(() => json({ error: { code: "X", message: "x" } }, status));
    expect(page.textContent).toContain(title);
    expect(page.querySelector("form")).toBeNull();
  });

  it("drops a chosen topic the survey no longer offers, so another can be chosen", async () => {
    const chosen = { ...survey, answered: true, answers: { recommend: 8, topics: ["Migration", "Retired"] } };
    const { page, saved } = await open(() => json(chosen));
    expect(page.textContent).toContain("1 of 5 chosen");
    await clickButton(page, "Save changes");
    await settle();
    expect(saved).toEqual([{ answers: { recommend: 8, topics: ["Migration"] } }]);
  });

  it("sends a web address as it was typed, so the server's length rule reads the same text", async () => {
    const site: FormFieldDefinition = {
      ...fields[0],
      key: "site",
      label: "Your site",
      fieldType: "url",
      required: true,
      options: null,
      validation: { maxLength: 15 },
    };
    const typed = { ...survey, survey: { ...survey.survey, fields: [site] }, answers: { site: "example.com" } };
    const { page, saved } = await open(() => json(typed));
    await clickButton(page, "Send answers");
    await settle();
    expect(saved).toEqual([{ answers: { site: "example.com" } }]);
  });

  it("takes no answers once closed", async () => {
    const { page } = await open(() => json({ ...survey, window: { ...survey.window, state: "closed" } }));
    expect(page.textContent).toContain("This survey is closed");
    expect(page.querySelector("form")).toBeNull();
  });
});

it("asks each registration topic once, even when two choices share a label", () => {
  const twice = eventSurveyStarter({
    slug: "conference",
    name: "Conference",
    topics: ["Migration", "Migration ", "HSMs"],
    topicsField: "interests",
  });
  const parsed = formDefinitionCreateSchema.parse(twice);
  expect(parsed.fields?.find((field) => field.key === "topics")?.options?.map((option) => option.value)).toEqual([
    "Migration",
    "HSMs",
  ]);
});

it("splits results by a question that takes one answer only", () => {
  const several = {
    ...starter,
    fields: starter.fields?.map((field) =>
      field.key === "attended" ? { ...field, fieldType: "multi_select" as const } : field,
    ),
  };
  expect(formDefinitionCreateSchema.safeParse(several).success).toBe(false);
});

it("keeps every rule of the standard questions when an organizer edits them", () => {
  for (const field of fields)
    expect(fieldDraftToInput(fieldToDraft(field), field.sortOrder).validation ?? null, field.key).toEqual(
      field.validation ?? null,
    );
});

it("does not ask a removed question or choice again when the form is edited", () => {
  const [first, second] = fields;
  const options = [
    { value: "Kept", label: "Kept", active: true },
    { value: "Retired", label: "Retired", active: false },
  ];
  expect(fieldToDraft({ ...second, options }).optionsText).toBe("Kept");
  const page = mount(
    <FormDefinitionEditor
      mode="edit"
      detail={{
        form: { key: "survey", purpose: "survey", title: "Survey", description: null, status: "active" },
        fields: [first, { ...second, archivedAt: "2026-12-08T09:00:00.000Z" }],
      }}
      onSave={async () => "survey"}
      onSaved={() => {}}
      onCancel={() => {}}
    />,
  );
  expect(page.innerHTML).toContain(first.label);
  expect(page.innerHTML).not.toContain(second.label);
});

describe("results without names", () => {
  const score = (fieldKey: string, label: string, count: number) => ({
    fieldKey,
    totalAnswers: count,
    uniqueAnswers: 1,
    entries: [{ label, count, percent: 100, weight: 1 }],
  });

  it("says why nothing shows yet", () => {
    const page = mount(
      <FormResultsWithoutNames
        fields={fields}
        results={{ total: 14, stats: [], withoutNames: { minimum: 5, published: false, groups: [] } }}
        endpoint="/responses"
      />,
    );
    expect(page.textContent).toContain("Responses so far: 14");
  });

  it("shows no share for a question too few people answered", () => {
    const page = mount(
      <FormResultsWithoutNames
        fields={fields}
        results={{
          total: 9,
          stats: [
            score("rate_sessions", "4", 9),
            { fieldKey: "next_panels", totalAnswers: 2, uniqueAnswers: 0, entries: [] },
          ],
          withoutNames: {
            minimum: 5,
            published: true,
            groups: [{ label: "Virtually", stats: [score("rate_sessions", "3", 5)] }],
          },
        }}
        endpoint="/responses"
      />,
    );
    const row = (label: string) => [...page.querySelectorAll("tr")].find((line) => line.textContent?.includes(label));
    expect(row("Sessions")?.textContent).toContain("4");
    expect(row("Panels")?.textContent).not.toContain("0%");
    expect(row("Panels")?.textContent).toContain("—");
  });

  it("draws no empty chart for a question left alone in its block", () => {
    const alone = fields.filter((field) => field.key === "recommend" || field.key === "rate_sessions");
    const page = mount(
      <FormResultsWithoutNames
        fields={alone}
        results={{
          total: 9,
          stats: [
            score("recommend", "9", 9),
            { fieldKey: "rate_sessions", totalAnswers: 9, uniqueAnswers: 0, entries: [] },
          ],
          withoutNames: { minimum: 5, published: true, groups: [] },
        }}
        endpoint="/responses"
      />,
    );
    const sessions = alone.find((field) => field.key === "rate_sessions")!;
    expect(page.textContent).not.toContain(sessions.label);
  });
});

describe("inviting people to a survey", () => {
  const registrationsPath = `${EVENT_PATH}/registrations`;
  const compose = async () => {
    const requests = stubCampaignFetch({ previews: () => json(PREVIEW_BODY) });
    const page = mount(
      <EventEmailCampaign
        campaignsPath={CAMPAIGN_PATH}
        daysPath={`${EVENT_PATH}/days`}
        survey={{ placementId: SURVEY_ID, registrationsPath }}
      />,
    );
    await settle();
    return { page, previews: () => requests.filter(({ path }) => path === `${CAMPAIGN_PATH}/previews`) };
  };

  it("starts with a test and asks for the person before anything is prepared", async () => {
    const { page, previews } = await compose();
    expect(labelNames(page)).not.toContain("Audience");
    expect(controlFor<HTMLSelectElement>(page, "Recipients").value).toBe("test");
    await composeAndPreview(page);
    expect(previews()).toEqual([]);
    expect(page.textContent).toContain("Choose a person");
  });

  it("invites all registered attendees only when that is chosen", async () => {
    const { page, previews } = await compose();
    const recipients = controlFor<HTMLSelectElement>(page, "Recipients");
    await act(async () => {
      recipients.value = "everyone";
      recipients.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await composeAndPreview(page);
    expect(eventEmailCampaignPreviewInputSchema.parse(previews()[0]?.body)).toMatchObject({
      sendMode: "personal",
      filter: { audience: "attendees", attendeeStatus: "registered" },
      survey: { placementId: SURVEY_ID },
    });
    expect(previews()[0]?.body).not.toHaveProperty("filter.userIds");
  });
});
