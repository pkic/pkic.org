import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { eventSurveyStarter } from "../assets/shared/event-survey-starter";
import { eventSurveyResponseSchema } from "../assets/shared/schemas/event-surveys";
import { eventEmailCampaignPreviewResponseSchema } from "../assets/shared/schemas/event-email-campaigns";
import {
  formCommentsResponseSchema,
  formSubmissionStatsResponseSchema,
} from "../assets/shared/schemas/form-management";
import { formDefinitionCreateSchema } from "../assets/shared/schemas/forms";
import { materializeQueuedCapabilityLinks } from "../functions/_lib/auth/capability-links";
import { signCapabilityToken } from "../functions/_lib/auth/capability-token";
import { readEventSurvey, saveEventSurveyAnswers } from "../functions/_lib/services/event-surveys/respond";
import { surveyLinkResource } from "../functions/_lib/services/event-surveys/link";
import { dispatchEventEmailCampaignPage } from "../functions/_lib/services/event-email-campaign/dispatch";
import { disclosableParts } from "../functions/_lib/services/form-submissions/results-without-names";
import { updateManagedFormPlacement } from "../functions/_lib/services/forms";
import { prepareFieldReconciliation } from "../functions/_lib/services/forms/field-reconciliation";
import { isStateGuardFailure } from "../functions/_lib/db/authorization-guard";
import { ADMINISTRATOR_FIXTURE_USER_SQL } from "./helpers/administrator";
import { callApi } from "./helpers/app";
import { createAdminSession } from "./helpers/auth";
import { queryAll, seedEventAndAdmin } from "./helpers/context";
import { profileD1Flow } from "./helpers/d1-flow-profile";
import { fixtureDate } from "./helpers/fixture-calendar";
import { seedWorkflowEmailTemplates } from "./helpers/event-workflow";
import { insertUser } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";

const SECRET = env.INTERNAL_SIGNING_SECRET as string;
const EVENT = "/api/v1/events/pqc-2026";
const FORM_KEY = "pqc-2026-survey";
const FORM = `${EVENT}/forms/${FORM_KEY}`;

let admin: string;
let adminId: string;
let eventId: string;
let placementId: string;
let dayIds: string[];

function adminApi(path: string, method = "GET", body?: unknown) {
  return callApi(env, path, {
    method,
    headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const PAST = "2020-01-01T00:00:00.000Z";
function setClosing(closesAt: string | null) {
  return adminApi(`${FORM}/window`, "PATCH", { closesAt });
}

async function readQuestions() {
  const { fields } = await (await adminApi(FORM)).json<{ fields: Array<Record<string, unknown>> }>();
  return {
    fields: fields.map(({ key, label, fieldType, required, sortOrder, options, validation }) => ({
      key,
      label,
      fieldType,
      required,
      sortOrder,
      ...(options ? { options } : {}),
      ...(validation ? { validation } : {}),
    })),
  };
}

async function register(name: string, days: Array<"in_person" | "virtual" | "on_demand">, interests: string[] = []) {
  const userId = await insertUser(env.DB, `${name}@example.test`);
  const id = crypto.randomUUID();
  const secret = `secret-${name}`;
  const at = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO registrations (id, event_id, user_id, status, source_type, custom_answers_json,
         manage_link_secret, created_at, updated_at) VALUES (?, ?, ?, 'registered', 'direct', ?, ?, ?, ?)`,
    ).bind(id, eventId, userId, JSON.stringify({ interests }), secret, at, at),
    ...days.map((type, index) =>
      env.DB.prepare(
        `INSERT INTO registration_day_attendance (id, registration_id, event_day_id, attendance_type, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(crypto.randomUUID(), id, dayIds[index], type, at, at),
    ),
  ]);
  const token = await signCapabilityToken({
    signingSecret: SECRET,
    linkSecret: secret,
    purpose: "registration_survey",
    resourceId: surveyLinkResource(id, placementId),
  });
  return { id, userId, token, path: `/api/v1/registrations/access/${token}/survey` };
}

type Registrant = Awaited<ReturnType<typeof register>>;

const open = async (person: Registrant) =>
  eventSurveyResponseSchema.parse(await (await callApi(env, person.path, {})).json());

function save(person: Registrant, answers: Record<string, unknown>) {
  return callApi(env, person.path, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ answers }),
  });
}

