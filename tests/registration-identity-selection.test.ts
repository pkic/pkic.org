import {
  eventAttendanceRegistrationsQuerySchema,
  eventRegistrationsListResponseSchema,
} from "../assets/shared/schemas/event-registrations";
import { badgeAttendeesResponseSchema } from "../assets/shared/schemas/route-contracts-event-badges";
import { listEventAttendanceRegistrations } from "../functions/_lib/services/registrations/event-attendance-registrations";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  registrationCreateSchema,
  registrationManageReadResponseSchema,
  registrationSubmissionResponseSchema,
} from "../assets/shared/schemas/registration";
import { callApi } from "./helpers/app";
import { createAdminSession, createMemberSession } from "./helpers/auth";
import { queryAll, seedEventAndAdmin, createTestRateLimiter } from "./helpers/context";
import { addRepresentative, insertOrganization, insertUser, seedOrganizationAggregate } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";
import { issueDatabaseCapability } from "../functions/_lib/services/capability-links";
import { getRegistrationById, createRegistration } from "../functions/_lib/services/registrations";
import { getEventBySlug } from "../functions/_lib/services/events";
import { buildRegistrationCsv } from "../functions/_lib/services/registrations/export";
import { prepareValidatedAttendeeRegistration } from "../functions/_lib/services/attendee-registration";
import { commitRegistrationSubmission } from "../functions/_lib/services/registration-submission";
import {
  selectRegistrationIdentity,
  prepareSelectedRegistrationIdentityGuard,
} from "../functions/_lib/services/registrations/selected-identity";
import { listSponsorAttendeesForExport } from "../functions/_lib/services/sponsorship/sponsor-access";
import { ADMINISTRATOR_FIXTURE_USER_SQL } from "./helpers/administrator";
import { seedWorkflowEmailTemplates } from "./helpers/event-workflow";
import { nowIso, addHours } from "../functions/_lib/utils/time";
import { preparePromotionSourceRead } from "../functions/_lib/services/event-agenda/promotion-source-read";
import { buildCreateIdentityStatement } from "../functions/_lib/services/membership/identities";
import { buildCreateIndividualMemberStatements } from "../functions/_lib/services/membership/memberships";
import { findEligibleMemberById } from "../functions/_lib/auth/identity-capacities";
import { mutateBeforeMatchingQuery } from "./helpers/database-races";
import type { DatabaseLike, Env } from "../functions/_lib/types";
import { signAdminManageJwt } from "../functions/_lib/utils/jwt";
import { sha256Hex } from "../functions/_lib/utils/crypto";
import { outboxIdForOperation, prepareQueueEmailStatement } from "../functions/_lib/email/outbox-queue";
import { emailPlainText, resolveEmailTemplateData } from "../functions/_lib/email/plain-text";
import { registrationIdentityChangeSchema } from "../assets/shared/schemas/registration-identity";
import { recordPersonalAddressAnswer } from "./helpers/account-organization";
import { fixtureDate } from "./helpers/fixture-calendar";

let registrationEnvironment: Env;

