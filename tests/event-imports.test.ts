import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import app from "./helpers/app";
import { resetDb } from "./helpers/reset-db";
import { createAdminSession } from "./helpers/auth";
import { queryAll, seedEventAndAdmin } from "./helpers/context";
import { mutateBeforeNextBatch } from "./helpers/database-races";
import { createUserBackedAuthAdmin } from "../functions/_lib/auth/admin-identity";
import { guardPermissionDatabase } from "../functions/_lib/auth/permissions";
import { AppError } from "../functions/_lib/errors";
import { importEvent } from "../functions/_lib/services/events";
import { eventImportSchema } from "../assets/shared/schemas/event-imports";
import { fixtureDate } from "./helpers/fixture-calendar";

const importPayload = {
  source: "hugo",
  event: {
    slug: "synced-event",
    basePath: "/events/synced-event/",
    name: "Synced Event",
    timezone: "Europe/Amsterdam",
    visibility: "public",
    registrationMode: "open",
    city: "Amsterdam",
    country: "NL",
    frontend: { routes: { registration: "/events/synced-event/register/" } },
  },
  terms: {
    attendee: [{ termKey: "privacy-policy", version: "v2", contentRef: "/privacy/" }],
    speaker: [{ termKey: "speaker-terms", version: "v2", contentRef: "/speaker-terms/" }],
  },
};

async function callImport(token: string): Promise<Response> {
  return app.fetch(
    new Request("https://app.test/api/v1/events/imports", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(importPayload),
    }),
    env as any,
    { passThroughOnException: () => {}, waitUntil: () => {} } as any,
  );
}

async function createAdminToken(): Promise<string> {
  await seedEventAndAdmin(env.DB);
  const [admin] = await queryAll<{ id: string }>(env.DB, "SELECT id FROM users WHERE email = 'admin@pkic.org'");
  return createAdminSession(env.DB, admin.id, "event-import-admin-token");
}

async function expectResponseStatus(response: Response, status: number): Promise<void> {
  const body = await response.clone().text();
  expect(response.status, body).toBe(status);
}

