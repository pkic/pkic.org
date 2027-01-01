import { ADMINISTRATOR_FIXTURE_USER_SQL } from "./helpers/administrator";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { createUserBackedAuthAdmin } from "../functions/_lib/auth/admin-identity";
import { processOutboxById, processPendingOutbox, queueEmail } from "../functions/_lib/email/outbox";
import { activateTemplateVersion, createTemplateVersion } from "../functions/_lib/email/templates";
import { processEmailOutboxCommand, resetFailedEmailOutboxCommand } from "../functions/_lib/services/email-outbox";
import { processCloudflareEmailQueue } from "../functions/_lib/services/cloudflare-email-events";
import type { Env } from "../functions/_lib/types";
import app from "./helpers/app";
import { createAdminSession } from "./helpers/auth";
import { queryAll, seedEventAndAdmin } from "./helpers/context";
import { mutateBeforeMatchingQuery, mutateBeforeNextBatch } from "./helpers/database-races";
import { resetDb } from "./helpers/reset-db";
import { seedPersona } from "./personas/seed";
import { fixtureDate } from "./helpers/fixture-calendar";

const workerEnv = env as unknown as Env;

async function seedTemplate(adminId: string, key: string, content: string, subject: string): Promise<void> {
  const version = await createTemplateVersion(env.DB, {
    templateKey: key,
    content,
    subjectTemplate: subject,
    createdByUserId: adminId,
  });
  await activateTemplateVersion(env.DB, { templateKey: key, version: version.version });
}

async function seedTemplates(adminId: string): Promise<void> {
  await seedTemplate(adminId, "email_layout", "{{{body_html}}}", "Layout");
  await seedTemplate(adminId, "partial_reg_details", "Registration details", "Registration details");
  await seedTemplate(adminId, "partial_sponsors_block", "Sponsors", "Sponsors");
  await seedTemplate(adminId, "partial_about_pkic", "About", "About");
  await seedTemplate(adminId, "partial_donation_request", "Donate", "Donate");
  await seedTemplate(adminId, "attendee_invite", "Hello {{firstName}}", "Invite");
}

function sendGridAccepted() {
  let sequence = 0;
  return vi.fn(async () => {
    sequence += 1;
    return new Response(null, { status: 202, headers: { "x-message-id": `message-${sequence}` } });
  });
}