async function answer(name: string, answers: Record<string, unknown>) {
  const person = await register(name, []);
  expect((await save(person, { recommend: 9, ...answers })).status).toBe(200);
  return person;
}

const stats = async () =>
  formSubmissionStatsResponseSchema.parse(await (await adminApi(`${FORM}/submissions/stats`)).json());

describe("event survey", () => {
  beforeEach(async () => {
    await resetDb();
    ({ eventId } = await seedEventAndAdmin(env.DB));
    const [user] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    adminId = user.id;
    admin = await createAdminSession(env.DB, adminId, "survey-admin");
    const at = new Date().toISOString();
    for (const date of [fixtureDate("2026-12-01"), fixtureDate("2026-12-02")])
      await env.DB.prepare(
        `INSERT INTO event_days (id, event_id, day_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (event_id, day_date) DO NOTHING`,
      )
        .bind(crypto.randomUUID(), eventId, date, at, at)
        .run();
    dayIds = (
      await queryAll<{ id: string }>(
        env.DB,
        `SELECT id FROM event_days WHERE event_id = '${eventId}' AND day_date IN ('${fixtureDate("2026-12-01")}', '${fixtureDate("2026-12-02")}') ORDER BY day_date`,
      )
    ).map((day) => day.id);
    const starter = formDefinitionCreateSchema.parse(
      eventSurveyStarter({
        slug: "pqc-2026",
        name: "PQC Conference",
        topics: ["Algorithms", "HSMs", "Migration"],
        topicsField: "interests",
      }),
    );
    const created = await adminApi(`${EVENT}/forms`, "POST", starter);
    expect(created.status).toBe(201);
    ({ placementId } = (await created.json()) as { placementId: string });
  });

  it("opens with what the registration says and keeps one response per person that can be changed", async () => {
    const both = await register("both", ["in_person", "virtual"], ["Migration"]);
    const survey = await open(both);
    expect(survey).toMatchObject({
      answered: false,
      answers: { attended: "Both" },
      firstOptions: { topics: ["Migration"] },
      window: { state: "open" },
    });
    for (const [name, day, expected] of [
      ["site", "in_person", "In person"],
      ["remote", "virtual", "Virtually"],
      ["later", "on_demand", "Recordings only"],
    ] as const)
      expect((await open(await register(name, [day]))).answers).toEqual({ attended: expected });

    expect((await save(both, { attended: "Both" })).status).toBe(422);
    expect(
      (await save(both, { recommend: 3, attended: "Virtually", rate_venue: 5, rate_virtual_room: 4 })).status,
    ).toBe(200);
    expect((await save(both, { recommend: 8, attended: "Both", rate_venue: 5 })).status).toBe(200);
    expect(await open(both)).toMatchObject({
      answered: true,
      answers: { recommend: 8, attended: "Both", rate_venue: 5 },
    });
    expect((await open(both)).answers).not.toHaveProperty("rate_virtual_room");
    expect(await queryAll(env.DB, "SELECT submitted_by_user_id FROM form_submissions")).toEqual([
      { submitted_by_user_id: null },
    ]);
  });

  it("stores nothing that names the person", async () => {
    const person = await answer("private", { keep_or_change: "More coffee" });
    for (const table of ["form_submissions", "form_submission_answers", "audit_log"]) {
      const rows = JSON.stringify(await queryAll(env.DB, `SELECT * FROM ${table}`));
      expect(rows).not.toContain(person.id);
      expect(rows).not.toContain(person.userId);
    }
  });

  it("opens only this survey, only with its own link, and only while the person is registered", async () => {
    const person = await register("limits", ["virtual"]);
    expect((await callApi(env, `/api/v1/registrations/access/${person.token}`, {})).status).toBe(404);
    const manage = await signCapabilityToken({
      signingSecret: SECRET,
      linkSecret: "secret-limits",
      purpose: "registration_manage",
      resourceId: person.id,
    });
    expect((await callApi(env, `/api/v1/registrations/access/${manage}/survey`, {})).status).toBe(404);
    const tampered = `${person.token.slice(0, -4)}AAAA`;
    expect((await callApi(env, `/api/v1/registrations/access/${tampered}/survey`, {})).status).toBe(404);
    // "Expired" is said only of a real link, so a made-up one learns nothing about the registration.
    const expired = (linkSecret: string) =>
      signCapabilityToken({
        signingSecret: SECRET,
        linkSecret,
        purpose: "registration_survey",
        resourceId: surveyLinkResource(person.id, placementId),
        ttlSeconds: 60,
        nowSeconds: 1_000_000,
      });
    for (const [linkSecret, status] of [
      ["secret-limits", 410],
      ["guessed", 404],
    ] as const)
      expect((await callApi(env, `/api/v1/registrations/access/${await expired(linkSecret)}/survey`, {})).status).toBe(
        status,
      );
    expect((await callApi(env, person.path, {})).headers.get("cache-control")).toContain("no-store");
    await env.DB.prepare("UPDATE registrations SET status = 'cancelled' WHERE id = ?").bind(person.id).run();
    expect((await callApi(env, person.path, {})).status).toBe(404);
  });

  it("takes no answers after the closing time an organizer sets", async () => {
    const person = await answer("late", {});
    const closed = await adminApi(`${FORM}/window`, "PATCH", { closesAt: "2020-01-01T00:00:00.000Z" });
    expect(closed.status).toBe(200);
    expect((await open(person)).window.state).toBe("closed");
    const read = await adminApi(`${FORM}/window`, "GET");
    expect((await read.json<{ placement: { closesAt: string } }>()).placement.closesAt).toBe(
      "2020-01-01T00:00:00.000Z",
    );
    expect((await save(person, { recommend: 1 })).status).toBe(409);
    expect((await open(person)).answers).toMatchObject({ recommend: 9 });
  });

  it("shows how many answered while open, and totals and comments only once closed", async () => {
    const comments = `${FORM}/submissions/comments?field=keep_or_change`;
    for (const name of ["a", "b", "c", "d"])
      await answer(name, { attended: "In person", keep_or_change: `Comment ${name}` });
    await answer("e", { attended: "In person", rate_venue: 2, keep_or_change: "A last one" });
    expect(await stats()).toMatchObject({ total: 5, stats: [], withoutNames: { published: false, groups: [] } });
    for (const path of [comments, `${FORM}/submissions/exports`]) expect((await adminApi(path)).status, path).toBe(409);
    // Switching the survey off is no way to look early.
    await adminApi(FORM, "PATCH", { status: "inactive" });
    expect((await stats()).stats).toEqual([]);
    await adminApi(FORM, "PATCH", { status: "active" });

    expect((await setClosing(PAST)).status).toBe(200);
    const result = await stats();
    const of = (key: string) => result.stats.find((stat) => stat.fieldKey === key);
    expect(of("recommend")).toMatchObject({ totalAnswers: 5, entries: [{ label: "9", count: 5 }] });
    // One rating of the venue would be that person's answer; even that one person answered is left out.
    expect(of("rate_venue")).toBeUndefined();
    // Comments are read in their own list, never in the totals.
    expect(of("keep_or_change")).toMatchObject({ totalAnswers: 5, entries: [] });
    expect(formCommentsResponseSchema.parse(await (await adminApi(comments)).json()).comments[0]).toEqual({
      text: "A last one",
      count: 1,
    });

    for (const path of [`${FORM}/submissions`, `${FORM}/submissions?responseId=x`, `${FORM}/submissions?q=Comment`])
      expect((await adminApi(path)).status, path).toBe(403);
    for (const narrowing of ["q=Comment", "answerField=attended&answerValue=Both", "status=submitted", "responseId=x"])
      for (const path of ["submissions/stats", "submissions/exports"])
        if (!(path.endsWith("exports") && narrowing.startsWith("responseId")))
          expect((await adminApi(`${FORM}/${path}?${narrowing}`)).status, `${path} ${narrowing}`).toBe(400);

    const csv = await (await adminApi(`${FORM}/submissions/exports`)).text();
    expect(csv.split("\r\n")[0]).toBe("Question,Attended,Answer,Responses");
    expect(csv).toContain("What should we keep,");
    expect(csv).toContain("A last one,1");
    expect(csv).not.toContain("Venue");
  });

  it("lists a question's comments only once enough people wrote one", async () => {
    const comments = `${FORM}/submissions/comments?field=announcement`;
    for (const name of ["a", "b", "c", "d", "e", "f"]) await answer(name, {});
    await answer("g", { announcement: "Only mine" });
    await setClosing(PAST);
    expect((await stats()).stats.find((stat) => stat.fieldKey === "announcement")).toBeUndefined();
    expect(formCommentsResponseSchema.parse(await (await adminApi(comments)).json()).comments).toEqual([]);
    expect(await (await adminApi(`${FORM}/submissions/exports`)).text()).not.toContain("Only mine");
  });

  it("refuses opening times that end before they start, as the caller's mistake", async () => {
    expect((await adminApi(`${FORM}/window`, "PATCH", { closesAt: "2030-01-02T00:00:00.000Z" })).status).toBe(200);
    const refused = await adminApi(`${FORM}/window`, "PATCH", { opensAt: "2030-01-03T00:00:00.000Z" });
    expect([refused.status, (await refused.json<{ error: { code: string } }>()).error.code]).toEqual([
      400,
      "VALIDATION_ERROR",
    ]);
  });

  it("lists only the event's own surveys for its organizers", async () => {
    const listed = await adminApi(`${EVENT}/forms?purpose=survey&ownedOnly=true`);
    expect((await listed.json<{ forms: Array<{ key: string }> }>()).forms.map((form) => form.key)).toEqual([FORM_KEY]);
  });

  it("splits results by who came and who did not, whatever the smaller ways of attending", async () => {
    for (let index = 0; index < 6; index += 1)
      await answer(`site${index}`, { attended: "In person", rate_sessions: 5, rate_venue: 4 });
    for (let index = 0; index < 5; index += 1) await answer(`web${index}`, { attended: "Virtually", rate_sessions: 3 });
    await answer("both", { attended: "Both", rate_sessions: 1 });
    await answer("recordings", { attended: "Recordings only", rate_sessions: 2 });
    await setClosing(PAST);
    const groups = (await stats()).withoutNames?.groups ?? [];
    const sessions = groups.map((group) => [
      group.label,
      Object.fromEntries(
        group.stats
          .find((stat) => stat.fieldKey === "rate_sessions")!
          .entries.filter((entry) => entry.count > 0)
          .map((entry) => [entry.label, entry.count]),
      ),
    ]);
    expect(sessions).toEqual([
      ["In person or both", { 5: 6, 1: 1 }],
      ["Virtual, recordings or not stated", { 3: 5, 2: 1 }],
    ]);
  });

  it("hides both sides when one is too small to show", async () => {
    for (let index = 0; index < 6; index += 1) await answer(`site${index}`, { attended: "In person" });
    for (let index = 0; index < 4; index += 1) await answer(`web${index}`, { attended: "Virtually" });
    await setClosing(PAST);
    expect(await stats()).toMatchObject({ total: 10, withoutNames: { published: true, groups: [] } });
  });

  it("does not open or change a survey again once its results are published", async () => {
    for (let index = 0; index < 4; index += 1) await answer(`early${index}`, {});
    // Four responses show nothing, so closing too early can still be put right.
    await setClosing(PAST);
    expect((await stats()).stats).toEqual([]);
    expect((await setClosing(null)).status).toBe(200);

    await answer("fifth", {});
    const questions = await readQuestions();
    expect((await adminApi(FORM, "PATCH", questions)).status).toBe(200);
    await setClosing(PAST);
    for (const refused of [
      await setClosing(null),
      await setClosing("2999-01-01T00:00:00.000Z"),
      await setClosing("2021-01-01T00:00:00.000Z"),
      await adminApi(FORM, "PATCH", questions),
    ])
      expect([refused.status, (await refused.json<{ error: { code: string } }>()).error.code]).toEqual([
        409,
        "SURVEY_RESULTS_PUBLISHED",
      ]);
  });

  it("keeps the meaning of how people said they attended", async () => {
    const renamed = JSON.parse(JSON.stringify(await readQuestions()).replaceAll("In person", "On site"));
    const { fields } = await readQuestions();
    const removed = {
      fields: fields.filter(
        ({ key, validation }) => key !== "attended" && !JSON.stringify(validation ?? {}).includes("attended"),
      ),
    };
    await answer("first", { attended: "In person" });
    for (const change of [renamed, removed]) {
      const refused = await adminApi(FORM, "PATCH", change);
      expect([refused.status, (await refused.json<{ error: { code: string } }>()).error.code]).toEqual([
        409,
        "FORM_ATTENDANCE_ANSWERED",
      ]);
    }
    expect((await adminApi(FORM, "PATCH", await readQuestions())).status).toBe(200);
  });

  it("checks again, as it saves, that nobody answered how they attended meanwhile", async () => {
    const renamed = JSON.parse(JSON.stringify(await readQuestions()).replaceAll("In person", "On site"));
    const [form] = await queryAll<{ id: string }>(env.DB, `SELECT id FROM forms WHERE key = '${FORM_KEY}'`);
    const statements = await prepareFieldReconciliation(env.DB, form.id, renamed.fields, new Date().toISOString());
    await answer("meanwhile", { attended: "In person" });
    await expect(env.DB.batch(statements)).rejects.toSatisfy(isStateGuardFailure);
  });

  it("hides as few parts as keep a small one hidden", () => {
    const shown = (counts: number[]) => [...disclosableParts(new Map(counts.map((count, at) => [String(at), count])))];
    expect(shown([10, 0])).toEqual(["0"]);
    expect(shown([2, 10])).toEqual([]);
    expect(shown([7, 10])).toEqual(["0", "1"]);
  });

  it("opens again for the links already sent when the survey is made active again", async () => {
    const person = await register("again", ["virtual"]);
    expect((await adminApi(FORM, "PATCH", { status: "inactive" })).status).toBe(200);
    expect((await save(person, { recommend: 8 })).status).toBe(404);
    expect((await adminApi(FORM, "PATCH", { status: "active" })).status).toBe(200);
    expect((await save(person, { recommend: 8 })).status).toBe(200);
  });

  it("refuses a second form with the same key", async () => {
    const again = eventSurveyStarter({ slug: "pqc-2026", name: "PQC", topics: [], topicsField: "interests" });
    const refused = await adminApi(`${EVENT}/forms`, "POST", formDefinitionCreateSchema.parse(again));
    expect([refused.status, (await refused.json<{ error: { code: string } }>()).error.code]).toEqual([
      409,
      "FORM_KEY_TAKEN",
    ]);
  });

  it("does not turn answers given without names into named ones", async () => {
    await answer("moved", {});
    const [{ form_id }] = await queryAll<{ form_id: string }>(
      env.DB,
      `SELECT form_id FROM form_placements WHERE id = '${placementId}'`,
    );
    await expect(
      updateManagedFormPlacement(env.DB, adminId, form_id, placementId, {
        contextType: "installation",
        contextRef: null,
      }),
    ).rejects.toMatchObject({ code: "FORM_PLACEMENT_ANSWERED" });
  });

  it("emails each registered attendee their own link, or one person first", async () => {
    await seedWorkflowEmailTemplates(env.DB, adminId);
    // The survey goes out once the event is over.
    await env.DB.prepare(
      "UPDATE events SET starts_at = '2020-12-01T09:00:00.000Z', ends_at = '2020-12-03T17:00:00.000Z' WHERE id = ?",
    )
      .bind(eventId)
      .run();
    const first = await register("first", ["virtual"]);
    await register("second", ["in_person"]);
    const campaigns = `${EVENT}/email/campaigns`;
    const input = {
      subjectOverride: "How was it?",
      bodyContent: "Hi {{firstName}}, [answer the survey]({{surveyUrl}}).",
      messageType: "transactional",
      sendMode: "personal",
      batchSize: 50,
      filter: { audience: "attendees", attendeeStatus: "registered", userIds: [first.userId] },
      survey: { placementId },
    };
    const refused = async (change: object) =>
      (await adminApi(`${campaigns}/previews`, "POST", { ...input, ...change })).status;
    expect(await refused({ sendMode: "bcc_batch" })).toBe(400);
    expect(await refused({ filter: { audience: "speakers" } })).toBe(400);
    expect(await refused({ bodyContent: "No link" })).toBe(422);
    // A link inside a condition reaches only some of the people invited.
    expect(await refused({ bodyContent: "{{#if surveyUrl}}Please answer the survey.{{/if}}" })).toBe(422);
    expect(await refused({ bodyContent: "{{#if firstName}}[Answer]({{surveyUrl}}){{/if}}" })).toBe(422);
    expect(await refused({ survey: { placementId: crypto.randomUUID() } })).toBe(404);

    const preview = eventEmailCampaignPreviewResponseSchema.parse(
      await (await adminApi(`${campaigns}/previews`, "POST", input)).json(),
    );
    expect(preview).toMatchObject({ recipientCount: 1, sampleRecipients: ["first@example.test"] });
    expect(
      (await adminApi(campaigns, "POST", { ...input, previewToken: preview.previewToken, survey: undefined })).status,
    ).toBe(409);
    expect((await adminApi(campaigns, "POST", { ...input, previewToken: preview.previewToken })).status).toBe(202);
    const queued = await queryAll<{ recipient_email: string; payload_json: string }>(
      env.DB,
      "SELECT recipient_email, payload_json FROM email_outbox WHERE payload_json LIKE '%surveyUrl%'",
    );
    expect(queued.map((row) => row.recipient_email)).toEqual(["first@example.test"]);
    const delivered = await materializeQueuedCapabilityLinks(env.DB, env as never, JSON.parse(queued[0].payload_json));
    const url = new URL(String(delivered.surveyUrl));
    expect(url.pathname).toMatch(/^\/events\/.*pqc-2026\/survey\/$/);
    expect(await readEventSurvey(env.DB, SECRET, url.searchParams.get("token") ?? "")).toMatchObject({
      answers: { attended: "Virtually" },
    });

    // Invitations still waiting to go out stop once the survey has closed.
    const [sent] = await queryAll<{ id: string }>(
      env.DB,
      "SELECT id FROM event_email_campaigns WHERE status = 'complete'",
    );
    await env.DB.prepare(
      "UPDATE event_email_campaigns SET status = 'queued', cursor_email = '', processed_count = 0, recipient_count = 2 WHERE id = ?",
    )
      .bind(sent.id)
      .run();
    await setClosing(PAST);
    expect(await dispatchEventEmailCampaignPage(env.DB, sent.id)).toEqual({ processed: 0, queued: 0 });
    expect(
      await queryAll<{ status: string }>(env.DB, `SELECT status FROM event_email_campaigns WHERE id = '${sent.id}'`),
    ).toEqual([{ status: "complete" }]);
  });

  it("reads the survey in one round trip and saves it in two", async () => {
    const person = await register("trips", ["virtual"]);
    const read = profileD1Flow(env.DB);
    await readEventSurvey(read.db, SECRET, person.token);
    expect(read.summary().roundTrips).toBe(1);
    const write = profileD1Flow(env.DB);
    await saveEventSurveyAnswers(write.db, SECRET, person.token, { recommend: 7 });
    expect(write.summary().roundTrips).toBe(2);
  });
});