describe("event imports", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("accepts the canonical importer payload", () => {
    const parsed = eventImportSchema.safeParse(importPayload);
    expect(parsed.success, parsed.success ? undefined : JSON.stringify(parsed.error.issues)).toBe(true);
  });

  it("reconciles a renamed website event by its stable source path", async () => {
    const token = await createAdminToken();
    const imported = { ...importPayload, event: { ...importPayload.event, basePath: "/events/synced-event/" } };
    const request = () =>
      app.fetch(
        new Request("https://app.test/api/v1/events/imports", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(imported),
        }),
        env,
        { passThroughOnException() {}, waitUntil() {} } as unknown as ExecutionContext,
      );
    await expectResponseStatus(await request(), 200);
    const [original] = await queryAll<{ id: string }>(env.DB, "SELECT id FROM events WHERE slug = 'synced-event'");
    await env.DB.prepare("UPDATE events SET slug = 'renamed-event' WHERE id = ?").bind(original.id).run();
    await expectResponseStatus(await request(), 200);
    const records = await queryAll<{ id: string; slug: string }>(
      env.DB,
      "SELECT id, slug FROM events WHERE base_path = '/events/synced-event/'",
    );
    expect(records).toEqual([{ id: original.id, slug: "renamed-event" }]);
    expect(await queryAll(env.DB, "SELECT id FROM events WHERE slug = 'synced-event'")).toHaveLength(0);
    const stale = { ...imported, event: { ...imported.event, basePath: undefined } };
    const refused = await app.fetch(
      new Request("https://app.test/api/v1/events/imports", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(stale),
      }),
      env,
      { passThroughOnException() {}, waitUntil() {} } as unknown as ExecutionContext,
    );
    await expectResponseStatus(refused, 400);
    expect(
      await queryAll(env.DB, "SELECT id FROM events WHERE slug IN ('synced-event', 'renamed-event')"),
    ).toHaveLength(1);
    const legacy = { ...stale, event: { ...stale.event, slug: "renamed-event" } };
    const updated = await app.fetch(
      new Request("https://app.test/api/v1/events/imports", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(legacy),
      }),
      env,
      { passThroughOnException() {}, waitUntil() {} } as unknown as ExecutionContext,
    );
    await expectResponseStatus(updated, 200);
  });

  it("requires events:write for an authenticated staff user", async () => {
    await seedEventAndAdmin(env.DB);
    const staffId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, email, normalized_email, active, created_at, updated_at)
         VALUES (?, 'event-import-denied@example.test', 'event-import-denied@example.test', 1, datetime('now'), datetime('now'))`,
      ).bind(staffId),
      env.DB.prepare(
        `INSERT INTO user_roles (id, user_id, role_id, granted_by_user_id, created_at)
           VALUES (?, ?, 'role-membership_processor', NULL, datetime('now'))`,
      ).bind(crypto.randomUUID(), staffId),
    ]);
    const token = await createAdminSession(env.DB, staffId, "event-import-denied-token");

    const response = await callImport(token);

    expect(response.status).toBe(403);
    expect(await queryAll(env.DB, "SELECT id FROM events WHERE slug = ?", importPayload.event.slug)).toHaveLength(0);
    expect(await queryAll(env.DB, "SELECT id FROM audit_log WHERE action = 'event_imported'")).toHaveLength(0);
  });

  it("requires an explicit visibility and canonical UTC instants", async () => {
    const token = await createAdminToken();
    const importRequest = (event: Record<string, unknown>) =>
      app.fetch(
        new Request("https://app.test/api/v1/events/imports", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ source: "hugo", event }),
        }),
        env as any,
        { passThroughOnException: () => {}, waitUntil: () => {} } as any,
      );

    const base = {
      slug: "strict-import",
      basePath: "/events/strict-import/",
      name: "Strict import",
      timezone: "Europe/Amsterdam",
      visibility: "invitation_only",
    };
    expect((await importRequest({ ...base, visibility: undefined })).status).toBe(400);
    expect((await importRequest({ ...base, timezone: "CET" })).status).toBe(400);
    expect((await importRequest({ ...base, startsAt: fixtureDate("2027-04-12T08:00:00Z") })).status).toBe(400);
    expect((await importRequest({ ...base, startsAt: `${fixtureDate("2027-04-12T10:00:00.000")}+02:00` })).status).toBe(
      400,
    );
    expect(
      (
        await importRequest({
          ...base,
          startsAt: fixtureDate("2027-04-12T08:00:00.000Z"),
          endsAt: fixtureDate("2027-04-12T07:59:59.000Z"),
        })
      ).status,
    ).toBe(400);

    const valid = await importRequest({
      ...base,
      startsAt: fixtureDate("2027-04-12T08:00:00.000Z"),
      endsAt: fixtureDate("2027-04-12T09:00:00.000Z"),
    });
    expect(valid.status).toBe(200);
    const [stored] = await queryAll<{ starts_at: string; ends_at: string; visibility: string }>(
      env.DB,
      "SELECT starts_at, ends_at, visibility FROM events WHERE slug = 'strict-import'",
    );
    expect(stored).toEqual({
      starts_at: fixtureDate("2027-04-12T08:00:00.000Z"),
      ends_at: fixtureDate("2027-04-12T09:00:00.000Z"),
      visibility: "invitation_only",
    });
  });

  it("rejects custom settings that shadow dedicated event fields", async () => {
    const token = await createAdminToken();
    const response = await app.fetch(
      new Request("https://app.test/api/v1/events/imports", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          source: "hugo",
          event: {
            slug: "shadowed-import",
            name: "Shadowed import",
            timezone: "UTC",
            visibility: "invitation_only",
            settings: { frontend: { routes: { registration: "/wrong/" } } },
          },
        }),
      }),
      env as any,
      { passThroughOnException: () => {}, waitUntil: () => {} } as any,
    );

    expect(response.status).toBe(400);
    expect(await queryAll(env.DB, "SELECT id FROM events WHERE slug = 'shadowed-import'")).toHaveLength(0);
  });

  it("atomically persists the event, both term audiences, and audit record", async () => {
    const token = await createAdminToken();

    const response = await callImport(token);

    await expectResponseStatus(response, 200);
    const [event] = await queryAll<{ id: string; city: string | null; country: string | null }>(
      env.DB,
      "SELECT id, city, country FROM events WHERE slug = ?",
      importPayload.event.slug,
    );
    // An importer maps its authored place to the city and ISO country columns.
    expect(event).toMatchObject({ city: "Amsterdam", country: "NL" });
    expect(((await response.json()) as { event: { city: string; country: string } }).event).toMatchObject({
      city: "Amsterdam",
      country: "NL",
    });
    const terms = await queryAll<{ audience_type: string; term_key: string }>(
      env.DB,
      "SELECT audience_type, term_key FROM event_terms WHERE event_id = ? AND active = 1 ORDER BY audience_type",
      event.id,
    );
    expect(terms).toEqual([
      { audience_type: "attendee", term_key: "privacy-policy" },
      { audience_type: "speaker", term_key: "speaker-terms" },
    ]);
    expect(
      await queryAll(env.DB, "SELECT id FROM audit_log WHERE action = 'event_imported' AND entity_id = ?", event.id),
    ).toHaveLength(1);
  });

  it("rolls back the event and terms when the audit insert fails", async () => {
    const token = await createAdminToken();
    await env.DB.prepare(
      `CREATE TRIGGER fail_event_import_audit
       BEFORE INSERT ON audit_log
       WHEN NEW.action = 'event_imported'
       BEGIN
         SELECT RAISE(ABORT, 'forced event import audit failure');
       END`,
    ).run();

    const response = await callImport(token);

    expect(response.status).toBe(500);
    expect(await queryAll(env.DB, "SELECT id FROM events WHERE slug = ?", importPayload.event.slug)).toHaveLength(0);
    expect(
      await queryAll(
        env.DB,
        "SELECT id FROM event_terms WHERE term_key IN ('privacy-policy', 'speaker-terms') AND version = 'v2'",
      ),
    ).toHaveLength(0);
    expect(await queryAll(env.DB, "SELECT id FROM audit_log WHERE action = 'event_imported'")).toHaveLength(0);
  });

  it("rejects the shared API key because imports require an attributable user", async () => {
    await seedEventAndAdmin(env.DB);
    const response = await app.fetch(
      new Request("https://app.test/api/v1/events/imports", {
        method: "POST",
        headers: { authorization: `Bearer ${env.ADMIN_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify(importPayload),
      }),
      env as any,
      { passThroughOnException: () => {}, waitUntil: () => {} } as any,
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "USER_BACKED_ADMIN_REQUIRED" } });
    expect(await queryAll(env.DB, "SELECT id FROM events WHERE slug = ?", importPayload.event.slug)).toHaveLength(0);
  });

  it("fails closed when events:write is revoked between authorization and the write batch", async () => {
    await seedEventAndAdmin(env.DB);
    const staffId = crypto.randomUUID();
    const roleAssignmentId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, email, normalized_email, active, created_at, updated_at)
         VALUES (?, 'event-import-raced@example.test', 'event-import-raced@example.test', 1,
                 strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      ).bind(staffId),
      env.DB.prepare(
        `INSERT INTO user_roles (id, user_id, role_id, granted_by_user_id, created_at)
           VALUES (?, ?, 'role-event_organizer', NULL, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      ).bind(roleAssignmentId, staffId),
    ]);
    const actor = createUserBackedAuthAdmin({
      id: staffId,
      email: "event-import-raced@example.test",
      scopes: [],
      grants: [{ permission: "events:write", contextType: null, contextId: null }],
    });

    // Revoke the grant after the service has decided what to write but before
    // its batch commits. The in-batch guard must abort the whole import.
    const racedDb = mutateBeforeNextBatch(env.DB, async () => {
      await env.DB.prepare("UPDATE user_roles SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?")
        .bind(roleAssignmentId)
        .run();
    });
    const guardedDb = guardPermissionDatabase(
      racedDb,
      actor,
      [{ permission: "events:write" }],
      () =>
        new AppError(409, "EVENT_IMPORT_AUTHORIZATION_CHANGED", "Event write permission changed during this import"),
    );

    await expect(
      importEvent(
        guardedDb,
        "hugo",
        {
          slug: "raced-import",
          basePath: "/events/raced-import/",
          name: "Raced Import",
          timezone: "UTC",
          visibility: "invitation_only",
        },
        undefined,
        staffId,
      ),
    ).rejects.toMatchObject({ code: "EVENT_IMPORT_AUTHORIZATION_CHANGED" });

    expect(await queryAll(env.DB, "SELECT id FROM events WHERE slug = 'raced-import'")).toHaveLength(0);
    expect(await queryAll(env.DB, "SELECT id FROM audit_log WHERE action = 'event_imported'")).toHaveLength(0);
  });
});
