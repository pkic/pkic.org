import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import app from "./helpers/app";
import type { DatabaseLike, Env } from "../functions/_lib/types";
import { getEventBySlug } from "../functions/_lib/services/events";
import { createScheduledRegistration as createRegistration } from "./helpers/scheduled-registration";
import { eventRegistrationDetailResponseSchema } from "../assets/shared/schemas/event-registration-detail";
import { eventRegistrationsListResponseSchema } from "../assets/shared/schemas/event-registrations";
import { eventRegistrationManagementUpdateSchema } from "../assets/shared/schemas/route-contracts-event-registration-management";
import { createAdminSession } from "./helpers/auth";
import { seedEventAndAdmin, queryAll } from "./helpers/context";
import { mutateBeforeMatchingQuery, mutateBeforeNextBatch } from "./helpers/database-races";
import { insertUser } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";
import { fixtureDate } from "./helpers/fixture-calendar";

async function callApi(path: string, token?: string, init: RequestInit = {}, db: DatabaseLike = env.DB) {
  const headers = new Headers(init.headers);
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return app.fetch(
    new Request(`https://app.test${path}`, { ...init, headers }),
    { ...(env as unknown as Env), DB: db },
    { passThroughOnException() {}, waitUntil() {} } as unknown as ExecutionContext,
  );
}

async function adminToken(): Promise<string> {
  const [admin] = await queryAll<{ id: string }>(env.DB, "SELECT id FROM users WHERE email = 'admin@pkic.org'");
  return createAdminSession(env.DB, admin.id, `registration-admin-${crypto.randomUUID()}`);
}

