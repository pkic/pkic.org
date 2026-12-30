import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { processOutboxById } from "../functions/_lib/email/outbox";
import { validateEmailDeliveryGuard } from "../functions/_lib/email/delivery-guard";
import { getEventById } from "../functions/_lib/services/events";
import { updateRegistrationByIdWithNotification } from "../functions/_lib/services/registrations/update";
import { queueRegistrationStatusEmail } from "../functions/_lib/services/registrations/status-notifications";
import { queryAll, seedEventAndAdmin } from "./helpers/context";
import { mutateBeforeMatchingQuery } from "./helpers/database-races";
import { seedWorkflowEmailTemplates } from "./helpers/event-workflow";
import { createPendingRegistration } from "./helpers/registration-confirmation";
import { resetDb } from "./helpers/reset-db";
import { insertOrganization } from "./helpers/membership";
import { buildCreateIdentityStatement } from "../functions/_lib/services/membership/identities";
import type { DatabaseLike } from "../functions/_lib/types";

beforeEach(resetDb);
afterEach(() => vi.unstubAllGlobals());

async function fixture() {
  const { eventId, admin } = await seedEventAndAdmin(env.DB);
  await seedWorkflowEmailTemplates(env.DB, admin.id);
  const registration = await createPendingRegistration(env.DB, { email: "queued@synthetic.example" });
  const event = await getEventById(env.DB, eventId);
  const queue = (recipientEmailOverride?: string) =>
    queueRegistrationStatusEmail(env.DB, {
      event,
      registrationId: registration.registrationId,
      appBaseUrl: "https://app.test",
      templateKey: "registration_updated",
      subject: "Registration update",
      recipientEmailOverride,
    });
  const provider = vi.fn(async () => new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", provider);
  return { ...registration, eventId, event, queue, provider };
}

async function expectCancelled(outboxId: string, provider: ReturnType<typeof vi.fn>, db: DatabaseLike = env.DB) {
  await expect(processOutboxById(db, env, outboxId)).rejects.toMatchObject({ code: "CAPABILITY_RESOURCE_STALE" });
  expect(provider).not.toHaveBeenCalled();
  expect(await queryAll(env.DB, "SELECT status FROM email_outbox WHERE id=?", [outboxId])).toEqual([
    { status: "cancelled" },
  ]);
  // A terminal obsolete message cannot be revived by the normal retry owner.
  await expect(processOutboxById(env.DB, env, outboxId)).resolves.toBe(false);
}

describe("queued registration notification ownership", () => {
  it("cancels old private content after reporting misuse while delivering a fresh receipt", async () => {
    const f = await fixture();
    const old = await f.queue();
    const updated = await updateRegistrationByIdWithNotification(
      env.DB,
      {
        eventId: f.eventId,
        registrationId: f.registrationId,
        action: "report_unauthorized",
        waitlistClaimWindowHours: 24,
        notification: {
          event: f.event,
          appBaseUrl: "https://app.test",
          templateKey: "registration_unauthorized",
          subject: "Unauthorized registration removed",
        },
      },
      "test",
    );
    await expectCancelled(old.outboxId, f.provider);
    expect(updated.outboxId).toBeTruthy();
    await expect(processOutboxById(env.DB, env, updated.outboxId!)).resolves.toBe(true);
    expect(f.provider).toHaveBeenCalledOnce();
  });

  it.each(["replacement", "erasure", "deactivation"] as const)("cancels mail after account %s", async (change) => {
    const f = await fixture();
    const queued = await f.queue();
    const assignments = {
      replacement: "email='replacement@synthetic.example', normalized_email='replacement@synthetic.example'",
      erasure: "pii_redacted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
      deactivation: "active=0",
    };
    await env.DB.prepare(`UPDATE users SET ${assignments[change]} WHERE id=?`).bind(f.userId).run();
    await expectCancelled(queued.outboxId, f.provider);
  });

  it("delivers to a verified added address, but rechecks ownership after rendering", async () => {
    const f = await fixture();
    const email = "added@synthetic.example";
    await env.DB.prepare(
      "INSERT INTO user_emails(id,user_id,email,normalized_email,created_at,verified_at) VALUES(?,?,?,?,?,?)",
    )
      .bind(crypto.randomUUID(), f.userId, email, email, new Date().toISOString(), new Date().toISOString())
      .run();
    const first = await f.queue(email);
    await expect(processOutboxById(env.DB, env, first.outboxId)).resolves.toBe(true);
    expect(f.provider).toHaveBeenCalledOnce();
    f.provider.mockClear();
    const second = await f.queue(email);
    const db = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("FROM email_template_versions etv"),
      () => env.DB.prepare("DELETE FROM user_emails WHERE user_id=? AND email=?").bind(f.userId, email).run(),
    );
    await expectCancelled(second.outboxId, f.provider, db);
  });

  it("stops mail to a work address when its supporting representation ends", async () => {
    const f = await fixture();
    const identity = await buildCreateIdentityStatement(env.DB, {
      userId: f.userId,
      organizationId: await insertOrganization(env.DB, "Synthetic employer"),
      source: "verified_email",
      verifiedEmailDomain: "synthetic.example",
      startImmediately: true,
    });
    await env.DB.batch([identity.statement]);
    const queued = await f.queue();
    const db = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("FROM email_template_versions etv"),
      () =>
        env.DB.prepare("UPDATE identities SET ended_at=? WHERE id=?")
          .bind(new Date().toISOString(), identity.identityId)
          .run(),
    );
    await expectCancelled(queued.outboxId, f.provider, db);
  });

  it("rechecks the generation after rendering and rejects malformed guard metadata", async () => {
    const f = await fixture();
    const queued = await f.queue();
    const db = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("FROM email_template_versions etv"),
      () =>
        env.DB.prepare("UPDATE registrations SET manage_link_secret=? WHERE id=?")
          .bind(crypto.randomUUID(), f.registrationId)
          .run(),
    );
    await expectCancelled(queued.outboxId, f.provider, db);
    await expect(
      validateEmailDeliveryGuard(env.DB, { __capabilityGeneration: { resourceId: f.registrationId } }),
    ).rejects.toMatchObject({ code: "CAPABILITY_RESOURCE_STALE" });
  });
});
