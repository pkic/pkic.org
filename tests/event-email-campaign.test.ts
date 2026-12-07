import { renderEmail, renderSubject } from "../functions/_lib/email/render";
import { loadEmailRenderResources } from "../functions/_lib/email/partials";
import { readDirectEmailBody } from "../functions/_lib/email/direct-body";
import { resolveEmailTemplateData } from "../functions/_lib/email/plain-text";
import { seedCampaignForm, attachCampaignFormResponse } from "./helpers/campaign-forms";
import { profileD1Flow } from "./helpers/d1-flow-profile";
import { apiValidationErrorDetailsSchema } from "../assets/shared/schemas/api-common";
import { z } from "zod";
import { ADMINISTRATOR_FIXTURE_USER_SQL } from "./helpers/administrator";
import { grantAdministrator } from "./helpers/administrator";
import {
  dispatchEventEmailCampaignPage,
  dispatchEventEmailCampaignPages,
  cleanExpiredCampaignSnapshots,
} from "../functions/_lib/services/event-email-campaign/dispatch";
import {
  eventEmailCampaignPreviewResponseSchema,
  eventEmailCampaignResponseSchema,
} from "../assets/shared/schemas/event-email-campaigns";
import { emailOutboxResponseSchema } from "../assets/shared/schemas/email-outbox";
import { describe, expect, it, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import { getEventBySlug } from "../functions/_lib/services/events";
import { attendeeCampaignSelection } from "../functions/_lib/services/event-email-campaign/audience";
import { registrationPopulationFilter } from "../functions/_lib/services/registrations/registration-population-filter";
import { listCampaignRecipients } from "../functions/_lib/services/event-email-campaign";
import { resetDb } from "./helpers/reset-db";
import { queryAll, seedEventAndAdmin } from "./helpers/context";
import { createAdminSession } from "./helpers/auth";
import { activateTemplateVersion, createTemplateVersion } from "../functions/_lib/email/templates";
import app from "./helpers/app";
import type { DatabaseLike, StatementLike } from "../functions/_lib/types";
import { insertUser } from "./helpers/membership";
import { createGroup } from "../functions/_lib/services/groups";
import { createGroupManagedEvent } from "../functions/_lib/services/events/group-management";
import { fixtureDate } from "./helpers/fixture-calendar";
import { runReminderCycle } from "../functions/_lib/services/reminders";

function attendeeEnrichmentQueryCounts(profile: ReturnType<typeof profileD1Flow>) {
  const queries = profile.summary().queries;
  return {
    dayAttendance: queries.reduce(
      (count, query) => count + (query.sql.match(/select rda\.registration_id/gi)?.length ?? 0),
      0,
    ),
    dayWaitlist: queries.reduce(
      (count, query) => count + (query.sql.match(/select w\.registration_id/gi)?.length ?? 0),
      0,
    ),
  };
}

function mutateBeforeMatchingBatch(
  db: DatabaseLike,
  sqlFragment: string,
  mutation: () => Promise<unknown>,
): DatabaseLike {
  let pending = true;
  const originals = new WeakMap<StatementLike, StatementLike>();
  const queries = new WeakMap<StatementLike, string>();

  function wrap(statement: StatementLike, query: string): StatementLike {
    const wrapped: StatementLike = {
      bind(...values: unknown[]) {
        return wrap(statement.bind(...values), query);
      },
      run: <T = Record<string, unknown>>() => statement.run<T>(),
      all: <T = Record<string, unknown>>() => statement.all<T>(),
      first: <T = Record<string, unknown>>(columnName?: string) => statement.first<T>(columnName),
    };
    originals.set(wrapped, statement);
    queries.set(wrapped, query);
    return wrapped;
  }

  return {
    prepare: (query) => wrap(db.prepare(query), query),
    batch: async (statements) => {
      if (pending && statements.some((statement) => queries.get(statement)?.includes(sqlFragment))) {
        pending = false;
        await mutation();
      }
      return db.batch(statements.map((statement) => originals.get(statement) ?? statement));
    },
  };
}

async function seedCampaignTemplates(actorId: string): Promise<void> {
  for (const key of [
    "email_layout",
    "partial_reg_details",
    "partial_sponsors_block",
    "partial_about_pkic",
    "partial_donation_request",
  ]) {
    const version = await createTemplateVersion(env.DB, {
      templateKey: key,
      content: key === "email_layout" ? "{{{body_html}}}" : "Details",
      subjectTemplate: null,
      createdByUserId: actorId,
    });
    await activateTemplateVersion(env.DB, { templateKey: key, version: version.version });
  }
}

function campaignRequest(database: DatabaseLike, token: string, path: string, body: unknown): Promise<Response> {
  return app.fetch(
    new Request(`https://app.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
    { ...env, DB: database } as any,
    { passThroughOnException: () => {}, waitUntil: () => {} } as any,
  );
}

describe("event email campaign recipients", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("defers automatic reminders after a reviewed manual invitation update and delivers its previewed subject", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const [admin] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    await seedCampaignTemplates(admin.id);
    const template = await createTemplateVersion(env.DB, {
      templateKey: "invitation_update",
      content: "An update about {{eventName}}.",
      subjectTemplate: "Template subject for {{eventName}}",
      createdByUserId: admin.id,
    });
    await activateTemplateVersion(env.DB, { templateKey: "invitation_update", version: template.version });
    await env.DB.prepare("UPDATE events SET starts_at = ?, ends_at = ? WHERE id = ?")
      .bind(fixtureDate("2029-01-01T09:00:00.000Z"), fixtureDate("2029-01-01T17:00:00.000Z"), eventId)
      .run();
    const inviteId = crypto.randomUUID();
    await env.DB.prepare(`INSERT INTO invites
        (id, event_id, invitee_email, invite_type, link_secret, status, last_communication_at, source_type, created_at)
        VALUES (?, ?, 'invited@example.test', 'attendee', ?, 'sent', '2026-01-01T00:00:00.000Z', 'direct', '2026-01-01T00:00:00.000Z')`)
      .bind(inviteId, eventId, crypto.randomUUID())
      .run();
    const token = await createAdminSession(env.DB, admin.id, "campaign-manual-invitation-update");
    const input = {
      templateKey: "invitation_update",
      subjectOverride: "Registration update: {{eventName}}",
      sendMode: "personal",
      batchSize: 50,
      filter: { audience: "attendee_invitations", invitationStatus: "sent" },
    };
    const previewResponse = await campaignRequest(
      env.DB,
      token,
      "/api/v1/events/pqc-2026/email/campaigns/previews",
      input,
    );
    expect(previewResponse.status, await previewResponse.clone().text()).toBe(200);
    const preview = eventEmailCampaignPreviewResponseSchema.parse(await previewResponse.json());
    expect(preview.subject).toBe("Registration update: PQC Conference 2026");
    const createResponse = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns", {
      ...input,
      previewToken: preview.previewToken,
    });
    expect(createResponse.status, await createResponse.clone().text()).toBe(202);
    const [queued] = await queryAll<{ subject: string; payload_json: string }>(
      env.DB,
      "SELECT subject, payload_json FROM email_outbox WHERE recipient_email = 'invited@example.test'",
    );
    expect(renderSubject(template.subject_template, queued.subject, JSON.parse(queued.payload_json))).toBe(
      preview.subject,
    );
    const [invite] = await queryAll<{ last_communication_at: string; reminder_count: number }>(
      env.DB,
      "SELECT last_communication_at, reminder_count FROM invites WHERE id = ?",
      [inviteId],
    );
    expect(invite.last_communication_at).not.toBe("2026-01-01T00:00:00.000Z");
    expect(invite.reminder_count).toBe(0);
    const cycle = await runReminderCycle(env.DB, {
      appBaseUrl: "https://app.test",
      reminderIntervalDays: 7,
      pendingConfirmationReminderIntervalDays: 7,
      confirmationLinkTtlHours: 48,
      maxInviteReminders: 12,
      maxPendingConfirmationReminders: 3,
      maxPresentationReminders: 3,
      presentationReminderLeadDays: 30,
      limit: 10,
      dryRun: true,
    });
    expect(cycle.preview.attendeeInvites).toHaveLength(0);
  });

  it.each(["attendee", "speaker"] as const)("stages invited %s recipients after acceptance or expiry", async (type) => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const [admin] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    await seedCampaignTemplates(admin.id);
    await env.DB.prepare(
      `UPDATE events SET starts_at = '${fixtureDate("2029-01-01T09:00:00.000Z")}', ends_at = '${fixtureDate("2029-01-01T17:00:00.000Z")}' WHERE id = ?`,
    )
      .bind(eventId)
      .run();
    const token = await createAdminSession(env.DB, admin.id, `campaign-${type}-invitations`);
    const recipients = [
      { email: "open@example.test", status: "sent", type },
      { email: "late-optout@example.test", status: "sent", type },
      { email: "declined@example.test", status: "declined", type },
      { email: "accepted@example.test", status: "accepted", type },
      { email: "expired@example.test", status: "expired", type },
      { email: "optout@example.test", status: "sent", type },
      { email: "revoked@example.test", status: "revoked", type },
      { email: "other@example.test", status: "sent", type: type === "attendee" ? "speaker" : "attendee" },
    ];
    for (const recipient of recipients) {
      await env.DB.prepare(
        `INSERT INTO invites (id, event_id, invitee_email, invite_type, link_secret, status, source_type, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'direct', '2026-01-01T00:00:00.000Z')`,
      )
        .bind(crypto.randomUUID(), eventId, recipient.email, recipient.type, crypto.randomUUID(), recipient.status)
        .run();
    }
    for (const email of ["declined@example.test", "optout@example.test"]) {
      await env.DB.prepare(
        `INSERT INTO invites (id, event_id, invitee_email, invite_type, link_secret, status, source_type, created_at)
           VALUES (?, ?, ?, ?, ?, 'accepted', 'direct', '2025-01-01T00:00:00.000Z')`,
      )
        .bind(crypto.randomUUID(), eventId, email, type, crypto.randomUUID())
        .run();
    }
    await env.DB.prepare("UPDATE invites SET unsubscribe_future = 1 WHERE invitee_email = 'optout@example.test'").run();
    await env.DB.prepare(
      "UPDATE invites SET expires_at = '2026-01-02T00:00:00.000Z' WHERE invitee_email = 'open@example.test'",
    ).run();
    const input = {
      subjectOverride: "Invitation update",
      bodyContent: "Hello {{firstName}}, the event starts soon.",
      sendMode: "personal",
      batchSize: 50,
      filter: { audience: `${type}_invitations` },
    };
    const preview = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", input);
    expect(preview.status).toBe(200);
    const reviewed = (await preview.json()) as {
      previewToken: string;
      recipientCount: number;
      sampleRecipients: string[];
    };
    expect(reviewed.recipientCount).toBe(4);
    expect(reviewed.sampleRecipients).toEqual([
      "accepted@example.test",
      "expired@example.test",
      "late-optout@example.test",
      "open@example.test",
    ]);
    for (const [invitationStatus, sampleRecipients] of [
      ["sent", ["late-optout@example.test"]],
      ["accepted", ["accepted@example.test"]],
      ["expired", ["expired@example.test", "open@example.test"]],
    ] as const) {
      const filtered = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", {
        ...input,
        filter: { ...input.filter, invitationStatus },
      });
      expect(filtered.status).toBe(200);
      expect(eventEmailCampaignPreviewResponseSchema.parse(await filtered.json()).sampleRecipients).toEqual(
        sampleRecipients,
      );
    }
    const create = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns", {
      ...input,
      previewToken: reviewed.previewToken,
    });
    expect(create.status).toBe(202);
    expect(eventEmailCampaignResponseSchema.parse(await create.json()).stagedRecipients).toBe(4);
    await env.DB.prepare(
      "UPDATE invites SET unsubscribe_future = 1 WHERE invitee_email = 'late-optout@example.test'",
    ).run();
    expect(await dispatchEventEmailCampaignPage(env.DB)).toEqual({ processed: 0, queued: 0 });
    const queued = await queryAll<{ id: string; recipient_email: string }>(
      env.DB,
      "SELECT id, recipient_email FROM email_outbox",
    );
    expect(queued.map((row) => row.recipient_email)).toEqual([
      "accepted@example.test",
      "expired@example.test",
      "late-optout@example.test",
      "open@example.test",
    ]);
    // Operation outbox ids are UUIDs derived from the operation, like every other derived id.
    expect(queued.every((row) => z.uuid().safeParse(row.id).success)).toBe(true);
    const outbox = await app.fetch(
      new Request("https://app.test/api/v1/email/outbox?sort=-createdAt&limit=25&offset=0", {
        headers: { authorization: `Bearer ${token}` },
      }),
      env as any,
      { passThroughOnException: () => {}, waitUntil: () => {} } as any,
    );
    expect(outbox.status).toBe(200);
    expect(emailOutboxResponseSchema.parse(await outbox.json()).outbox).toHaveLength(4);
  });

  it("refuses a preview whose message names an unknown variable, so it cannot be sent", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const [admin] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    await seedCampaignTemplates(admin.id);
    const token = await createAdminSession(env.DB, admin.id, "campaign-unknown-variable");
    await env.DB.prepare(
      `INSERT INTO invites (id, event_id, invitee_email, invite_type, link_secret, status, source_type, created_at)
       VALUES (?, ?, 'invited@example.test', 'attendee', ?, 'sent', 'direct', '2026-01-01T00:00:00.000Z')`,
    )
      .bind(crypto.randomUUID(), eventId, crypto.randomUUID())
      .run();

    const preview = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", {
      subjectOverride: "Update",
      bodyContent: "Hello {{firstName}}. Missing: {{doesNotExist}}",
      sendMode: "personal",
      batchSize: 50,
      filter: { audience: "attendee_invitations" },
    });

    expect(preview.status).toBe(422);
    const refusal = (await preview.json()) as { error: { code: string; details: unknown } };
    expect(refusal.error.code).toBe("CAMPAIGN_TEMPLATE_UNRESOLVED");
    // The shared validation shape, so the form marks the message field.
    expect(apiValidationErrorDetailsSchema.parse(refusal.error.details).fieldErrors?.bodyContent?.[0]).toContain(
      "{{doesNotExist}}",
    );

    // A branch the sample recipient does not take still cannot hide an unknown variable.
    const hidden = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", {
      subjectOverride: "Update",
      bodyContent: "Hello {{firstName}}.{{#if lastName}} Missing: {{doesNotExist}}{{/if}}",
      sendMode: "personal",
      batchSize: 50,
      filter: { audience: "attendee_invitations" },
    });
    expect(hidden.status).toBe(422);

    const subject = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", {
      subjectOverride: "Update {{unknownSubject}}",
      bodyContent: "Hello {{firstName}}.",
      sendMode: "personal",
      batchSize: 50,
      filter: { audience: "attendee_invitations" },
    });
    expect(subject.status).toBe(422);
    const subjectRefusal = (await subject.json()) as { error: { details: unknown } };
    const subjectFields = apiValidationErrorDetailsSchema.parse(subjectRefusal.error.details).fieldErrors;
    expect(subjectFields?.subjectOverride?.[0]).toContain("{{unknownSubject}}");
    expect(subjectFields?.bodyContent).toBeUndefined();

    for (const bodyContent of [
      '{{#if eq doesNotExist ""}}Wrong branch{{/if}}',
      "{{#unless doesNotExist}}Wrong branch{{/unless}}",
      "{{#each doesNotExist}}{{this}}{{/each}}",
      "{{#if and firstName doesNotExist}}Wrong branch{{/if}}",
    ]) {
      const conditional = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", {
        subjectOverride: "Update",
        bodyContent,
        sendMode: "personal",
        batchSize: 50,
        filter: { audience: "attendee_invitations" },
      });
      expect(conditional.status, await conditional.clone().text()).toBe(422);
      const error = (await conditional.json()) as { error: { details: unknown } };
      expect(apiValidationErrorDetailsSchema.parse(error.error.details).fieldErrors?.bodyContent?.[0]).toContain(
        "{{doesNotExist}}",
      );
    }
    const htmlVersion = await createTemplateVersion(env.DB, {
      templateKey: "event_invite_attendee",
      content: '<img src="{{#if firstName}}">',
      contentType: "html",
      subjectTemplate: "Update",
      createdByUserId: admin.id,
    });
    await activateTemplateVersion(env.DB, { templateKey: "event_invite_attendee", version: htmlVersion.version });
    const html = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", {
      templateKey: "event_invite_attendee",
      sendMode: "personal",
      batchSize: 50,
      filter: { audience: "attendee_invitations" },
    });
    expect(html.status, await html.clone().text()).toBe(422);
    const htmlError = (await html.json()) as { error: { details: unknown } };
    expect(apiValidationErrorDetailsSchema.parse(htmlError.error.details).fieldErrors?.templateKey?.[0]).toContain(
      "{{#if firstName}}",
    );

    // Known variables in any branch are fine.
    const known = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", {
      subjectOverride: "Update for {{eventName}}",
      bodyContent: "Hello {{firstName}}.{{#if lastName}} Dear {{lastName}}.{{/if}} See {{eventUrl}}.",
      sendMode: "personal",
      batchSize: 50,
      filter: { audience: "attendee_invitations" },
    });
    expect(known.status, await known.clone().text()).toBe(200);
  });

  it.each([
    { missingIndex: 0, retireField: false, onlyLast: false },
    { missingIndex: 1, retireField: false, onlyLast: false },
    { missingIndex: 10, retireField: false, onlyLast: false },
    { missingIndex: 10, retireField: true, onlyLast: false },
    { missingIndex: 0, retireField: false, onlyLast: true },
  ])(
    "renders absent campaign values empty (recipient $missingIndex, retired field $retireField, later form $onlyLast)",
    async ({ missingIndex, retireField, onlyLast }) => {
      const { eventId } = await seedEventAndAdmin(env.DB);
      const [admin] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
      await seedCampaignTemplates(admin.id);
      const token = await createAdminSession(env.DB, admin.id, "campaign-optional-answer");
      const { formId } = await seedCampaignForm(env.DB, eventId, onlyLast ? "other" : "dietary");
      const historicalForm = onlyLast ? await seedCampaignForm(env.DB, eventId, "dietary", false) : null;
      if (historicalForm) {
        await env.DB.prepare(`INSERT INTO form_fields (id,form_id,key,label,field_type,required,sort_order,created_at)
          VALUES (?,?,'meal','Meal','text',0,1,?)`)
          .bind(crypto.randomUUID(), historicalForm.formId, "2026-01-01T00:00:00.000Z")
          .run();
        const partial = await createTemplateVersion(env.DB, {
          templateKey: "partial_reg_details",
          content: "Meal preference: {{meal}}",
          createdByUserId: admin.id,
        });
        await activateTemplateVersion(env.DB, { templateKey: "partial_reg_details", version: partial.version });
      }
      const answersByRecipient = Array.from({ length: 11 }, (_, index) =>
        (onlyLast ? index < 10 : index === missingIndex) ? {} : { dietary: "Vegetarian" },
      );
      for (const [index, answers] of answersByRecipient.entries()) {
        const userId = await insertUser(env.DB, `optional-${String(index).padStart(2, "0")}@example.test`);
        const registrationId = crypto.randomUUID();
        await env.DB.prepare(`INSERT INTO registrations
        (id, event_id, user_id, status, source_type, custom_answers_json, manage_link_secret, created_at, updated_at)
        VALUES (?, ?, ?, 'registered', 'direct', ?, ?, ?, ?)`)
          .bind(
            registrationId,
            eventId,
            userId,
            JSON.stringify(answers),
            crypto.randomUUID(),
            "2026-01-01T00:00:00.000Z",
            "2026-01-01T00:00:00.000Z",
          )
          .run();
        if (historicalForm && index === 10)
          await attachCampaignFormResponse(env.DB, historicalForm, registrationId, userId, "Vegetarian");
      }
      const event = await getEventBySlug(env.DB, "pqc-2026");
      const recipients = await listCampaignRecipients(env.DB, event, "https://app.test", { audience: "attendees" });
      expect(
        recipients.map((recipient) => resolveEmailTemplateData(recipient.templateData ?? {}, "text").dietary),
      ).toEqual(
        answersByRecipient.map((answers, index) => (onlyLast && index < 10 ? undefined : (answers.dietary ?? ""))),
      );

      const preview = (subjectOverride: string, bodyContent: string, templateKey?: string) =>
        campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", {
          subjectOverride,
          ...(templateKey ? { templateKey } : { bodyContent }),
          sendMode: "personal",
          batchSize: 50,
          filter: { audience: "attendees" },
        });
      const broadcast = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", {
        subjectOverride: "Update",
        bodyContent: "Dietary: {{dietary}}",
        sendMode: "bcc_batch",
        batchSize: 50,
        filter: { audience: "attendees" },
      });
      expect(broadcast.status, await broadcast.clone().text()).toBe(400);
      expect(await broadcast.json()).toMatchObject({ error: { code: "CAMPAIGN_BROADCAST_UNSAFE_TEMPLATE" } });
      const invalidLoop = await preview("Update", "{{#each customAnswerRows}}{{this.missing}}{{/each}}");
      expect(invalidLoop.status, await invalidLoop.clone().text()).toBe(422);
      const invalidLoopError = (await invalidLoop.json()) as { error: { details: unknown } };
      expect(
        apiValidationErrorDetailsSchema.parse(invalidLoopError.error.details).fieldErrors?.bodyContent?.[0],
      ).toContain("{{this.missing}}");
      for (const [subject, body] of [
        ["Update", "Your dietary needs: {{dietary}}"],
        ["Your dietary needs: {{dietary}}", "Hello {{firstName}}."],
      ]) {
        const response = await preview(subject, body);
        expect(response.status, await response.clone().text()).toBe(200);
        const result = eventEmailCampaignPreviewResponseSchema.parse(await response.json());
        expect(result.subject + result.text).not.toContain("{{dietary}}");
      }
      const version = await createTemplateVersion(env.DB, {
        templateKey: "registration_confirmation",
        content: "Your dietary needs: {{dietary}}",
        subjectTemplate: "Update",
        createdByUserId: admin.id,
      });
      await activateTemplateVersion(env.DB, { templateKey: "registration_confirmation", version: version.version });
      const templateResponse = await preview("Update", "", "registration_confirmation");
      expect(templateResponse.status, await templateResponse.clone().text()).toBe(200);
      expect(eventEmailCampaignPreviewResponseSchema.parse(await templateResponse.json()).text).not.toContain(
        "{{dietary}}",
      );

      const subjectOverride = "Dietary: {{dietary}}";
      const bodyContent =
        "Hello {{firstName}}. Your dietary needs: {{dietary}}.{{#if dietary}} Answered.{{/if}}{{> reg_details}}{{#each customAnswerRows}} {{label}}: {{displayValue}} {{@index}}{{/each}}";
      const finalPreviewResponse = await preview(subjectOverride, bodyContent);
      expect(finalPreviewResponse.status, await finalPreviewResponse.clone().text()).toBe(200);
      const finalPreview = eventEmailCampaignPreviewResponseSchema.parse(await finalPreviewResponse.json());
      expect(finalPreview.text.includes("Answered.")).toBe(missingIndex !== 0);
      if (retireField) {
        await env.DB.prepare("DELETE FROM form_fields WHERE form_id=?").bind(formId).run();
      }
      const sent = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns", {
        subjectOverride,
        bodyContent,
        previewToken: finalPreview.previewToken,
        sendMode: "personal",
        batchSize: 50,
        filter: { audience: "attendees" },
      });
      expect(sent.status, await sent.clone().text()).toBe(202);
      const queued = await queryAll<{ recipient_email: string; payload_json: string }>(
        env.DB,
        "SELECT recipient_email, payload_json FROM email_outbox WHERE event_id=? ORDER BY recipient_email",
        [eventId],
      );
      expect(queued).toHaveLength(11);
      const renderResources = await loadEmailRenderResources(env.DB);
      for (const [index, row] of queued.entries()) {
        const data = JSON.parse(row.payload_json) as Record<string, unknown>;
        const rendered = await renderEmail(
          readDirectEmailBody(data)!,
          { ...data, _partials: renderResources.partials },
          renderResources.layoutHtml,
          "markdown",
        );
        expect(rendered.text).not.toContain("{{dietary}}");
        expect(rendered.text).not.toContain("{{meal}}");
        const answered = !retireField && (onlyLast ? index === 10 : index !== missingIndex);
        expect(rendered.text.includes("Vegetarian")).toBe(answered);
        expect(rendered.text.includes("Answered.")).toBe(answered);
        expect(renderSubject(subjectOverride, "Update", data)).toBe(answered ? "Dietary: Vegetarian" : "Dietary:");
      }
    },
  );

  it("previews and queues reg_details with recorded accepted terms and empty missing terms", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const [admin] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    await seedCampaignTemplates(admin.id);
    const partial = await createTemplateVersion(env.DB, {
      templateKey: "partial_reg_details",
      content:
        "Registration: {{email}}.\n\n> {{#if acceptedTermsText}}**Terms agreed:**<br>\n> - {{acceptedTermsText}}{{/if}}",
      createdByUserId: admin.id,
    });
    await activateTemplateVersion(env.DB, { templateKey: "partial_reg_details", version: partial.version });
    const token = await createAdminSession(env.DB, admin.id, "campaign-accepted-terms");
    await env.DB.prepare(
      "UPDATE event_terms SET display_text='Original agreement', active=0 WHERE event_id=? AND term_key='code-of-conduct'",
    )
      .bind(eventId)
      .run();
    await env.DB.prepare(`INSERT INTO event_terms
      (id,event_id,audience_type,term_key,version,required,display_text,active,created_at)
      VALUES (?,?,'attendee','code-of-conduct','v2',1,'Replacement agreement',1,?)`)
      .bind(crypto.randomUUID(), eventId, fixtureDate("2026-11-01T00:00:00.000Z"))
      .run();
    await env.DB.prepare(`INSERT INTO event_terms
      (id,event_id,audience_type,term_key,version,required,display_text,active,created_at)
      VALUES (?,?,'speaker','code-of-conduct','v1',1,'Speaker-only agreement',1,?)`)
      .bind(crypto.randomUUID(), eventId, fixtureDate("2026-11-01T00:00:00.000Z"))
      .run();
    await env.DB.prepare(
      "UPDATE event_terms SET display_text='Privacy agreement' WHERE event_id=? AND term_key='privacy-policy'",
    )
      .bind(eventId)
      .run();
    for (const [index, email] of ["terms-a@example.test", "terms-b@example.test"].entries()) {
      const userId = await insertUser(env.DB, email);
      const registrationId = crypto.randomUUID();
      await env.DB.prepare(`INSERT INTO registrations
        (id,event_id,user_id,status,source_type,manage_link_secret,created_at,updated_at)
        VALUES (?,?,?,'registered','direct',?,?,?)`)
        .bind(
          registrationId,
          eventId,
          userId,
          crypto.randomUUID(),
          fixtureDate("2026-11-01T00:00:00.000Z"),
          fixtureDate("2026-11-01T00:00:00.000Z"),
        )
        .run();
      if (index === 0) {
        await env.DB.prepare(`INSERT INTO consent_acceptances
          (id,registration_id,event_id,user_id,audience_type,term_key,term_version,accepted_at)
          VALUES (?,?,?,?,'attendee','code-of-conduct','v1',?)`)
          .bind(crypto.randomUUID(), registrationId, eventId, userId, fixtureDate("2026-11-01T00:00:00.000Z"))
          .run();
        await env.DB.prepare(`INSERT INTO consent_acceptances
          (id,registration_id,event_id,user_id,audience_type,term_key,term_version,accepted_at)
          VALUES (?,?,?,?,'attendee','privacy-policy','v1',?)`)
          .bind(crypto.randomUUID(), registrationId, eventId, userId, fixtureDate("2026-11-01T00:00:00.000Z"))
          .run();
      }
    }
    const input = {
      subjectOverride: "Registration update",
      bodyContent: "{{> reg_details}}",
      sendMode: "personal",
      batchSize: 50,
      filter: { audience: "attendees" },
    };
    const preview = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", input);
    expect(preview.status, await preview.clone().text()).toBe(200);
    const reviewed = eventEmailCampaignPreviewResponseSchema.parse(await preview.json());
    expect(reviewed.recipientCount).toBe(2);
    expect(reviewed.text).toContain("Original agreement");
    expect(reviewed.html.match(/<li\b/g)).toHaveLength(2);
    expect(reviewed.html).not.toContain("&gt; -");
    expect(reviewed.text).not.toContain("Replacement agreement");
    expect(reviewed.text).not.toContain("Speaker-only agreement");
    const accepted = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns", {
      ...input,
      previewToken: reviewed.previewToken,
    });
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const queued = await queryAll<{ recipient_email: string; payload_json: string }>(
      env.DB,
      "SELECT recipient_email,payload_json FROM email_outbox WHERE event_id=? ORDER BY recipient_email",
      [eventId],
    );
    expect(queued).toHaveLength(2);
    const resources = await loadEmailRenderResources(env.DB);
    for (const [index, row] of queued.entries()) {
      const data = JSON.parse(row.payload_json) as Record<string, unknown>;
      const rendered = await renderEmail(
        readDirectEmailBody(data)!,
        { ...data, _partials: resources.partials },
        resources.layoutHtml,
        "markdown",
      );
      expect(rendered.text.includes("Original agreement")).toBe(index === 0);
      expect(rendered.text.includes("Privacy agreement")).toBe(index === 0);
      expect(rendered.html.match(/<li\b/g) ?? []).toHaveLength(index === 0 ? 2 : 0);
      expect(rendered.html).not.toContain("&gt; -");
      expect(rendered.text).not.toContain("Replacement agreement");
      expect(rendered.text).not.toContain("Speaker-only agreement");
      expect(rendered.text).not.toContain("{{acceptedTermsText}}");
    }
  });

  it("matches the registration population for mixed attendance and waitlist days", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const event = await getEventBySlug(env.DB, "pqc-2026");
    for (const [index, date] of [fixtureDate("2026-12-01"), fixtureDate("2026-12-02")].entries()) {
      await env.DB.prepare(`INSERT INTO event_days
        (id,event_id,day_date,sort_order,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
        .bind(
          `filter-day-${index}`,
          eventId,
          date,
          index,
          fixtureDate("2026-11-01T00:00:00.000Z"),
          fixtureDate("2026-11-01T00:00:00.000Z"),
        )
        .run();
    }
    for (const [name, secondType, waitlist] of [
      ["partial", "not_attending", null],
      ["mixed", "in_person", "waiting"],
      ["accepted", "in_person", "accepted"],
      ["cross-type", "virtual", "offered"],
      ["fully-waitlisted", "in_person", "waiting"],
    ] as const) {
      const id = `filter-${name}`;
      const userId = await insertUser(env.DB, `${id}@example.test`);
      await env.DB.prepare(`INSERT INTO registrations
        (id,event_id,user_id,status,source_type,manage_link_secret,created_at,updated_at)
        VALUES (?,?,?,'registered','direct',?,?,?)`)
        .bind(id, eventId, userId, id, fixtureDate("2026-11-01T00:00:00.000Z"), fixtureDate("2026-11-01T00:00:00.000Z"))
        .run();
      for (const [day, type] of [
        [0, "in_person"],
        [1, secondType],
      ] as const) {
        await env.DB.prepare(`INSERT INTO registration_day_attendance
          (id,registration_id,event_day_id,attendance_type,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
          .bind(
            `${id}-${day}`,
            id,
            `filter-day-${day}`,
            type,
            fixtureDate("2026-11-01T00:00:00.000Z"),
            fixtureDate("2026-11-01T00:00:00.000Z"),
          )
          .run();
        if (waitlist && (day === 1 || name === "fully-waitlisted")) {
          await env.DB.prepare(`INSERT INTO event_day_waitlist_entries
            (id,event_id,event_day_id,registration_id,user_id,priority_lane,status,position,created_at,updated_at)
            VALUES (?,?,?,?,?,'general',?,1,?,?)`)
            .bind(
              `${id}-${day}`,
              eventId,
              `filter-day-${day}`,
              id,
              userId,
              waitlist,
              fixtureDate("2026-11-01T00:00:00.000Z"),
              fixtureDate("2026-11-01T00:00:00.000Z"),
            )
            .run();
        }
      }
    }
    for (const dayDate of [undefined, fixtureDate("2026-12-01"), fixtureDate("2026-12-02")]) {
      for (const [dayWaitlistStatus, waitlisted] of [
        ["none", "false"],
        ["active", "true"],
      ] as const) {
        const population = registrationPopulationFilter(eventId, {
          status: "registered",
          attendance_type: "in_person",
          waitlisted,
          day_dates: dayDate,
        });
        const expected = await queryAll<{ id: string }>(
          env.DB,
          `SELECT r.id ${population.fromSql} ORDER BY r.id`,
          population.bindings,
        );
        const campaign = attendeeCampaignSelection(
          event,
          {
            audience: "attendees",
            attendanceType: "in_person",
            dayDate,
            dayWaitlistStatus,
          },
          100,
        );
        const actual = await queryAll<{ registration_id: string }>(env.DB, campaign.sql, campaign.bindings);
        expect(actual.map((row) => row.registration_id).sort()).toEqual(expected.map((row) => row.id));
        if (!dayDate && dayWaitlistStatus === "none") {
          expect(actual.map((row) => row.registration_id).sort()).toEqual([
            "filter-accepted",
            "filter-cross-type",
            "filter-mixed",
            "filter-partial",
          ]);
        }
      }
    }
    for (const dayWaitlistStatus of ["waiting", "offered", "accepted"] as const) {
      const campaign = attendeeCampaignSelection(
        event,
        {
          audience: "attendees",
          attendanceType: "in_person",
          dayWaitlistStatus,
        },
        100,
      );
      const rows = await queryAll<{ registration_id: string }>(env.DB, campaign.sql, campaign.bindings);
      expect(rows.map((row) => row.registration_id).sort()).toEqual(
        dayWaitlistStatus === "waiting"
          ? ["filter-fully-waitlisted", "filter-mixed"]
          : dayWaitlistStatus === "accepted"
            ? ["filter-accepted"]
            : [],
      );
    }
  });

  it("loads attendee details for a large event without per-recipient query batches", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const users = Array.from({ length: 101 }, (_, index) => ({
      id: `campaign-user-${index}`,
      email: `campaign-user-${index}@example.test`,
      manageTokenHash: `campaign-manage-token-${index}`,
      registrationId: `campaign-registration-${index}`,
      attendanceType: index === 100 ? "in_person" : "virtual",
    }));

    await env.DB.batch(
      users.map((user) =>
        env.DB.prepare(
          `INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
        ).bind(user.id, user.email, user.email, "Campaign", `User ${user.id.split("-").pop()}`),
      ),
    );
    await env.DB.batch(
      users.map((user) =>
        env.DB.prepare(
          `INSERT INTO registrations (
               id, event_id, user_id, status, source_type,
               manage_link_secret, created_at, updated_at
             ) VALUES (?, ?, ?, 'registered', 'direct', ?, datetime('now'), datetime('now'))`,
        ).bind(user.registrationId, eventId, user.id, user.manageTokenHash),
      ),
    );

    const enrichedUser = users[100];
    if (!enrichedUser) throw new Error("Expected the 101st campaign user to exist");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO event_days (id, event_id, day_date, label, sort_order, attendance_options_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      ).bind(
        "campaign-day-101",
        eventId,
        fixtureDate("2026-12-02"),
        "Day 2",
        10,
        JSON.stringify([{ value: "moon_base", label: "Moon base", capacity: 1, accessMode: "physical" }]),
      ),
      env.DB.prepare(
        `INSERT INTO registration_day_attendance (
             id, registration_id, event_day_id, attendance_type, created_at, updated_at
           ) VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`,
      ).bind("campaign-attendance-101", enrichedUser.registrationId, "campaign-day-101", "moon_base"),
      env.DB.prepare(
        `INSERT INTO event_day_waitlist_entries (
             id, event_id, event_day_id, registration_id, user_id, priority_lane,
             status, position, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'general', 'waiting', ?, datetime('now'), datetime('now'))`,
      ).bind("campaign-waitlist-101", eventId, "campaign-day-101", enrichedUser.registrationId, enrichedUser.id, 1),
    ]);

    const event = await getEventBySlug(env.DB, "pqc-2026");
    const profile = profileD1Flow(env.DB);
    const recipients = await listCampaignRecipients(profile.db, event, "https://app.test", {
      audience: "attendees",
      attendeeStatus: "registered",
      dayWaitlistStatus: "all",
    });

    expect(recipients).toHaveLength(users.length);
    expect(recipients[0].templateData.dayWaitlist).toEqual([]);
    expect(recipients[0].templateData.attendanceLabel).toBe("");
    expect(recipients[0].templateData).not.toHaveProperty("attendanceType");
    const enrichedRecipient = recipients.find((recipient) => recipient.email === enrichedUser.email);
    expect(enrichedRecipient?.templateData).not.toHaveProperty("attendanceType");
    expect(enrichedRecipient?.templateData.dayAttendance).toEqual([
      {
        dayLabel: "Day 2",
        attendanceLabel: "Moon base",
        statusLabel: "Waitlisted",
        statusNote: "waitlisted",
        waitlistStatus: "waiting",
        isWaitlisted: true,
        isWaitlistOffer: false,
      },
    ]);
    expect(enrichedRecipient?.templateData.dayWaitlist).toEqual([
      { dayDate: fixtureDate("2026-12-02"), status: "waiting" },
    ]);
    expect(attendeeEnrichmentQueryCounts(profile).dayAttendance).toBe(1);
    expect(attendeeEnrichmentQueryCounts(profile).dayWaitlist).toBe(1);
  });

  it("rejects an over-limit audience before loading per-registration enrichment", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const users = Array.from({ length: 3 }, (_, index) => ({
      id: `limited-campaign-user-${index}`,
      email: `limited-campaign-user-${index}@example.test`,
      registrationId: `limited-campaign-registration-${index}`,
    }));
    await env.DB.batch(
      users.flatMap((user) => [
        env.DB.prepare(
          `INSERT INTO users (id, email, normalized_email, created_at, updated_at)
           VALUES (?, ?, ?, datetime('now'), datetime('now'))`,
        ).bind(user.id, user.email, user.email),
        env.DB.prepare(
          `INSERT INTO registrations (
             id, event_id, user_id, status, source_type,
             manage_link_secret, created_at, updated_at
           ) VALUES (?, ?, ?, 'registered', 'direct', ?, datetime('now'), datetime('now'))`,
        ).bind(user.registrationId, eventId, user.id, `limited-token-${user.id}`),
      ]),
    );

    const event = await getEventBySlug(env.DB, "pqc-2026");
    const profile = profileD1Flow(env.DB);
    await expect(
      listCampaignRecipients(
        profile.db,
        event,
        "https://app.test",
        { audience: "attendees", attendeeStatus: "registered" },
        { maxRecipients: 2 },
      ),
    ).rejects.toMatchObject({ status: 422, code: "CAMPAIGN_RECIPIENT_LIMIT_EXCEEDED" });
    expect(attendeeEnrichmentQueryCounts(profile)).toEqual({ dayAttendance: 0, dayWaitlist: 0 });
  });

  it("accepts over 10,000 recipients before delivery and resumes bounded pages without duplicate sends", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const admin = (await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL))[0];
    if (!admin) throw new Error("Expected the seeded admin to exist");
    const rawToken = await createAdminSession(env.DB, admin.id, "campaign-bulk-test-token");
    await seedCampaignTemplates(admin.id);
    const users = Array.from({ length: 10_001 }, (_, index) => ({
      id: `campaign-send-user-${index}`,
      email: `campaign-send-user-${index}@example.test`,
      registrationId: `campaign-send-registration-${index}`,
    }));

    for (let offset = 0; offset < users.length; offset += 250) {
      const slice = users.slice(offset, offset + 250);
      await env.DB.batch([
        ...slice.map((user) =>
          env.DB.prepare(
            `INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
          ).bind(user.id, user.email, user.email, "Campaign", `User ${offset}`),
        ),
        ...slice.map((user) =>
          env.DB.prepare(
            `INSERT INTO registrations (
                 id, event_id, user_id, status, source_type,
                 manage_link_secret, created_at, updated_at
               ) VALUES (?, ?, ?, 'registered', 'direct', ?, datetime('now'), datetime('now'))`,
          ).bind(user.registrationId, eventId, user.id, `original-manage-token-${user.id}`),
        ),
      ]);
    }

    const body = {
      subjectOverride: "Campaign update",
      bodyContent: "Hello {{firstName}}",
      messageType: "promotional" as const,
      sendMode: "personal" as const,
      batchSize: 500,
      filter: { audience: "attendees" as const, attendeeStatus: "registered" as const },
    };
    const makeRequest = (requestBody: unknown, action: "preview" | "create") =>
      new Request(
        action === "preview"
          ? "https://app.test/api/v1/events/pqc-2026/email/campaigns/previews"
          : "https://app.test/api/v1/events/pqc-2026/email/campaigns",
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
          body: JSON.stringify(requestBody),
        },
      );
    const previewProfile = profileD1Flow(env.DB);
    const previewResponse = await app.fetch(
      makeRequest(body, "preview"),
      { ...env, DB: previewProfile.db } as any,
      { passThroughOnException: () => {}, waitUntil: () => {} } as any,
    );
    const preview = (await previewResponse.json()) as {
      previewToken: string;
      recipientCount: number;
      sampleRecipients: string[];
    };
    expect(preview.recipientCount).toBe(users.length);
    expect(preview.sampleRecipients).toHaveLength(10);
    expect(previewResponse.status).toBe(200);
    expect(attendeeEnrichmentQueryCounts(previewProfile)).toEqual({ dayAttendance: 1, dayWaitlist: 1 });

    const changedSettings = await app.fetch(
      makeRequest({ ...body, subjectOverride: "Changed after review", previewToken: preview.previewToken }, "create"),
      env as any,
      { passThroughOnException: () => {}, waitUntil: () => {} } as any,
    );
    expect(changedSettings.status).toBe(409);
    await env.DB.prepare("UPDATE registrations SET status = 'cancelled' WHERE id = ?")
      .bind(users[0].registrationId)
      .run();
    const changedAudience = await app.fetch(
      makeRequest({ ...body, previewToken: preview.previewToken }, "create"),
      env as any,
      { passThroughOnException: () => {}, waitUntil: () => {} } as any,
    );
    expect(changedAudience.status).toBe(409);
    await env.DB.prepare("UPDATE registrations SET status = 'registered' WHERE id = ?")
      .bind(users[0].registrationId)
      .run();

    const profile = profileD1Flow(env.DB);
    const batchDb = profile.db;
    let backgroundCalls = 0;
    const sendResponse = await app.fetch(
      makeRequest({ ...body, previewToken: preview.previewToken }, "create"),
      { ...env, DB: batchDb } as any,
      {
        passThroughOnException: () => {},
        waitUntil: () => {
          backgroundCalls += 1;
        },
      } as any,
    );
    const sendBody = (await sendResponse.json()) as {
      queuedRecipients: number;
      queuedBatches: number;
      stagedRecipients: number;
    };

    expect(sendResponse.status).toBe(202);
    expect(sendBody.queuedRecipients).toBe(users.length);
    expect(sendBody.queuedBatches).toBe(users.length);
    expect(sendBody.stagedRecipients).toBe(100);
    expect((await profile.report()).roundTrips).toBeLessThanOrEqual(18);
    expect(backgroundCalls).toBe(0);
    expect((await queryAll<{ count: number }>(env.DB, "SELECT COUNT(*) AS count FROM email_outbox"))[0]?.count).toBe(
      100,
    );
    const retryResponse = await app.fetch(
      makeRequest({ ...body, previewToken: preview.previewToken }, "create"),
      env as any,
      { passThroughOnException: () => {}, waitUntil: () => {} } as any,
    );
    expect(retryResponse.status).toBe(202);
    expect(await queryAll(env.DB, "SELECT id FROM event_email_campaigns WHERE status = 'queued'")).toHaveLength(1);
    let firstPage = { processed: 0, queued: 0 };
    const racedPageDb = mutateBeforeMatchingBatch(env.DB, "INSERT INTO email_outbox", async () => {
      firstPage = await dispatchEventEmailCampaignPage(env.DB);
    });
    expect(await dispatchEventEmailCampaignPage(racedPageDb)).toEqual({ processed: 0, queued: 0 });
    expect(firstPage).toEqual({ processed: 100, queued: 100 });
    const stageResponse = await campaignRequest(env.DB, rawToken, "/api/v1/email/campaigns/stage", {});
    expect(stageResponse.status).toBe(200);
    expect(await stageResponse.json()).toMatchObject({
      success: true,
      processedRecipients: 100,
      stagedRecipients: 100,
      remainingRecipients: users.length - 400,
    });
    expect(await dispatchEventEmailCampaignPages(env.DB, 20)).toEqual({ processed: 2000, queued: 2000 });
    // A new invocation resumes the persisted cursor, including the final partial page.
    for (let remaining = users.length - 2300 - firstPage.processed; remaining > 0;) {
      const page = await dispatchEventEmailCampaignPage(env.DB);
      expect(page.processed).toBeGreaterThan(0);
      expect(page.processed).toBeLessThanOrEqual(100);
      remaining -= page.processed;
    }
    expect(await dispatchEventEmailCampaignPage(env.DB)).toEqual({ processed: 0, queued: 0 });
    expect(await queryAll(env.DB, "SELECT id FROM event_email_campaigns WHERE status = 'complete'")).toHaveLength(1);
    for (let pass = 0; pass < Math.ceil(users.length / 1000); pass += 1) await cleanExpiredCampaignSnapshots(env.DB);
    expect(await queryAll(env.DB, "SELECT email FROM event_email_campaign_recipients")).toHaveLength(0);
    expect((await queryAll<{ count: number }>(env.DB, "SELECT COUNT(*) AS count FROM email_outbox"))[0]?.count).toBe(
      users.length,
    );
    expect(
      (
        await queryAll<{ count: number }>(
          env.DB,
          "SELECT COUNT(*) AS count FROM registrations WHERE manage_link_secret LIKE 'original-manage-token-%'",
        )
      )[0]?.count,
    ).toBe(users.length);
  }, 30_000);

  it("keeps BCC pages within the reviewed size and skips recipients who no longer match", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const [admin] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    await seedCampaignTemplates(admin.id);
    const token = await createAdminSession(env.DB, admin.id, "campaign-bcc-pages");
    for (let index = 0; index < 5; index += 1) {
      const userId = await insertUser(env.DB, `bcc-${index}@example.test`);
      await env.DB.prepare(
        `INSERT INTO registrations
        (id, event_id, user_id, status, source_type, manage_link_secret, created_at, updated_at)
        VALUES (?, ?, ?, 'registered', 'direct', ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      )
        .bind(`bcc-registration-${index}`, eventId, userId, crypto.randomUUID())
        .run();
    }
    const input = {
      subjectOverride: "Event update",
      bodyContent: "The event starts soon.",
      sendMode: "bcc_batch",
      batchSize: 2,
      filter: { audience: "attendees" },
    };
    const preview = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", input);
    const reviewed = (await preview.json()) as { previewToken: string; recipientCount: number; batchCount: number };
    expect(reviewed).toMatchObject({ recipientCount: 5, batchCount: 3 });
    const create = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns", {
      ...input,
      previewToken: reviewed.previewToken,
    });
    expect(create.status).toBe(202);
    expect(eventEmailCampaignResponseSchema.parse(await create.json()).stagedRecipients).toBe(2);
    await env.DB.prepare("UPDATE registrations SET status = 'cancelled' WHERE id = 'bcc-registration-4'").run();
    expect(await dispatchEventEmailCampaignPage(env.DB)).toEqual({ processed: 2, queued: 2 });
    expect(await dispatchEventEmailCampaignPage(env.DB)).toEqual({ processed: 1, queued: 0 });
    const queued = await queryAll<{ recipient_email: string; payload_json: string }>(
      env.DB,
      "SELECT recipient_email, payload_json FROM email_outbox ORDER BY recipient_email",
    );
    expect(queued.map((row) => [row.recipient_email, ...JSON.parse(row.payload_json).__bccRecipients])).toEqual([
      ["bcc-0@example.test", "bcc-1@example.test"],
      ["bcc-2@example.test", "bcc-3@example.test"],
    ]);
  });

  it("supports event-scoped writers and atomically rejects permission revocation before queue commit", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const [{ id: administratorId }] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    await seedCampaignTemplates(administratorId);
    const writerId = await insertUser(env.DB, `campaign-writer-${crypto.randomUUID()}@example.test`);
    await env.DB.prepare(
      `INSERT INTO permission_grants
         (id, user_id, permission, context_type, context_id, granted_by_user_id, created_at)
       VALUES (?, ?, 'events:write', 'event', ?, ?, datetime('now'))`,
    )
      .bind(crypto.randomUUID(), writerId, eventId, administratorId)
      .run();
    const token = await createAdminSession(env.DB, writerId, `campaign-writer-${crypto.randomUUID()}`);
    expect((await campaignRequest(env.DB, token, "/api/v1/email/campaigns/stage", {})).status).toBe(403);
    const attendeeId = await insertUser(env.DB, `campaign-attendee-${crypto.randomUUID()}@example.test`);
    await env.DB.prepare(
      `INSERT INTO registrations
         (id, event_id, user_id, status, source_type, manage_link_secret, created_at, updated_at)
       VALUES (?, ?, ?, 'registered', 'direct', ?, datetime('now'), datetime('now'))`,
    )
      .bind(crypto.randomUUID(), eventId, attendeeId, crypto.randomUUID())
      .run();
    const input = {
      subjectOverride: "Scoped event update",
      bodyContent: "Hello {{firstName}}",
      messageType: "transactional" as const,
      sendMode: "personal" as const,
      batchSize: 50,
      filter: { audience: "attendees" as const, attendeeStatus: "registered" as const },
    };
    const preview = await campaignRequest(env.DB, token, "/api/v1/events/pqc-2026/email/campaigns/previews", input);
    expect(preview.status, await preview.clone().text()).toBe(200);
    const previewBody = (await preview.json()) as { previewToken: string };

    const racedDb = mutateBeforeMatchingBatch(env.DB, "UPDATE event_email_campaigns SET status", () =>
      env.DB.prepare(
        `UPDATE permission_grants
            SET revoked_at = datetime('now')
          WHERE user_id = ? AND permission = 'events:write' AND context_type = 'event' AND context_id = ?`,
      )
        .bind(writerId, eventId)
        .run(),
    );
    const create = await campaignRequest(racedDb, token, "/api/v1/events/pqc-2026/email/campaigns", {
      ...input,
      previewToken: previewBody.previewToken,
    });
    expect(create.status, await create.clone().text()).toBe(409);
    await expect(create.json()).resolves.toMatchObject({ error: { code: "EVENT_COMMUNICATION_ACCESS_CHANGED" } });
    await expect(
      env.DB.prepare("SELECT COUNT(*) AS count FROM email_outbox").first<{ count: number }>(),
    ).resolves.toEqual({ count: 0 });
  });

  it("uses the same campaign resource for a selected group event manager", async () => {
    const administratorId = await insertUser(env.DB, `campaign-admin-${crypto.randomUUID()}@example.test`);
    const grants = await grantAdministrator(env.DB, administratorId);
    const administrator = {
      identityType: "user" as const,
      id: administratorId,
      email: `campaign-admin-${administratorId}@example.test`,
      role: "user",
      grants,
    };
    const group = await createGroup(env.DB, administrator, {
      typeKey: "working_group",
      name: `Campaign group ${crypto.randomUUID()}`,
      visibility: "authenticated",
      eligibilityMode: "open",
    });
    const created = await createGroupManagedEvent(env.DB, administrator, group.id, {
      name: "Campaign group event",
      slug: `campaign-group-event-${crypto.randomUUID()}`,
      timezone: "Europe/Amsterdam",
      startsAt: fixtureDate("2027-04-12T08:00:00.000Z"),
      endsAt: fixtureDate("2027-04-12T17:00:00.000Z"),
      profileKey: "workshop",
      registrationPolicy: "no_registration",
      inviteLimitAttendee: 5,
      links: [],
    });
    const token = await createAdminSession(env.DB, administratorId, `campaign-group-${crypto.randomUUID()}`);
    const response = await campaignRequest(
      env.DB,
      token,
      `/api/v1/groups/${group.id}/events/${created.eventId}/email/campaigns/previews`,
      {
        subjectOverride: "Group event update",
        bodyContent: "Hello",
        messageType: "transactional",
        sendMode: "personal",
        batchSize: 50,
        filter: { audience: "attendees", attendeeStatus: "registered" },
      },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: true, recipientCount: 0 });
  });
});