async function scopedToken(eventId: string, permission: "events:read" | "events:write" | "events:manage") {
  const userId = await insertUser(env.DB, `${permission.replace(":", "-")}-${crypto.randomUUID()}@example.test`);
  const [admin] = await queryAll<{ id: string }>(env.DB, "SELECT id FROM users WHERE email = 'admin@pkic.org'");
  const grantId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO permission_grants
       (id, user_id, permission, context_type, context_id, granted_by_user_id, created_at)
     VALUES (?, ?, ?, 'event', ?, ?, datetime('now'))`,
  )
    .bind(grantId, userId, permission, eventId, admin.id)
    .run();
  return {
    grantId,
    userId,
    token: await createAdminSession(env.DB, userId, `registration-${permission}-${crypto.randomUUID()}`),
  };
}

async function registrationFixture(dayAttendance?: Parameters<typeof createRegistration>[1]["dayAttendance"]) {
  const event = await getEventBySlug(env.DB, "pqc-2026");
  const userId = await insertUser(env.DB, `registration-${crypto.randomUUID()}@example.test`);
  const created = await createRegistration(env.DB, {
    event,
    userId,
    dayAttendance,
    sourceType: "direct",
    confirmationTtlHours: 48,
    signingSecret: "test-signing-secret",
  });
  return { event, userId, registrationId: created.registration.id };
}

describe("canonical event registration management", () => {
  beforeEach(async () => {
    await resetDb();
    await seedEventAndAdmin(env.DB);
  });

  it("serves the bounded full list and detail projection from canonical resource paths", async () => {
    const fixture = await registrationFixture();
    const token = await adminToken();

    const listResponse = await callApi("/api/v1/events/pqc-2026/registrations?limit=10&offset=0", token);
    expect(listResponse.status).toBe(200);
    const list = eventRegistrationsListResponseSchema.parse(await listResponse.json());
    expect(list.registrations.map(({ id }) => id)).toContain(fixture.registrationId);

    const detailResponse = await callApi(`/api/v1/events/pqc-2026/registrations/${fixture.registrationId}`, token);
    expect(detailResponse.status).toBe(200);
    expect(eventRegistrationDetailResponseSchema.parse(await detailResponse.json()).registration.id).toBe(
      fixture.registrationId,
    );
  });

  it("requires event management rather than broad event read or write access", async () => {
    const { event, registrationId } = await registrationFixture();
    for (const permission of ["events:read", "events:write"] as const) {
      const actor = await scopedToken(event.id, permission);
      const response = await callApi(`/api/v1/events/pqc-2026/registrations/${registrationId}`, actor.token);
      expect(response.status, permission).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "PERMISSION_REQUIRED" } });
    }

    const manager = await scopedToken(event.id, "events:manage");
    const allowed = await callApi(`/api/v1/events/pqc-2026/registrations/${registrationId}`, manager.token);
    expect(allowed.status).toBe(200);
  });

  it("lets an event-only manager update attendance but refuses canonical name changes", async () => {
    const { event, registrationId, userId } = await registrationFixture();
    const manager = await scopedToken(event.id, "events:manage");
    const path = `/api/v1/events/pqc-2026/registrations/${registrationId}`;
    const before = await env.DB.prepare("SELECT first_name,last_name FROM users WHERE id=?").bind(userId).first();
    const refused = await callApi(path, manager.token, {
      method: "PATCH",
      body: JSON.stringify({ action: "update", firstName: "Changed" }),
    });
    expect(refused.status, await refused.clone().text()).toBe(403);
    expect(await env.DB.prepare("SELECT first_name,last_name FROM users WHERE id=?").bind(userId).first()).toEqual(
      before,
    );
    const allowed = await callApi(path, manager.token, {
      method: "PATCH",
      body: JSON.stringify({
        action: "update",
        dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "on_demand" }],
        firstName: before!.first_name,
      }),
    });
    expect(allowed.status, await allowed.clone().text()).toBe(200);
  });

  it("retains the same day-transition history in the list and dedicated detail without changing evidence on read", async () => {
    const event = await getEventBySlug(env.DB, "pqc-2026");
    await env.DB.prepare(
      `INSERT INTO event_days (id,event_id,day_date,label,in_person_capacity,sort_order,created_at,updated_at)
       VALUES (?,?,'${fixtureDate("2026-12-01")}','Conference day',NULL,1,datetime('now'),datetime('now'))`,
    )
      .bind(crypto.randomUUID(), event.id)
      .run();
    const fixture = await registrationFixture([{ dayDate: fixtureDate("2026-12-01"), attendanceType: "virtual" }]);
    const token = await adminToken();
    const path = `/api/v1/events/pqc-2026/registrations/${fixture.registrationId}`;
    const update = await callApi(path, token, {
      method: "PATCH",
      body: JSON.stringify(
        eventRegistrationManagementUpdateSchema.parse({
          action: "update",
          dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "on_demand" }],
        }),
      ),
    });
    expect(update.status, await update.clone().text()).toBe(200);
    const snapshot = async () => ({
      history: await queryAll(
        env.DB,
        "SELECT id,registration_id,event_day_id,from_type,to_type,changed_by,changed_at FROM registration_attendance_history WHERE registration_id=? ORDER BY id",
        [fixture.registrationId],
      ),
      registration: await queryAll(env.DB, "SELECT id,transition_revision,updated_at FROM registrations WHERE id=?", [
        fixture.registrationId,
      ]),
      audit: await queryAll(env.DB, "SELECT id FROM audit_log ORDER BY id"),
      outbox: await queryAll(env.DB, "SELECT id FROM email_outbox ORDER BY id"),
    });
    const before = await snapshot();
    const listResponse = await callApi("/api/v1/events/pqc-2026/registrations?limit=10&offset=0", token);
    expect(listResponse.status).toBe(200);
    const list = eventRegistrationsListResponseSchema.parse(await listResponse.json());
    const detailResponse = await callApi(path, token);
    expect(detailResponse.status).toBe(200);
    const detail = eventRegistrationDetailResponseSchema.parse(await detailResponse.json());
    expect(detail.attendanceChangeHistory).toEqual(
      list.registrations.find((row) => row.id === fixture.registrationId)?.attendanceChangeHistory,
    );
    expect(detail.attendanceChangeHistory).toHaveLength(1);
    expect(detail.attendanceChangeHistory[0].transitions).toEqual([
      {
        fromType: "virtual",
        toType: "on_demand",
        days: [{ dayDate: fixtureDate("2026-12-01"), label: "Conference day" }],
      },
    ]);
    expect(await snapshot()).toEqual(before);
  });

  it("rejects a registration that belongs to another event without exposing it", async () => {
    const fixture = await registrationFixture();
    const token = await adminToken();
    const response = await callApi(`/api/v1/events/not-the-event/registrations/${fixture.registrationId}`, token);
    expect(response.status).toBe(404);
  });

  it("rolls back when event-management authority is revoked after preflight", async () => {
    const fixture = await registrationFixture();
    const manager = await scopedToken(fixture.event.id, "events:manage");
    await env.DB.prepare(`INSERT INTO permission_grants(id,user_id,permission,granted_by_user_id,created_at)
      SELECT ?,?,'users:write',id,? FROM users WHERE email='admin@pkic.org'`)
      .bind(crypto.randomUUID(), manager.userId, new Date().toISOString())
      .run();
    const racedDb = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => /^\s*(?:INSERT|UPDATE|DELETE)/u.test(sql),
      () =>
        env.DB.prepare("UPDATE permission_grants SET revoked_at = datetime('now') WHERE id = ?")
          .bind(manager.grantId)
          .run(),
    );

    const response = await callApi(
      `/api/v1/events/pqc-2026/registrations/${fixture.registrationId}`,
      manager.token,
      {
        method: "PATCH",
        body: JSON.stringify({ action: "update", firstName: "Unauthorized" }),
      },
      racedDb,
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "EVENT_REGISTRATION_AUTHORIZATION_CHANGED" },
    });
    const [user] = await queryAll<{ first_name: string | null }>(env.DB, "SELECT first_name FROM users WHERE id = ?", [
      fixture.userId,
    ]);
    expect(user.first_name).toBe("Test");
  });

  it.each(["pending_email_confirmation", "registered"] as const)("resends the email for %s", async (status) => {
    const fixture = await registrationFixture();
    await env.DB.prepare("UPDATE registrations SET status = ? WHERE id = ?").bind(status, fixture.registrationId).run();
    const response = await callApi(
      `/api/v1/events/pqc-2026/registrations/${fixture.registrationId}/notifications`,
      await adminToken(),
      {
        method: "POST",
        body: JSON.stringify({ type: "confirmation" }),
      },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const messages = await queryAll<{ template_key: string }>(
      env.DB,
      "SELECT template_key FROM email_outbox WHERE recipient_user_id = ?",
      [fixture.userId],
    );
    expect(messages.at(-1)?.template_key).toBe(
      status === "registered" ? "registration_confirmed" : "registration_confirm_email",
    );
  });

  it("does not queue confirmation when the registration is canceled during resend", async () => {
    const fixture = await registrationFixture();
    const token = await adminToken();
    const before = await env.DB.prepare("SELECT COUNT(*) AS total FROM email_outbox").first<number>("total");
    const racedDb = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare(
        "UPDATE registrations SET status = 'cancelled', transition_revision = transition_revision + 1 WHERE id = ?",
      )
        .bind(fixture.registrationId)
        .run(),
    );
    const response = await callApi(
      `/api/v1/events/pqc-2026/registrations/${fixture.registrationId}/notifications`,
      token,
      {
        method: "POST",
        body: JSON.stringify({ type: "confirmation" }),
      },
      racedDb,
    );
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await env.DB.prepare("SELECT COUNT(*) AS total FROM email_outbox").first<number>("total")).toBe(before);
    const canceled = await callApi(
      `/api/v1/events/pqc-2026/registrations/${fixture.registrationId}/notifications`,
      token,
      {
        method: "POST",
        body: JSON.stringify({ type: "confirmation" }),
      },
    );
    expect(canceled.status).toBe(409);
  });

  it("uses noun resources and validates notification creation", async () => {
    const fixture = await registrationFixture();
    const token = await adminToken();
    const invalid = await callApi(
      `/api/v1/events/pqc-2026/registrations/${fixture.registrationId}/notifications`,
      token,
      { method: "POST", body: JSON.stringify({ type: "unknown" }) },
    );
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toMatchObject({ error: { code: "VALIDATION_ERROR" } });
  });

  it("does not retain legacy admin registration aliases", async () => {
    const fixture = await registrationFixture();
    const token = await adminToken();
    const retiredPaths = [
      "/api/v1/admin/events/pqc-2026/registrations",
      `/api/v1/admin/events/pqc-2026/registrations/${fixture.registrationId}`,
      "/api/v1/admin/events/pqc-2026/waitlist/promote",
    ];

    for (const path of retiredPaths) {
      expect((await callApi(path, token)).status, path).toBe(404);
    }
  });
});