async function call(token: string, path: string, body: unknown, environment: Env = workerEnv): Promise<Response> {
  return app.fetch(
    new Request(`https://app.test${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    environment as any,
    { passThroughOnException() {}, waitUntil() {} } as any,
  );
}

describe("canonical email-outbox commands", () => {
  let eventId: string;
  let adminId: string;
  let adminToken: string;

  beforeEach(async () => {
    await resetDb();
    ({ eventId } = await seedEventAndAdmin(env.DB));
    [{ id: adminId }] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    adminToken = await createAdminSession(env.DB, adminId, "email-command-admin");
    await seedTemplates(adminId);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function queue(recipientEmail: string): Promise<string> {
    return queueEmail(env.DB, {
      eventId,
      templateKey: "attendee_invite",
      recipientEmail,
      messageType: "transactional",
      data: { firstName: recipientEmail },
    });
  }

  it("switches after a confirmed provider rejection and keeps promotional email on SendGrid", async () => {
    const transactional = await queue("retry@example.test");
    const promotional = await queueEmail(env.DB, {
      templateKey: "attendee_invite",
      recipientEmail: "promotion@example.test",
      messageType: "promotional",
      data: { firstName: "Test" },
    });
    const send = vi.fn(async () => ({ messageId: "cloudflare-message" }));
    const providers: Env = {
      ...workerEnv,
      CLOUDFLARE_EMAIL_ENABLED: "true",
      CLOUDFLARE_EMAIL_EVENT_DOMAINS: "mail.example.test",
      CLOUDFLARE_EMAIL_FALLBACK_ENABLED: "true",
      CLOUDFLARE_EMAIL_PILOT_RECIPIENTS: "promotion@example.test",
      TRANSACTIONAL_EMAIL: { send },
    };
    const accepted = sendGridAccepted();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockImplementation(accepted);
    vi.stubGlobal("fetch", fetch);

    await expect(processOutboxById(env.DB, providers, transactional)).rejects.toMatchObject({
      code: "SENDGRID_SEND_FAILED",
    });
    await env.DB.prepare("UPDATE email_outbox SET send_after = created_at WHERE id = ?").bind(transactional).run();
    await expect(processOutboxById(env.DB, providers, transactional)).resolves.toBe(true);
    await expect(processOutboxById(env.DB, providers, promotional)).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: "retry@example.test" }));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(
      await queryAll(env.DB, "SELECT provider, provider_fallback FROM email_outbox WHERE id = ?", [transactional]),
    ).toEqual([{ provider: "cloudflare", provider_fallback: "used" }]);
    const ack = vi.fn();
    const retry = vi.fn();
    await processCloudflareEmailQueue(
      {
        messages: [
          {
            ack,
            retry,
            attempts: 1,
            body: {
              type: "cf.email.sending.message.delivered",
              source: { type: "email.sending", domain: "mail.example.test" },
              payload: {
                eventId: crypto.randomUUID(),
                messageId: "cloudflare-message",
                recipient: "retry@example.test",
                terminal: true,
                delivery: { smtpEnhancedStatusCode: "2.0.0" },
              },
              metadata: { eventSchemaVersion: 1, eventTimestamp: new Date().toISOString() },
            },
          },
        ],
      } as unknown as MessageBatch<unknown>,
      providers,
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(await queryAll(env.DB, "SELECT status FROM email_outbox WHERE id = ?", [transactional])).toEqual([
      { status: "delivered" },
    ]);
  });

  it("enforces late complaints from the configured Cloudflare domain after the provider ID changes", async () => {
    const recipient = "late-complaint@example.test";
    const id = await queue(recipient);
    await env.DB.prepare(
      "UPDATE email_outbox SET provider = 'cloudflare', provider_message_id = 'new-message', status = 'sent' WHERE id = ?",
    )
      .bind(id)
      .run();
    const complaint = (email: string, domain: string) => ({
      ack: vi.fn(),
      retry: vi.fn(),
      attempts: 1,
      body: {
        type: "cf.email.sending.message.complained",
        source: { type: "email.sending", domain },
        payload: {
          eventId: crypto.randomUUID(),
          messageId: "old-message",
          recipient: email,
          terminal: true,
          delivery: {},
        },
        metadata: { eventSchemaVersion: 1, eventTimestamp: new Date().toISOString() },
      },
    });
    const valid = complaint(recipient, "mail.example.test");
    const foreign = complaint("foreign@example.test", "other.example.test");
    const bounce = complaint("invalid-address@example.test", "mail.example.test");
    await processCloudflareEmailQueue(
      {
        messages: [
          valid,
          foreign,
          {
            ...bounce,
            body: {
              ...bounce.body,
              type: "cf.email.sending.message.bounced",
              payload: {
                ...bounce.body.payload,
                bounce: { type: "hard" },
                delivery: { smtpEnhancedStatusCode: "5.1.1" },
              },
            },
          },
        ],
      } as unknown as MessageBatch<unknown>,
      { ...workerEnv, CLOUDFLARE_EMAIL_EVENT_DOMAINS: "mail.example.test" },
    );
    expect(valid.ack).toHaveBeenCalledOnce();
    expect(valid.retry).not.toHaveBeenCalled();
    expect(bounce.retry).toHaveBeenCalledOnce();
    expect(await queryAll(env.DB, "SELECT email FROM email_address_suppressions")).toEqual([
      { email: "invalid-address@example.test" },
    ]);
    expect(
      await queryAll(env.DB, "SELECT email FROM unsubscribes WHERE channel = 'email' AND scope_type = 'global'"),
    ).toEqual([{ email: recipient }]);
    expect(await queryAll(env.DB, "SELECT status, provider_message_id FROM email_outbox WHERE id = ?", [id])).toEqual([
      { status: "sent", provider_message_id: "new-message" },
    ]);
  });

  it("skips a stale claim when the recipient changes after selection", async () => {
    const id = await queue("old-recipient@example.test");
    const recipient = "replacement@example.test";
    await env.DB.prepare(
      "INSERT INTO unsubscribes (id, email, channel, scope_type, created_at) VALUES (?, ?, 'email', 'global', ?)",
    )
      .bind(crypto.randomUUID(), recipient, new Date().toISOString())
      .run();
    const db = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("SET status = 'sending'"),
      () => env.DB.prepare("UPDATE email_outbox SET recipient_email = ? WHERE id = ?").bind(recipient, id).run(),
    );
    const fetch = sendGridAccepted();
    vi.stubGlobal("fetch", fetch);

    await expect(processOutboxById(db, workerEnv, id)).resolves.toBe(false);
    expect(await queryAll(env.DB, "SELECT status FROM email_outbox WHERE id = ?", [id])).toEqual([
      { status: "queued" },
    ]);
    await expect(processOutboxById(env.DB, workerEnv, id)).resolves.toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(await queryAll(env.DB, "SELECT status FROM email_outbox WHERE id = ?", [id])).toEqual([
      { status: "cancelled" },
    ]);
  });

  it.each(["template", "owner"])("skips a stale claim when its %s changes after selection", async (change) => {
    const id = await queue("envelope-race@example.test");
    const db = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("SET status = 'sending'"),
      () =>
        change === "template"
          ? env.DB.prepare("UPDATE email_outbox SET template_key='agenda_session_invitation' WHERE id=?").bind(id).run()
          : env.DB.prepare("UPDATE email_outbox SET recipient_user_id=? WHERE id=?").bind(adminId, id).run(),
    );
    const send = sendGridAccepted();
    vi.stubGlobal("fetch", send);
    await expect(processOutboxById(db, workerEnv, id)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(await queryAll(env.DB, "SELECT status FROM email_outbox WHERE id=?", [id])).toEqual([{ status: "queued" }]);
  });

  it("continues a campaign batch when its first recipient has opted out", async () => {
    await env.DB.prepare(
      "INSERT INTO unsubscribes (id, email, channel, scope_type, created_at) VALUES (?, ?, 'email', 'global', ?)",
    )
      .bind(crypto.randomUUID(), "opted-out@example.test", new Date().toISOString())
      .run();
    const id = await queueEmail(env.DB, {
      templateKey: "__direct__",
      recipientEmail: "opted-out@example.test",
      subject: "Campaign",
      messageType: "promotional",
      data: {
        __directBodyContent: "Synthetic announcement",
        __campaignAudience: "attendees",
        __bccRecipients: ["allowed@example.test"],
      },
    });
    const fetch = vi.fn(async (_url: string, _request: RequestInit) => new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    await expect(processOutboxById(env.DB, workerEnv, id)).resolves.toBe(true);
    expect(JSON.parse(fetch.mock.calls[0][1].body as string).personalizations[0].to).toEqual([
      { email: "allowed@example.test" },
    ]);
    expect(await queryAll(env.DB, "SELECT recipient_email FROM email_outbox WHERE id = ?", [id])).toEqual([
      { recipient_email: "allowed@example.test" },
    ]);
  });

  it("pins a retry to Cloudflare and leaves promotional messages untouched", async () => {
    const transactional = await queue("retry-provider@example.test");
    const promotional = await queueEmail(env.DB, {
      templateKey: "attendee_invite",
      recipientEmail: "promotion-retry@example.test",
      messageType: "promotional",
      data: { firstName: "Test" },
    });
    await env.DB.prepare("UPDATE email_outbox SET status = 'failed' WHERE id IN (?, ?)")
      .bind(transactional, promotional)
      .run();
    const send = vi.fn(async () => ({ messageId: "manual-cloudflare-retry" }));
    const fetch = sendGridAccepted();
    vi.stubGlobal("fetch", fetch);
    const input = { ids: [transactional, promotional], provider: "cloudflare" };
    const unavailable = await call(adminToken, "/api/v1/email/outbox/reset-failed", input);
    expect(unavailable.status).toBe(409);
    const response = await call(adminToken, "/api/v1/email/outbox/reset-failed", input, {
      ...workerEnv,
      TRANSACTIONAL_EMAIL: { send },
      CLOUDFLARE_EMAIL_ENABLED: "true",
      CLOUDFLARE_EMAIL_EVENT_DOMAINS: "mail.example.test",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ reset: 1, processed: 1, failed: 0 });
    expect(send).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(
      await queryAll(env.DB, "SELECT status, retry_provider FROM email_outbox WHERE id = ?", [promotional]),
    ).toEqual([{ status: "failed", retry_provider: null }]);
  });

  it("holds ambiguous Cloudflare deliveries even when an operator requests a SendGrid retry", async () => {
    const id = await queue("ambiguous@example.test");
    const send = vi.fn(async () => {
      throw new Error("Binding disconnected");
    });
    const fetch = sendGridAccepted();
    vi.stubGlobal("fetch", fetch);
    await expect(
      processOutboxById(
        env.DB,
        {
          ...workerEnv,
          TRANSACTIONAL_EMAIL: { send },
          CLOUDFLARE_EMAIL_ENABLED: "true",
          CLOUDFLARE_EMAIL_EVENT_DOMAINS: "mail.example.test",
          TRANSACTIONAL_EMAIL_DEFAULT_PROVIDER: "cloudflare",
        },
        id,
      ),
    ).rejects.toMatchObject({ code: "CLOUDFLARE_DELIVERY_UNKNOWN" });

    const response = await call(adminToken, "/api/v1/email/outbox/reset-failed", { ids: [id], provider: "sendgrid" });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ reset: 0, processed: 0, failed: 0 });
    expect(fetch).not.toHaveBeenCalled();
    expect(await queryAll(env.DB, "SELECT provider, status FROM email_outbox WHERE id = ?", [id])).toEqual([
      { provider: "cloudflare", status: "delivery_unknown" },
    ]);
  });

  it("clears fallback eligibility from an earlier rejection when a SendGrid attempt becomes ambiguous", async () => {
    const id = await queue("ambiguous-sendgrid@example.test");
    await env.DB.prepare("UPDATE email_outbox SET provider_fallback = 'available' WHERE id = ?").bind(id).run();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Transport disconnected")));

    await expect(processOutboxById(env.DB, workerEnv, id)).rejects.toMatchObject({
      code: "SENDGRID_DELIVERY_UNKNOWN",
    });
    expect(await queryAll(env.DB, "SELECT status, provider_fallback FROM email_outbox WHERE id = ?", [id])).toEqual([
      { status: "delivery_unknown", provider_fallback: null },
    ]);
  });

  it("resets and processes only rows actually changed by the explicit selection", async () => {
    const selectedId = await queue("selected@example.test");
    const unrelatedId = await queue("unrelated@example.test");
    await env.DB.prepare("UPDATE email_outbox SET status = 'failed' WHERE id = ?").bind(selectedId).run();
    const fetchMock = sendGridAccepted();
    vi.stubGlobal("fetch", fetchMock);

    const response = await call(adminToken, "/api/v1/email/outbox/reset-failed", { ids: [selectedId] });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ reset: 1, processed: 1, failed: 0, skipped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      await queryAll<{ id: string; status: string }>(
        env.DB,
        "SELECT id, status FROM email_outbox WHERE id IN (?, ?) ORDER BY id",
        [selectedId, unrelatedId],
      ),
    ).toEqual(
      [
        { id: selectedId, status: "sent" },
        { id: unrelatedId, status: "queued" },
      ].sort((left, right) => left.id.localeCompare(right.id)),
    );
  });

  it("records the missing-template code on a row whose template is not configured, without contacting the provider", async () => {
    const outboxId = await queueEmail(env.DB, {
      eventId,
      templateKey: "user_magic_link",
      recipientEmail: "missing-template@example.test",
      messageType: "transactional",
      data: {},
    });
    const fetchMock = sendGridAccepted();
    vi.stubGlobal("fetch", fetchMock);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await processPendingOutbox(env.DB, workerEnv, 10);

    expect(fetchMock).not.toHaveBeenCalled();
    const [row] = await queryAll<{ status: string; last_error: string }>(
      env.DB,
      "SELECT status, last_error FROM email_outbox WHERE id = ?",
      [outboxId],
    );
    expect(row?.status).toBe("retrying");
    expect(row?.last_error).toMatch(/^EMAIL_TEMPLATE_NOT_FOUND: /);
    expect(logged.mock.calls.flat().join(" ")).toContain("EMAIL_TEMPLATE_UNAVAILABLE");
    logged.mockRestore();
  });

  it("refuses an outbox id that is not a database id before writing the row", async () => {
    const operationKey = `waitlist-offer:${eventId}:registration:day:${fixtureDate("2026-12-01T00:00:00.000Z")}`;
    await expect(
      queueEmail(env.DB, {
        outboxId: operationKey,
        idempotencyKey: operationKey,
        eventId,
        templateKey: "attendee_invite",
        recipientEmail: "offer@example.test",
        messageType: "transactional",
        data: {},
      }),
    ).rejects.toThrow("must be a database id");
    expect(await queryAll(env.DB, "SELECT id FROM email_outbox WHERE idempotency_key = ?", [operationKey])).toEqual([]);
  });

  it("rejects empty reset selections before any D1 or provider side effect", async () => {
    const fetchMock = sendGridAccepted();
    vi.stubGlobal("fetch", fetchMock);

    const response = await call(adminToken, "/api/v1/email/outbox/reset-failed", { ids: [] });

    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await queryAll(env.DB, "SELECT id FROM audit_log WHERE action LIKE 'email_outbox_reset_%'")).toEqual([]);
  });

  it("rolls back command audit and delivery when live permissions are revoked before the first batch", async () => {
    // An email operator holds read and manage together, as the outbox screen
    // issues them; the revocation below takes only manage away.
    const operator = await seedPersona(env.DB, "emailOperator");
    const userId = operator.userId;
    const grantIds = [operator.grantIds.get("email:read")!, operator.grantIds.get("email:manage")!];
    await queue("revoked@example.test");
    const actor = createUserBackedAuthAdmin({
      id: userId,
      email: "email-operator@example.test",
      grants: [
        { permission: "email:read", contextType: null, contextId: null },
        { permission: "email:manage", contextType: null, contextId: null },
      ],
    });
    const racedDb = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare("UPDATE permission_grants SET revoked_at = datetime('now') WHERE id = ?").bind(grantIds[1]).run(),
    );
    const fetchMock = sendGridAccepted();
    vi.stubGlobal("fetch", fetchMock);

    await expect(processEmailOutboxCommand(racedDb, workerEnv, actor, { limit: 1 })).rejects.toMatchObject({
      status: 409,
      code: "EMAIL_OUTBOX_AUTHORIZATION_CHANGED",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await queryAll(env.DB, "SELECT id FROM audit_log WHERE actor_id = ?", [userId])).toEqual([]);
    expect(
      await queryAll(env.DB, "SELECT status FROM email_outbox WHERE recipient_email = 'revoked@example.test'"),
    ).toEqual([{ status: "queued" }]);
  });

  it("rolls back reset and delivery when live permissions are revoked before the first batch", async () => {
    const operator = await seedPersona(env.DB, "emailOperator");
    const userId = operator.userId;
    const grantIds = [operator.grantIds.get("email:read")!, operator.grantIds.get("email:manage")!];
    const failedId = await queue("reset-revoked@example.test");
    await env.DB.prepare("UPDATE email_outbox SET status = 'failed' WHERE id = ?").bind(failedId).run();
    const actor = createUserBackedAuthAdmin({
      id: userId,
      email: operator.email,
      grants: [
        { permission: "email:read", contextType: null, contextId: null },
        { permission: "email:manage", contextType: null, contextId: null },
      ],
    });
    const racedDb = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare("UPDATE permission_grants SET revoked_at = datetime('now') WHERE id = ?").bind(grantIds[1]).run(),
    );
    const fetchMock = sendGridAccepted();
    vi.stubGlobal("fetch", fetchMock);

    await expect(resetFailedEmailOutboxCommand(racedDb, workerEnv, actor, [failedId])).rejects.toMatchObject({
      status: 409,
      code: "EMAIL_OUTBOX_AUTHORIZATION_CHANGED",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await queryAll(env.DB, "SELECT id FROM audit_log WHERE actor_id = ?", [userId])).toEqual([]);
    expect(await queryAll(env.DB, "SELECT status FROM email_outbox WHERE id = ?", [failedId])).toEqual([
      { status: "failed" },
    ]);
  });

  it("delivers one row at most once when cron and a manual command race", async () => {
    await queue("race@example.test");
    const actor = createUserBackedAuthAdmin({ id: adminId, email: "admin@pkic.org" });
    const fetchMock = sendGridAccepted();
    vi.stubGlobal("fetch", fetchMock);

    const [cron, manual] = await Promise.all([
      processPendingOutbox(env.DB, workerEnv, 1),
      processEmailOutboxCommand(env.DB, workerEnv, actor, { limit: 1 }),
    ]);

    expect(cron.processed + manual.processed).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      await queryAll(env.DB, "SELECT status FROM email_outbox WHERE recipient_email = 'race@example.test'"),
    ).toEqual([{ status: "sent" }]);
  });
});