describe("registration representation changes", () => {
  async function setupChange() {
    const f = await fixture(false);
    const created = await register(f.body, f.token);
    expect(created.status, await created.clone().text()).toBe(200);
    const result = registrationSubmissionResponseSchema.parse(await created.json());
    const personal = await buildCreateIdentityStatement(env.DB, {
      userId: f.userId,
      organizationId: null,
      source: "account",
      startImmediately: true,
    });
    await env.DB.batch([personal.statement]);
    const path = `/api/v1/registrations/${result.registrationId}`;
    return { ...f, registrationId: result.registrationId, personalId: personal.identityId, path };
  }
  function change(
    f: Awaited<ReturnType<typeof setupChange>>,
    identityId = f.personalId,
    token: string | null = f.token,
    expectedIdentityId = f.identityId,
    path = f.path,
    details: Record<string, unknown> = {},
  ) {
    return callApi(registrationEnvironment, path, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({
        action: "update",
        ...details,
        identityChange: registrationIdentityChangeSchema.parse({ identityId, expectedIdentityId }),
      }),
    });
  }
  it("changes only the owned registration representation and queues artwork in one complete batch", async () => {
    const f = await setupChange();
    const response = await change(f);
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await getRegistrationById(env.DB, f.registrationId)).registration_identity_id).toBe(f.personalId);
    const read = await readAttribution(f.registrationId);
    expect(read.user.organization_name).toBeNull();
    const source = preparePromotionSourceRead(env.DB, { slug: read.event.slug }, f.userId, null, undefined, false);
    const promotion = await source.decode(await env.DB.batch(source.statements));
    expect(promotion.person?.organization_name).toBeNull();
    expect(
      await queryAll(
        env.DB,
        "SELECT action FROM audit_log WHERE entity_id=? AND action='registration_identity_changed'",
        [f.registrationId],
      ),
    ).toHaveLength(1);
    expect(
      await queryAll(
        env.DB,
        "SELECT job.id FROM event_promotion_renders job JOIN referral_codes rc ON job.id='badge:'||rc.code WHERE rc.owner_id=?",
        [f.registrationId],
      ),
    ).toHaveLength(1);
  });
  it("keeps a registration on a work address with an organization, refusing a change to a personal identity", async () => {
    const f = await setupChange();
    const email = `identity-${crypto.randomUUID()}@organization.example`;
    await env.DB.prepare(
      "UPDATE users SET email=?, normalized_email=?, email_verified_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",
    )
      .bind(email, email, f.userId)
      .run();
    const response = await change(f);
    expect(response.status, await response.clone().text()).toBe(422);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "REGISTRATION_REPRESENTATION_REQUIRED",
    );
    expect((await getRegistrationById(env.DB, f.registrationId)).registration_identity_id).toBe(f.identityId);
  });
  it("moves a registration to the personal identity on a work address the person said is personal", async () => {
    const f = await setupChange();
    const email = `identity-${crypto.randomUUID()}@unclaimed-personal.example`;
    await env.DB.prepare(
      "UPDATE users SET email=?, normalized_email=?, email_verified_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?",
    )
      .bind(email, email, f.userId)
      .run();
    await recordPersonalAddressAnswer(env.DB, f.userId);
    const response = await change(f);
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await getRegistrationById(env.DB, f.registrationId)).registration_identity_id).toBe(f.personalId);
  });
  it.each(["participant", "manage link"])(
    "does not record identity effects for an unchanged selection through %s",
    async (access) => {
      const f = await setupChange();
      const path = access === "participant" ? f.path : await managePath(f.registrationId);
      const [{ id: adminId }] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
      await seedWorkflowEmailTemplates(env.DB, adminId);
      const badgeJobs = () => queryAll(env.DB, "SELECT id, revision FROM event_promotion_renders ORDER BY id");
      const before = await badgeJobs();
      const response = await change(f, f.identityId, f.token, f.identityId, path);
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await getRegistrationById(env.DB, f.registrationId)).registration_identity_id).toBe(f.identityId);
      expect(
        await queryAll(
          env.DB,
          "SELECT id FROM audit_log WHERE entity_id=? AND action='registration_identity_changed'",
          [f.registrationId],
        ),
      ).toEqual([]);
      expect(await badgeJobs()).toEqual(before);
      expect(await queryAll(env.DB, "SELECT id FROM email_outbox WHERE template_key='registration_updated'")).toEqual(
        [],
      );
    },
  );
  it("rejects another user's identity and a stale selection without recording effects", async () => {
    const f = await setupChange();
    const otherId = await insertUser(env.DB, "other-representation@example.test");
    const other = await buildCreateIdentityStatement(env.DB, {
      userId: otherId,
      organizationId: null,
      source: "account",
      startImmediately: true,
    });
    await env.DB.batch([other.statement]);
    expect((await change(f, other.identityId)).status).toBe(403);
    expect((await change(f, f.personalId, f.token, f.personalId)).status).toBe(409);
    expect((await getRegistrationById(env.DB, f.registrationId)).registration_identity_id).toBe(f.identityId);
    expect(
      await queryAll(
        env.DB,
        "SELECT action FROM audit_log WHERE entity_id=? AND action='registration_identity_changed'",
        [f.registrationId],
      ),
    ).toHaveLength(0);
  });
  afterEach(async () => {
    await env.DB.prepare("DROP TRIGGER IF EXISTS refuse_registration_update_email").run();
  });

  it("commits details, representation, artwork, audit, and the selected recipient through a manage link", async () => {
    const f = await setupChange();
    const [{ id: adminId }] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    await seedWorkflowEmailTemplates(env.DB, adminId);
    const emailId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO user_emails (id,user_id,email,normalized_email,verified_at,verification_method,created_at)
        VALUES (?,?,'selected@example.test','selected@example.test',?,'staff',?)`).bind(
        emailId,
        f.userId,
        nowIso(),
        nowIso(),
      ),
      env.DB.prepare("UPDATE identities SET email_id=? WHERE id=?").bind(emailId, f.personalId),
    ]);
    const capability = await issueDatabaseCapability({
      db: env.DB,
      signingSecret: registrationEnvironment.INTERNAL_SIGNING_SECRET!,
      purpose: "registration_manage",
      resourceId: f.registrationId,
    });
    const response = await change(
      f,
      f.personalId,
      f.token,
      f.identityId,
      `/api/v1/registrations/access/${encodeURIComponent(capability)}`,
      { firstName: "Updated" },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const read = await readAttribution(f.registrationId);
    expect(read.user).toMatchObject({ first_name: "Updated", email: "selected@example.test" });
    expect(read.identityId).toBe(f.personalId);
    expect(
      await queryAll(env.DB, "SELECT recipient_email FROM email_outbox WHERE template_key='registration_updated'"),
    ).toEqual([{ recipient_email: "selected@example.test" }]);
  });

  it("queues a distinct notification after name-only edits and repeated representation switches", async () => {
    const f = await setupChange();
    const [{ id: adminId }] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    await seedWorkflowEmailTemplates(env.DB, adminId);
    // Earlier profile edits could queue this revision without advancing the registration.
    const before = await getRegistrationById(env.DB, f.registrationId);
    const legacyKey = `registration-status:${f.registrationId}:${before.transition_revision + 1}:registration_updated:status_update`;
    await prepareQueueEmailStatement(env.DB, {
      outboxId: await outboxIdForOperation(legacyKey),
      idempotencyKey: legacyKey,
      templateKey: "registration_updated",
      recipientEmail: f.email,
      recipientUserId: f.userId,
      messageType: "transactional",
      data: {},
    }).statement.run();
    const nameUpdate = await callApi(registrationEnvironment, f.path, {
      method: "PATCH",
      headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "update", firstName: "New name" }),
    });
    expect(nameUpdate.status).toBe(200);
    for (const [identityId, expectedIdentityId] of [
      [f.personalId, f.identityId],
      [f.identityId, f.personalId],
      [f.personalId, f.identityId],
    ]) {
      const response = await change(f, identityId, f.token, expectedIdentityId);
      expect(response.status, await response.clone().text()).toBe(200);
    }
    const notifications = await queryAll<{ idempotency_key: string }>(
      env.DB,
      "SELECT idempotency_key FROM email_outbox WHERE template_key='registration_updated'",
    );
    expect(notifications).toHaveLength(5);
    expect(new Set(notifications.map((row) => row.idempotency_key)).size).toBe(5);
    // The existing transition guard owns one revision per accepted edit.
    const afterEdits = (await getRegistrationById(env.DB, f.registrationId)).transition_revision;
    expect(afterEdits).toBe(before.transition_revision + 4);
    const cancelled = await callApi(registrationEnvironment, f.path, {
      method: "PATCH",
      headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "cancel" }),
    });
    expect(cancelled.status, await cancelled.clone().text()).toBe(200);
    // Cancellation also advances the existing status-transition trigger.
    expect((await getRegistrationById(env.DB, f.registrationId)).transition_revision).toBe(afterEdits + 2);
  });

  it("queues one notification for a double submit and a retry after a lost response", async () => {
    const f = await setupChange();
    const [{ id: adminId }] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    await seedWorkflowEmailTemplates(env.DB, adminId);
    const before = await getRegistrationById(env.DB, f.registrationId);
    const submit = (environment = registrationEnvironment) =>
      callApi(environment, f.path, {
        method: "PATCH",
        headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
        body: JSON.stringify({ action: "update", firstName: "New name" }),
      });
    let competing: Response | undefined;
    const db = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("INSERT INTO registration_transition_guards"),
      async () => {
        competing = await submit();
      },
    );
    const pending = await submit({ ...registrationEnvironment, DB: db });
    expect(competing?.status).toBe(200);
    expect(pending.status).toBe(409);
    expect((await submit()).status).toBe(200);
    expect((await change(f, f.identityId, f.token, f.identityId)).status).toBe(200);
    expect(
      await queryAll(env.DB, "SELECT idempotency_key FROM email_outbox WHERE template_key='registration_updated'"),
    ).toEqual([
      {
        idempotency_key: `registration-update:${f.registrationId}:from-revision:${before.transition_revision}:registration_updated:status_update`,
      },
    ]);
  });

  it("hides representation changes for delegated manage JWTs and refuses them before session verification", async () => {
    const f = await setupChange();
    const fingerprint = await sha256Hex("");
    const token = await signAdminManageJwt(env.INTERNAL_SIGNING_SECRET!, {
      sub: f.registrationId,
      actor: "api-key",
      event: "pqc-2026",
      iphash: fingerprint,
      uahash: fingerprint,
      ttlSeconds: 3600,
    });
    const path = `/api/v1/registrations/access/${encodeURIComponent(token)}`;
    const read = await callApi(registrationEnvironment, path, { headers: { authorization: `Bearer ${f.token}` } });
    expect(registrationManageReadResponseSchema.parse(await read.json()).canChangeIdentity).toBe(false);
    const response = await change(f, f.personalId, null, f.identityId, path);
    expect(response.status, await response.clone().text()).toBe(403);
    expect((await getRegistrationById(env.DB, f.registrationId)).registration_identity_id).toBe(f.identityId);
  });

  it("requests sign-in when the session is revoked at the write boundary and rolls back details", async () => {
    const f = await setupChange();
    const before = await getRegistrationById(env.DB, f.registrationId);
    const path = await managePath(f.registrationId);
    registrationEnvironment = {
      ...registrationEnvironment,
      DB: mutateBeforeMatchingQuery(
        env.DB,
        (sql) => sql.includes("UPDATE registrations SET registration_identity_id"),
        () => env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE user_id=?").bind(nowIso(), f.userId).run(),
      ),
    };
    const response = await change(f, f.personalId, f.token, f.identityId, path, { firstName: "Must roll back" });
    expect(response.status, await response.clone().text()).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "AUTH_REQUIRED" } });
    expect(await getRegistrationById(env.DB, f.registrationId)).toEqual(before);
    expect((await readAttribution(f.registrationId)).user.first_name).not.toBe("Must roll back");
    expect(
      await queryAll(env.DB, "SELECT id FROM email_outbox WHERE template_key='registration_updated'"),
    ).toHaveLength(0);
  });

  it("leaves the representation unchanged when registration details are invalid", async () => {
    const f = await setupChange();
    const response = await change(f, f.personalId, f.token, f.identityId, f.path, {
      dayAttendance: [{ dayDate: fixtureDate("2026-11-30"), attendanceType: "unavailable" }],
    });
    expect(response.status).toBe(400);
    expect((await getRegistrationById(env.DB, f.registrationId)).registration_identity_id).toBe(f.identityId);
    expect(
      await queryAll(env.DB, "SELECT id FROM audit_log WHERE entity_id=? AND action='registration_identity_changed'", [
        f.registrationId,
      ]),
    ).toHaveLength(0);
  });

  it("rolls back representation, profile, audit, and artwork when notification insertion fails", async () => {
    const f = await setupChange();
    const before = await getRegistrationById(env.DB, f.registrationId);
    const audits = await queryAll(env.DB, "SELECT id FROM audit_log WHERE entity_id=?", [f.registrationId]);
    const jobs = await queryAll(env.DB, "SELECT id,updated_at FROM event_promotion_renders ORDER BY id");
    await env.DB.prepare(`CREATE TRIGGER refuse_registration_update_email BEFORE INSERT ON email_outbox
      WHEN NEW.template_key='registration_updated' BEGIN SELECT RAISE(ABORT,'refused update notification'); END`).run();
    const response = await change(f, f.personalId, f.token, f.identityId, f.path, { firstName: "Must roll back" });
    expect(response.status).toBe(500);
    expect(await getRegistrationById(env.DB, f.registrationId)).toEqual(before);
    expect((await readAttribution(f.registrationId)).user.first_name).not.toBe("Must roll back");
    expect(await queryAll(env.DB, "SELECT id FROM audit_log WHERE entity_id=?", [f.registrationId])).toEqual(audits);
    expect(await queryAll(env.DB, "SELECT id,updated_at FROM event_promotion_renders ORDER BY id")).toEqual(jobs);
  });

  it("refuses a representation change without an owner session even through a manage capability", async () => {
    const f = await setupChange();
    const capability = await issueDatabaseCapability({
      db: env.DB,
      signingSecret: registrationEnvironment.INTERNAL_SIGNING_SECRET!,
      purpose: "registration_manage",
      resourceId: f.registrationId,
    });
    expect(
      (
        await change(
          f,
          f.personalId,
          null,
          f.identityId,
          `/api/v1/registrations/access/${encodeURIComponent(capability)}`,
        )
      ).status,
    ).toBe(401);
    expect((await getRegistrationById(env.DB, f.registrationId)).registration_identity_id).toBe(f.identityId);
  });

  it("derives representation permission from the owner session even after the selected identity ends", async () => {
    const f = await setupChange();
    await env.DB.prepare("UPDATE identities SET ended_at=? WHERE id=?").bind(nowIso(), f.identityId).run();
    const path = await managePath(f.registrationId);
    const ownerRead = await callApi(registrationEnvironment, path, { headers: { authorization: `Bearer ${f.token}` } });
    expect(ownerRead.status).toBe(200);
    expect(registrationManageReadResponseSchema.parse(await ownerRead.json()).canChangeIdentity).toBe(true);
    const anonymousRead = await callApi(registrationEnvironment, path);
    const anonymous = registrationManageReadResponseSchema.parse(await anonymousRead.json());
    expect(anonymous.canChangeIdentity).toBe(false);
    expect(anonymous.user).not.toHaveProperty("id");
    const otherId = await insertUser(env.DB, "nonowner-viewer@example.test");
    const otherSession = await createMemberSession(env.DB, otherId, crypto.randomUUID());
    const otherRead = await callApi(registrationEnvironment, path, {
      headers: { authorization: `Bearer ${otherSession}` },
    });
    expect(registrationManageReadResponseSchema.parse(await otherRead.json()).canChangeIdentity).toBe(false);
    const ownedRead = await callApi(registrationEnvironment, f.path, {
      headers: { authorization: `Bearer ${f.token}` },
    });
    expect(registrationManageReadResponseSchema.parse(await ownedRead.json()).canChangeIdentity).toBe(true);
    expect((await change(f)).status).toBe(200);
  });

  it("rolls back when the chosen identity ends after preflight but before the write batch", async () => {
    const f = await setupChange();
    const before = await getRegistrationById(env.DB, f.registrationId);
    const raced = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("UPDATE registrations SET registration_identity_id"),
      () =>
        env.DB.prepare("UPDATE identities SET ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?")
          .bind(f.personalId)
          .run(),
    );
    registrationEnvironment = { ...registrationEnvironment, DB: raced };
    const response = await change(f, f.personalId, f.token, f.identityId, f.path, { firstName: "Must roll back" });
    expect(response.status, await response.clone().text()).toBe(403);
    expect(await getRegistrationById(env.DB, f.registrationId)).toEqual(before);
    expect((await readAttribution(f.registrationId)).user.first_name).not.toBe("Must roll back");
    expect(
      await queryAll(env.DB, "SELECT id FROM audit_log WHERE entity_id=? AND action='registration_identity_changed'", [
        f.registrationId,
      ]),
    ).toHaveLength(0);
    expect(
      await queryAll(env.DB, "SELECT id FROM email_outbox WHERE template_key='registration_updated'"),
    ).toHaveLength(0);
  });

  it("returns a recoverable conflict when the identity is available again during refusal diagnosis", async () => {
    const f = await setupChange();
    const before = await getRegistrationById(env.DB, f.registrationId);
    const ended = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("UPDATE registrations SET registration_identity_id"),
      () => env.DB.prepare("UPDATE identities SET ended_at=? WHERE id=?").bind(nowIso(), f.personalId).run(),
    );
    const restored = mutateBeforeMatchingQuery(
      ended,
      (sql) => sql.includes("AS session_active"),
      () => env.DB.prepare("UPDATE identities SET ended_at=NULL WHERE id=?").bind(f.personalId).run(),
    );
    registrationEnvironment = { ...registrationEnvironment, DB: restored };
    const response = await change(f);
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "REGISTRATION_CHANGED" } });
    expect(await getRegistrationById(env.DB, f.registrationId)).toEqual(before);
    expect(
      await queryAll(env.DB, "SELECT id FROM email_outbox WHERE template_key='registration_updated'"),
    ).toHaveLength(0);
  });

  it("requires the owner's live session, including when the caller holds a public manage link", async () => {
    const f = await setupChange();
    expect((await change(f, f.personalId, null)).status).toBe(401);
    const otherId = await insertUser(env.DB, "other-session@example.test");
    const otherSession = await createMemberSession(env.DB, otherId, crypto.randomUUID());
    expect((await change(f, f.personalId, otherSession)).status).toBe(404);
    await env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE user_id=?").bind(nowIso(), f.userId).run();
    expect((await change(f)).status).toBe(401);
  });
});

beforeEach(async () => {
  await resetDb();
  registrationEnvironment = {
    ...env,
    EMAIL_RATE_LIMITER: createTestRateLimiter(3),
    IP_RATE_LIMITER: createTestRateLimiter(20),
  };
});

async function fixture(withMembership = true) {
  const { eventId } = await seedEventAndAdmin(env.DB);
  await env.DB.prepare(
    `INSERT INTO event_days(id,event_id,day_date,created_at,updated_at) VALUES(?,?,'${fixtureDate("2026-11-30")}',?,?)`,
  )
    .bind(crypto.randomUUID(), eventId, new Date().toISOString(), new Date().toISOString())
    .run();
  const email = `identity-${crypto.randomUUID()}@example.test`;
  const userId = await insertUser(env.DB, email);
  await env.DB.prepare("UPDATE users SET first_name = 'Event', last_name = 'Attendee' WHERE id = ?").bind(userId).run();
  const organizationId = await insertOrganization(env.DB, "Selected organization");
  const memberId = withMembership ? await seedOrganizationAggregate(env.DB, organizationId, "A") : null;
  const identity = await buildCreateIdentityStatement(env.DB, {
    userId,
    organizationId,
    source: "staff",
    jobTitle: "Selected role",
    startImmediately: true,
  });
  await env.DB.batch([identity.statement]);
  const identityId = identity.identityId;
  const token = await createMemberSession(env.DB, userId, `registration-${crypto.randomUUID()}`);
  const body = registrationCreateSchema.parse({
    email,
    identityId,
    dayAttendance: [{ dayDate: fixtureDate("2026-11-30"), attendanceType: "virtual" }],
    sourceType: "direct",
    consents: [
      { termKey: "privacy-policy", version: "v1" },
      { termKey: "code-of-conduct", version: "v1" },
    ],
  });
  return { userId, identityId, organizationId, memberId, email, token, body };
}

function register(body: unknown, token?: string, db: DatabaseLike = env.DB) {
  return callApi({ ...registrationEnvironment, DB: db }, "/api/v1/events/pqc-2026/registrations", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

async function participationCounts(userId: string) {
  return queryAll<{ identities: number; memberships: number; subscriptions: number }>(
    env.DB,
    `SELECT (SELECT COUNT(*) FROM identities WHERE user_id = ?) AS identities,
      (SELECT COUNT(*) FROM group_memberships WHERE user_id = ?) AS memberships,
      (SELECT COUNT(*) FROM mailing_list_subscription_preferences WHERE user_id = ?) AS subscriptions`,
    [userId, userId, userId],
  );
}

async function managePath(registrationId: string) {
  const token = await issueDatabaseCapability({
    db: env.DB,
    signingSecret: env.INTERNAL_SIGNING_SECRET!,
    purpose: "registration_manage",
    resourceId: registrationId,
  });
  return `/api/v1/registrations/access/${encodeURIComponent(token)}`;
}

async function readAttribution(registrationId: string) {
  const response = await callApi(env, await managePath(registrationId));
  expect(response.status, await response.clone().text()).toBe(200);
  return registrationManageReadResponseSchema.parse(await response.json());
}

async function emailAttribution(userId: string, templateKey: string) {
  const rows = await queryAll<{ payload_json: string }>(
    env.DB,
    "SELECT payload_json FROM email_outbox WHERE recipient_user_id = ? AND template_key = ?",
    [userId, templateKey],
  );
  return rows.map((row) => {
    const payload = JSON.parse(row.payload_json);
    const { organizationName } = resolveEmailTemplateData(payload, "text");
    // The organization name is the person's own text: the email renders it as plain text.
    expect(payload.organizationName).toEqual(emailPlainText(String(organizationName)));
    return { organizationName, jobTitle: payload.jobTitle };
  });
}

/** Makes another active organization identity the person's primary affiliation. */
async function addPrimaryAffiliation(userId: string) {
  const organizationId = await insertOrganization(env.DB, "Primary organization");
  const identity = await buildCreateIdentityStatement(env.DB, {
    userId,
    organizationId,
    source: "staff",
    jobTitle: "Primary role",
    startImmediately: true,
  });
  await env.DB.batch([
    identity.statement,
    env.DB.prepare("UPDATE identities SET is_default = 1 WHERE id = ?").bind(identity.identityId),
  ]);
  return identity.identityId;
}

async function affiliationAuthorityCounts(userId: string, organizationId: string) {
  return queryAll(
    env.DB,
    `SELECT
    (SELECT COUNT(*) FROM members WHERE organization_id = ? OR identity_id IN (
      SELECT id FROM identities WHERE user_id = ? AND organization_id IS NULL)) AS members,
    (SELECT COUNT(*) FROM identity_member_capacities capacity JOIN identities identity
      ON identity.id = capacity.identity_id WHERE identity.user_id = ?) AS capacities,
    (SELECT COUNT(*) FROM user_roles WHERE user_id = ?) AS roles`,
    [organizationId, userId, userId, userId],
  );
}

async function expectNoRegistrationEffects(userId: string) {
  for (const table of [
    "registrations",
    "consent_acceptances",
    "referral_codes",
    "email_outbox",
    "event_day_waitlist_entries",
  ]) {
    const rows = await queryAll<{ count: number }>(env.DB, `SELECT COUNT(*) AS count FROM ${table}`);
    expect(rows[0].count, table).toBe(0);
  }
  expect(await queryAll(env.DB, "SELECT id FROM audit_log WHERE actor_id = ?", [userId])).toEqual([]);
}

describe("explicit event identity selection", () => {
  it("refuses an unsupported stored event start before committing registration effects", async () => {
    const f = await fixture();
    await env.DB.prepare("UPDATE events SET starts_at=? WHERE slug='pqc-2026'")
      .bind(`${fixtureDate("2026-12-01T09:00:00")}+01:00`)
      .run();
    const response = await register(f.body, f.token);
    expect(response.status).toBe(500);
    await expectNoRegistrationEffects(f.userId);
  });

  it("shows the selected identity's organization and title through management, email and export without changing participation", async () => {
    const f = await fixture();
    const before = await participationCounts(f.userId);
    const event = await getEventBySlug(env.DB, "pqc-2026");
    await env.DB.prepare(
      `INSERT INTO event_terms
       (id, event_id, audience_type, term_key, version, required, active, created_at)
       VALUES (?, ?, 'attendee', 'sponsor-data-sharing', 'v1', 0, 1, ?)`,
    )
      .bind(crypto.randomUUID(), event.id, nowIso())
      .run();
    const response = await register(
      registrationCreateSchema.parse({
        ...f.body,
        consents: [...f.body.consents, { termKey: "sponsor-data-sharing", version: "v1" }],
      }),
      f.token,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const result = registrationSubmissionResponseSchema.parse(await response.json());
    expect(result.status).toBe("registered");
    expect((await getRegistrationById(env.DB, result.registrationId)).registration_identity_id).toBe(f.identityId);
    await addPrimaryAffiliation(f.userId);
    const emails = await queryAll<{ payload_json: string }>(
      env.DB,
      "SELECT payload_json FROM email_outbox WHERE recipient_user_id = ?",
      [f.userId],
    );
    expect(
      emails.some(
        (row) => row.payload_json.includes("Selected organization") && row.payload_json.includes("Selected role"),
      ),
    ).toBe(true);
    // The identity is the record: editing it changes every registration made as it.
    await env.DB.prepare("UPDATE identities SET job_title = ? WHERE id = ?").bind("Later role", f.identityId).run();
    const path = await managePath(result.registrationId);
    const managed = registrationManageReadResponseSchema.parse(await (await callApi(env, path)).json());
    expect(managed.identityId).toBe(f.identityId);
    expect(managed.user).toMatchObject({ organization_name: "Selected organization", job_title: "Later role" });
    const exported = await buildRegistrationCsv(
      env.DB,
      { id: event.id, source_mode: event.source_mode! },
      { maxRows: 100, maxBytes: 100000 },
    );
    expect(exported.csv).toContain("Selected organization");
    expect(exported.csv).toContain("Later role");
    expect(await listSponsorAttendeesForExport(env.DB, event.id, 100)).toEqual([
      expect.objectContaining({ organizationName: "Selected organization", jobTitle: "Later role" }),
    ]);
    expect((await register(f.body, f.token)).status).toBe(409);
    expect(await participationCounts(f.userId)).toEqual([{ ...before[0], identities: before[0].identities + 1 }]);
  });

  it("shows the person's current affiliation when the registration names no identity", async () => {
    const f = await fixture();
    const primaryIdentityId = await addPrimaryAffiliation(f.userId);
    const before = await participationCounts(f.userId);
    const event = await getEventBySlug(env.DB, "pqc-2026");
    await env.DB.prepare(
      `INSERT INTO event_terms
       (id, event_id, audience_type, term_key, version, required, active, created_at)
       VALUES (?, ?, 'attendee', 'sponsor-data-sharing', 'v1', 0, 1, ?)`,
    )
      .bind(crypto.randomUUID(), event.id, nowIso())
      .run();
    const response = await register(
      registrationCreateSchema.parse({
        ...f.body,
        consents: [...f.body.consents, { termKey: "sponsor-data-sharing", version: "v1" }],
      }),
      f.token,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const result = registrationSubmissionResponseSchema.parse(await response.json());
    expect(result.status).toBe("registered");
    // Every new registration names its identity; a legacy record can lack one, and its read model shows the
    // person's current affiliation.
    await env.DB.prepare("UPDATE registrations SET registration_identity_id = NULL WHERE id = ?")
      .bind(result.registrationId)
      .run();
    await env.DB.prepare("UPDATE identities SET job_title = 'Later primary role' WHERE id = ?")
      .bind(primaryIdentityId)
      .run();
    expect((await readAttribution(result.registrationId)).user).toMatchObject({
      organization_name: "Primary organization",
      job_title: "Later primary role",
    });
    const exported = await buildRegistrationCsv(
      env.DB,
      { id: event.id, source_mode: event.source_mode! },
      { maxRows: 100, maxBytes: 100000 },
    );
    expect(exported.csv).toContain(",Primary organization,Later primary role,registered,");
    expect(await listSponsorAttendeesForExport(env.DB, event.id, 100)).toEqual([
      expect.objectContaining({ organizationName: "Primary organization", jobTitle: "Later primary role" }),
    ]);
    const [admin] = await queryAll<{ id: string }>(env.DB, "SELECT id FROM users WHERE email = 'admin@pkic.org'");
    const adminToken = await createAdminSession(env.DB, admin.id, crypto.randomUUID());
    const headers = { authorization: `Bearer ${adminToken}` };
    const listResponse = await callApi(env, "/api/v1/events/pqc-2026/registrations", { headers });
    expect(listResponse.status, await listResponse.clone().text()).toBe(200);
    expect(eventRegistrationsListResponseSchema.parse(await listResponse.json()).registrations).toEqual([
      expect.objectContaining({
        id: result.registrationId,
        organization_name: "Primary organization",
        job_title: "Later primary role",
      }),
    ]);
    const attendance = await listEventAttendanceRegistrations(
      env.DB,
      event.id,
      eventAttendanceRegistrationsQuerySchema.parse({}),
    );
    expect(attendance.registrations).toEqual([
      expect.objectContaining({
        id: result.registrationId,
        organization_name: "Primary organization",
        job_title: "Later primary role",
      }),
    ]);
    const badgeResponse = await callApi(env, "/api/v1/events/pqc-2026/badges/attendees", { headers });
    expect(badgeResponse.status, await badgeResponse.clone().text()).toBe(200);
    expect(badgeAttendeesResponseSchema.parse(await badgeResponse.json()).users).toEqual([
      expect.objectContaining({ id: f.userId, organization_name: "Primary organization" }),
    ]);
    expect(await participationCounts(f.userId)).toEqual(before);
  });

  it("shows an individual identity without an organization and with the person's individual title", async () => {
    const f = await fixture();
    const identity = await buildCreateIdentityStatement(env.DB, {
      userId: f.userId,
      organizationId: null,
      source: "staff",
      startImmediately: true,
    });
    const membership = buildCreateIndividualMemberStatements(env.DB, identity.identityId, "H6", nowIso());
    const at = nowIso();
    await env.DB.batch([
      identity.statement,
      ...membership.statements,
      env.DB.prepare(
        "INSERT INTO individual_job_titles (user_id, job_title, created_at, updated_at) VALUES (?, 'Independent advisor', ?, ?)",
      ).bind(f.userId, at, at),
    ]);
    await addPrimaryAffiliation(f.userId);
    await env.DB.prepare(
      "UPDATE users SET email='independent@gmail.com', normalized_email='independent@gmail.com' WHERE id=?",
    )
      .bind(f.userId)
      .run();
    const response = await register(
      { ...f.body, email: "independent@gmail.com", unaffiliatedAttestation: true, identityId: identity.identityId },
      f.token,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const result = registrationSubmissionResponseSchema.parse(await response.json());
    expect((await getRegistrationById(env.DB, result.registrationId)).registration_identity_id).toBe(
      identity.identityId,
    );
    expect((await readAttribution(result.registrationId)).user).toMatchObject({
      organization_name: null,
      job_title: "Independent advisor",
    });
    expect(await emailAttribution(f.userId, "registration_confirmed")).toEqual([
      { organizationName: "", jobTitle: "Independent advisor" },
    ]);
  });

  it("refuses organization and job title as event answers on registration and management", async () => {
    const f = await fixture();
    for (const key of ["organization_name", "job_title"]) {
      const refused = await register({ ...f.body, customAnswers: { [key]: "Typed value" } }, f.token);
      expect(refused.status, await refused.clone().text()).toBe(400);
      expect(await refused.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    }
    expect(await queryAll(env.DB, "SELECT id FROM registrations WHERE user_id = ?", [f.userId])).toEqual([]);
    const result = registrationSubmissionResponseSchema.parse(await (await register(f.body, f.token)).json());
    const changed = await callApi(env, await managePath(result.registrationId), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "update", customAnswers: { job_title: "Changed later" } }),
    });
    expect(changed.status, await changed.clone().text()).toBe(400);
    expect((await readAttribution(result.registrationId)).user).toMatchObject({ job_title: "Selected role" });
  });

  it("requires the signed-in owner's email and an active identity owned by that person", async () => {
    const f = await fixture();
    expect((await register(f.body)).status).toBe(401);
    expect((await register({ ...f.body, email: "another@example.test" }, f.token)).status).toBe(422);
    const otherUser = await insertUser(env.DB);
    if (!f.memberId) throw new Error("Member fixture required");
    const otherIdentity = await addRepresentative(env.DB, f.memberId, otherUser);
    expect((await register({ ...f.body, identityId: otherIdentity }, f.token)).status).toBe(403);
    // Keep another live identity so the session still resolves after this one ends.
    const otherOrganization = await insertOrganization(env.DB, "Other capacity");
    const otherMember = await seedOrganizationAggregate(env.DB, otherOrganization, "A");
    await addRepresentative(env.DB, otherMember, f.userId);
    await env.DB.prepare("UPDATE identities SET ended_at = ? WHERE id = ?").bind(nowIso(), f.identityId).run();
    const liveToken = await createMemberSession(env.DB, f.userId, "remaining-capacity");
    expect((await register(f.body, liveToken)).status).toBe(403);
    expect(await queryAll(env.DB, "SELECT id FROM registrations WHERE user_id = ?", [f.userId])).toEqual([]);
  });

  it("rolls back registration, consent, referral and email work when the chosen capacity ends before commit", async () => {
    const f = await fixture();
    const event = await getEventBySlug(env.DB, "pqc-2026");
    const selectedIdentity = await selectRegistrationIdentity(env.DB, f.userId, f.identityId);
    const { prepared } = await prepareValidatedAttendeeRegistration(env.DB, f.body, {
      event: { id: event.id, source_mode: event.source_mode },
      invite: null,
      sourceType: "direct",
      ip: null,
      userAgent: null,
      signingSecret: env.INTERNAL_SIGNING_SECRET!,
      referralCodeLength: 8,
      verifiedIdentity: { userId: f.userId, selectedIdentity },
      authorizationGuards: [prepareSelectedRegistrationIdentityGuard(env.DB, selectedIdentity)],
    });
    await env.DB.prepare("UPDATE identities SET ended_at = ? WHERE id = ?").bind(nowIso(), f.identityId).run();
    await expect(commitRegistrationSubmission(env.DB, prepared)).rejects.toMatchObject({ status: 409 });
    for (const table of ["registrations", "consent_acceptances", "referral_codes", "email_outbox"]) {
      const rows = await queryAll<{ count: number }>(env.DB, `SELECT COUNT(*) AS count FROM ${table}`);
      expect(rows[0].count, table).toBe(0);
    }
  });

  it("enforces identity ownership in D1 even outside the HTTP adapter", async () => {
    const f = await fixture();
    const created = registrationSubmissionResponseSchema.parse(await (await register(f.body, f.token)).json());
    const otherUser = await insertUser(env.DB);
    if (!f.memberId) throw new Error("Member fixture required");
    const otherIdentity = await addRepresentative(env.DB, f.memberId, otherUser);
    await expect(
      env.DB.prepare("UPDATE registrations SET registration_identity_id = ? WHERE id = ?")
        .bind(otherIdentity, created.registrationId)
        .run(),
    ).rejects.toThrow("REGISTRATION_IDENTITY_OWNER_MISMATCH");
    expect((await getRegistrationById(env.DB, created.registrationId)).registration_identity_id).toBe(f.identityId);
  });
  it("registers an owned nonmember affiliation without granting membership, roles or capacity exemption", async () => {
    const f = await fixture(false);
    const event = await getEventBySlug(env.DB, "pqc-2026");
    const before = await participationCounts(f.userId);
    const authorityBefore = await affiliationAuthorityCounts(f.userId, f.organizationId);
    expect(authorityBefore).toEqual([{ members: 0, capacities: 0, roles: 0 }]);
    expect(await findEligibleMemberById(env.DB, f.userId)).toBeNull();
    await env.DB.prepare(
      `INSERT INTO event_days
      (id, event_id, day_date, in_person_capacity, sort_order, created_at, updated_at)
      VALUES (?, ?, '${fixtureDate("2026-12-01")}', 1, 0, ?, ?)`,
    )
      .bind(crypto.randomUUID(), event.id, nowIso(), nowIso())
      .run();
    const holderId = await insertUser(env.DB);
    const holder = await createRegistration(env.DB, {
      event,
      userId: holderId,
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      signingSecret: env.INTERNAL_SIGNING_SECRET!,
      verifiedIdentity: { userId: holderId },
    });
    expect(holder.registration.status).toBe("registered");
    const response = await register(
      registrationCreateSchema.parse({
        ...f.body,
        dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      }),
      f.token,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const result = registrationSubmissionResponseSchema.parse(await response.json());
    expect(result.status).toBe("registered");
    expect(result.dayWaitlist).toEqual([expect.objectContaining({ status: "waiting", priorityLane: "general" })]);
    expect(await getRegistrationById(env.DB, result.registrationId)).toMatchObject({
      registration_identity_id: f.identityId,
      registration_group_id: null,
    });
    const managed = registrationManageReadResponseSchema.parse(
      await (await callApi(env, await managePath(result.registrationId))).json(),
    );
    expect(managed.user).toMatchObject({ organization_name: "Selected organization", job_title: "Selected role" });
    expect(await affiliationAuthorityCounts(f.userId, f.organizationId)).toEqual(authorityBefore);
    expect(await participationCounts(f.userId)).toEqual(before);
    expect(await findEligibleMemberById(env.DB, f.userId)).toBeNull();
  });

  it.each(["optional", "required", "invitation_only", "invite_only", "automatic", "no_registration"])(
    "does not turn a nonmember representation into access to a %s event",
    async (policy) => {
      const f = await fixture(false);
      await env.DB.prepare("UPDATE events SET registration_mode = ? WHERE slug = 'pqc-2026'").bind(policy).run();
      const response = await register(f.body, f.token);
      expect(response.status, await response.clone().text()).toBe(403);
      expect(await response.json()).toMatchObject({
        error: {
          code: ["automatic", "no_registration"].includes(policy)
            ? "EVENT_REGISTRATION_DISABLED"
            : "EVENT_REGISTRATION_ACCESS_REQUIRED",
        },
      });
      await expectNoRegistrationEffects(f.userId);
      expect(await affiliationAuthorityCounts(f.userId, f.organizationId)).toEqual([
        { members: 0, capacities: 0, roles: 0 },
      ]);
    },
  );

  it.each(["pending", "blocked", "ended", "future"] as const)(
    "rejects a %s nonmember affiliation before registration",
    async (state) => {
      const f = await fixture(false);
      const fallback = await buildCreateIdentityStatement(env.DB, {
        userId: f.userId,
        organizationId: await insertOrganization(env.DB, "Other affiliation"),
        source: "staff",
        startImmediately: true,
      });
      await env.DB.batch([fallback.statement]);
      if (state === "blocked") {
        const at = nowIso();
        await env.DB.prepare("UPDATE identities SET ended_at = ?, blocked_at = ? WHERE id = ?")
          .bind(at, at, f.identityId)
          .run();
      } else {
        const update = {
          pending: ["started_at", null],
          ended: ["ended_at", nowIso()],
          future: ["started_at", addHours(nowIso(), 24)],
        }[state];
        await env.DB.prepare(`UPDATE identities SET ${update[0]} = ? WHERE id = ?`).bind(update[1], f.identityId).run();
      }
      const response = await register(f.body, f.token);
      expect(response.status, await response.clone().text()).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "REGISTRATION_IDENTITY_UNAVAILABLE" } });
      await expectNoRegistrationEffects(f.userId);
    },
  );

  it("rejects another person's nonmember affiliation", async () => {
    const f = await fixture(false);
    const other = await buildCreateIdentityStatement(env.DB, {
      userId: await insertUser(env.DB),
      organizationId: f.organizationId,
      source: "staff",
      startImmediately: true,
    });
    await env.DB.batch([other.statement]);
    const response = await register({ ...f.body, identityId: other.identityId }, f.token);
    expect(response.status, await response.clone().text()).toBe(403);
    await expectNoRegistrationEffects(f.userId);
  });

  it.each(["ended", "blocked", "title", "organization", "email", "session", "inactive"])(
    "rolls back a nonmember registration when %s authority changes after preflight",
    async (change) => {
      const f = await fixture(false);
      let changed = false;
      const raced = mutateBeforeMatchingQuery(
        env.DB,
        (sql) => sql.includes("INSERT INTO authorization_guards") && sql.includes("organization.name IS ?"),
        async () => {
          changed = true;
          if (change === "blocked") {
            const at = nowIso();
            await env.DB.prepare("UPDATE identities SET ended_at = ?, blocked_at = ? WHERE id = ?")
              .bind(at, at, f.identityId)
              .run();
          } else if (change === "ended")
            await env.DB.prepare("UPDATE identities SET ended_at = ? WHERE id = ?").bind(nowIso(), f.identityId).run();
          else if (change === "title")
            await env.DB.prepare("UPDATE identities SET job_title = 'Changed role' WHERE id = ?")
              .bind(f.identityId)
              .run();
          else if (change === "organization")
            await env.DB.prepare("UPDATE organizations SET name = 'Changed organization' WHERE id = ?")
              .bind(f.organizationId)
              .run();
          else if (change === "email")
            await env.DB.prepare("UPDATE users SET normalized_email = 'changed@example.test' WHERE id = ?")
              .bind(f.userId)
              .run();
          else if (change === "session")
            await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ?").bind(nowIso(), f.userId).run();
          else await env.DB.prepare("UPDATE users SET active = 0 WHERE id = ?").bind(f.userId).run();
        },
      );
      const response = await register(f.body, f.token, raced);
      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "EVENT_REGISTRATION_CONTEXT_CHANGED" } });
      expect(changed).toBe(true);
      await expectNoRegistrationEffects(f.userId);
      expect(await affiliationAuthorityCounts(f.userId, f.organizationId)).toEqual([
        { members: 0, capacities: 0, roles: 0 },
      ]);
    },
  );
});
