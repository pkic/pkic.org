import { administratorGrants, grantAdministrator } from "./helpers/administrator";
/**
 * roles.test.ts
 *
 * built-in and custom roles (`roles`/`role_permissions`/
 * `user_roles`) — (tests/roles.test.ts).
 * tables/endpoints exclusively. .
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import { callApi } from "./helpers/app";
import { resetDb } from "./helpers/reset-db";
import { createAdminSession } from "./helpers/auth";
import { queryAll, seedEventAndAdmin } from "./helpers/context";
import { insertOrgRepresentative, REPRESENTATIVE_ROLE_IDS } from "./helpers/membership";
import { createRole, deleteRole, updateRole } from "../functions/_lib/services/access-control/roles";
import {
  assignUserRole,
  revokeUserRoleAssignment,
  updateUserRoleAssignmentExpiry,
} from "../functions/_lib/services/access-control/user-role-assignments";
import type { AuthAdmin } from "../functions/_lib/types";
import { mutateBeforeNextBatch } from "./helpers/database-races";
import { fixtureDate } from "./helpers/fixture-calendar";

function request(token: string, path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Request(`https://app.test${path}`, { ...init, headers });
}

async function call(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return callApi(env, request(token, path, init));
}

function cookieRequest(token: string, path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("cookie", `pkic_session=${token}`);
  return new Request(`https://app.test${path}`, { ...init, headers });
}

const crossOriginBrowserCases: Array<[string, Headers]> = [
  [
    "a same-site preview Origin",
    new Headers({ origin: "https://malicious.preview.pkic.org", "sec-fetch-site": "same-site" }),
  ],
  ["same-site Fetch Metadata without Origin", new Headers({ "sec-fetch-site": "same-site" })],
];

async function insertUser(email: string): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO users (id, email, normalized_email, active, created_at, updated_at)
     VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))`,
  )
    .bind(id, email, email)
    .run();
  return id;
}

async function insertEvent(slug: string): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO events (id, slug, name, timezone, source_path, capacity_in_person, registration_mode, invite_limit_attendee, settings_json, created_at, updated_at)
     VALUES (?, ?, ?, 'UTC', NULL, 1, 'invite_or_open', 5, '{}', datetime('now'), datetime('now'))`,
  )
    .bind(id, slug, slug)
    .run();
  return id;
}

async function assignRole(
  userId: string,
  roleId: string,
  grantedBy: string,
  context?: { type: string; id: string },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO user_roles (id, user_id, role_id, context_type, context_id, granted_by_user_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
  )
    .bind(crypto.randomUUID(), userId, roleId, context?.type ?? null, context?.id ?? null, grantedBy)
    .run();
}

describe("roles (Built-in and custom roles)", () => {
  let adminToken: string;
  let adminId: string;
  let eventAId: string;
  let eventASlug: string;
  let eventBId: string;
  let eventBSlug: string;
  let staffUserId: string;
  let adminPermissionRows: { id: string; permission: string; created_at: string }[] = [];

  beforeEach(async () => {
    await resetDb();
    adminPermissionRows = await queryAll(
      env.DB,
      "SELECT id, permission, created_at FROM role_permissions WHERE role_id = 'role-admin'",
    );
    const { eventId } = await seedEventAndAdmin(env.DB);
    eventAId = eventId;
    eventASlug = "pqc-2026";
    eventBSlug = "cbom-2027";
    eventBId = await insertEvent(eventBSlug);
    const adminRow = (
      await queryAll<{ id: string }>(env.DB, "SELECT id FROM users WHERE email = 'admin@pkic.org' LIMIT 1")
    )[0];
    adminId = adminRow.id;
    adminToken = await createAdminSession(env.DB, adminId, "admin-roles-token");
    staffUserId = await insertUser("staff-roles@example.test");
  });

  afterEach(async () => {
    // System bundles are editable reference data; restore this suite's mutations.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM role_permissions WHERE role_id = 'role-admin'"),
      ...adminPermissionRows.map((row) =>
        env.DB.prepare(
          "INSERT INTO role_permissions (id,role_id,permission,created_at) VALUES (?,'role-admin',?,?)",
        ).bind(row.id, row.permission, row.created_at),
      ),
    ]);
  });

  it("a user can be assigned multiple roles simultaneously; each role's permissions are unioned", async () => {
    // membership_processor (membership:*) has no donations access;
    // donations:read only comes from an ad-hoc access grant here to prove
    // multiple sources of access compose — see next test for the
    // user_roles + permission_grants union specifically.
    await assignRole(staffUserId, "role-membership_processor", adminId);
    const staffToken = await createAdminSession(env.DB, staffUserId, "staff-multi-role-token");

    const membershipCheck = await call(staffToken, "/api/v1/roles");
    // membership_processor alone doesn't grant access:grant either — expect 403.
    expect(membershipCheck.status).toBe(403);

    // Add a second, unrelated role that DOES grant access:grant (admin bundle
    // used here only as a vehicle — the point is holding two roles unions
    // their permissions).
    await env.DB.prepare(
      "INSERT INTO roles (id, name, description, is_system_role, created_at, updated_at) VALUES (?, 'test_second_role', NULL, 0, datetime('now'), datetime('now'))",
    )
      .bind("role-test-second")
      .run();
    await env.DB.prepare(
      "INSERT INTO role_permissions (id, role_id, permission, created_at) VALUES (?, 'role-test-second', 'access:grant', datetime('now'))",
    )
      .bind(crypto.randomUUID())
      .run();
    await assignRole(staffUserId, "role-test-second", adminId);

    const bothRolesCheck = await call(staffToken, "/api/v1/roles");
    expect(bothRolesCheck.status).toBe(200);
  });

  it("user_roles is respected by permission checks; permission_grants act as an additional, independent source", async () => {
    const staffToken = await createAdminSession(env.DB, staffUserId, "staff-union-token");

    // No role, no grant yet -> denied.
    const denied = await call(staffToken, "/api/v1/permissions/grants");
    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toMatchObject({ error: { code: "PERMISSION_REQUIRED" } });

    // An individual permission_grants override is enough on its own, with no role assigned.
    await env.DB.prepare(
      `INSERT INTO permission_grants (id, user_id, permission, granted_by_user_id, created_at)
       VALUES (?, ?, 'access:grant', ?, datetime('now'))`,
    )
      .bind(crypto.randomUUID(), staffUserId, adminId)
      .run();

    expect((await call(staffToken, "/api/v1/permissions/grants")).status).toBe(200);
  });

  it("a user_roles record with a context_id only grants access to that specific resource", async () => {
    const organizerRole = await queryAll<{ id: string }>(env.DB, "SELECT id FROM roles WHERE name = 'event_organizer'");
    await assignRole(staffUserId, organizerRole[0].id, adminId, {
      type: "event",
      id: eventAId,
    });
    const staffToken = await createAdminSession(env.DB, staffUserId, "staff-context-role-token");

    expect((await call(staffToken, `/api/v1/events/${eventASlug}`)).status).toBe(200);
    expect((await call(staffToken, `/api/v1/events/${eventBSlug}`)).status).toBe(404);
  });

  it("keeps authorization with the same user when an email changes and does not transfer it on address reuse", async () => {
    const organizerRole = await queryAll<{ id: string }>(env.DB, "SELECT id FROM roles WHERE name = 'event_organizer'");
    await assignRole(staffUserId, organizerRole[0].id, adminId, {
      type: "event",
      id: eventAId,
    });
    const originalToken = await createAdminSession(env.DB, staffUserId, "staff-email-change-token");

    await env.DB.prepare(
      `UPDATE users
          SET email = 'staff-renamed@example.test', normalized_email = 'staff-renamed@example.test', updated_at = datetime('now')
        WHERE id = ?`,
    )
      .bind(staffUserId)
      .run();
    const replacementUserId = await insertUser("staff-roles@example.test");
    const replacementToken = await createAdminSession(env.DB, replacementUserId, "replacement-address-token");

    expect((await call(originalToken, `/api/v1/events/${eventASlug}`)).status).toBe(200);
    const denied = await call(replacementToken, `/api/v1/events/${eventASlug}`);
    expect(denied.status).toBe(404);
    await expect(denied.json()).resolves.toMatchObject({ error: { code: "EVENT_NOT_FOUND" } });
    expect(await queryAll(env.DB, "SELECT id FROM user_roles WHERE user_id=?", [replacementUserId])).toEqual([]);
    expect(await queryAll(env.DB, "SELECT id FROM permission_grants WHERE user_id=?", [replacementUserId])).toEqual([]);
  });

  it("expired user_roles records are not honored", async () => {
    const organizerRole = await queryAll<{ id: string }>(env.DB, "SELECT id FROM roles WHERE name = 'event_organizer'");
    // Baseline unrelated role keeps the user eligible for a session even
    // once the role under test has expired — see STAFF_ACCESS_CONDITION.
    await assignRole(staffUserId, "role-membership_processor", adminId);
    await env.DB.prepare(
      `INSERT INTO user_roles (id, user_id, role_id, context_type, context_id, granted_by_user_id, expires_at, created_at)
       VALUES (?, ?, ?, 'event', ?, ?, ?, datetime('now'))`,
    )
      .bind(
        crypto.randomUUID(),
        staffUserId,
        organizerRole[0].id,
        eventAId,
        adminId,
        new Date(Date.now() - 60_000).toISOString(),
      )
      .run();
    const staffToken = await createAdminSession(env.DB, staffUserId, "staff-expired-role-token");

    expect((await call(staffToken, `/api/v1/events/${eventASlug}`)).status).toBe(404);
  });

  it("revoked user_roles records are not honored", async () => {
    const organizerRole = await queryAll<{ id: string }>(env.DB, "SELECT id FROM roles WHERE name = 'event_organizer'");
    await assignRole(staffUserId, "role-membership_processor", adminId);
    await env.DB.prepare(
      `INSERT INTO user_roles (id, user_id, role_id, context_type, context_id, granted_by_user_id, revoked_at, created_at)
       VALUES (?, ?, ?, 'event', ?, ?, datetime('now'), datetime('now'))`,
    )
      .bind(crypto.randomUUID(), staffUserId, organizerRole[0].id, eventAId, adminId)
      .run();
    const staffToken = await createAdminSession(env.DB, staffUserId, "staff-revoked-role-token");

    expect((await call(staffToken, `/api/v1/events/${eventASlug}`)).status).toBe(404);
  });

  it("admin role user can access all endpoints; membership_processor role user cannot access event management endpoints", async () => {
    await assignRole(staffUserId, "role-membership_processor", adminId);
    const staffToken = await createAdminSession(env.DB, staffUserId, "staff-processor-token");

    expect((await call(adminToken, `/api/v1/events/${eventASlug}`)).status).toBe(200);
    expect((await call(staffToken, `/api/v1/events/${eventASlug}`)).status).toBe(404);
  });

  it("event_organizer scoped to event A cannot access event B management endpoints", async () => {
    const organizerRole = await queryAll<{ id: string }>(env.DB, "SELECT id FROM roles WHERE name = 'event_organizer'");
    await assignRole(staffUserId, organizerRole[0].id, adminId, {
      type: "event",
      id: eventAId,
    });
    const staffToken = await createAdminSession(env.DB, staffUserId, "staff-organizer-token");

    expect((await call(staffToken, `/api/v1/events/${eventASlug}`)).status).toBe(200);
    expect((await call(staffToken, `/api/v1/events/${eventBSlug}`)).status).toBe(404);
    void eventBId;
  });

  it("program_committee scoped to event A can access proposal review and agenda endpoints for event A; denied for event B", async () => {
    const pcRole = await queryAll<{ id: string }>(env.DB, "SELECT id FROM roles WHERE name = 'program_committee'");
    await assignRole(staffUserId, pcRole[0].id, adminId, {
      type: "event",
      id: eventAId,
    });
    const staffToken = await createAdminSession(env.DB, staffUserId, "staff-pc-token");

    expect((await call(staffToken, `/api/v1/events/${eventASlug}/proposals`)).status).toBe(200);
    expect((await call(staffToken, `/api/v1/events/${eventBSlug}/proposals`)).status).toBe(403);

    // A program_committee grant does not extend to general event management
    // (registrations) outside proposals/agenda — see P8's persona description.
    expect((await call(staffToken, `/api/v1/events/${eventASlug}/registrations`)).status).toBe(403);
  });

  it("creating a role with a duplicate name returns 409", async () => {
    const response = await call(adminToken, "/api/v1/roles", {
      method: "POST",
      body: JSON.stringify({ name: "admin", permissions: [] }),
    });
    expect(response.status).toBe(409);
  });

  describe("PATCH /api/v1/roles/:id (role update)", () => {
    it("updates a custom role's name, description, and permission bundle", async () => {
      const createResponse = await call(adminToken, "/api/v1/roles", {
        method: "POST",
        body: JSON.stringify({
          name: "custom_editable",
          description: "Before edit",
          permissions: ["donations:read"],
        }),
      });
      expect(createResponse.status).toBe(201);
      const created = (await createResponse.json()) as { role: { id: string; updatedAt: string } };

      const updateResponse = await call(adminToken, `/api/v1/roles/${created.role.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: "custom_edited",
          description: "After edit",
          permissions: ["donations:read", "events:read"],
          revision: created.role.updatedAt,
        }),
      });
      expect(updateResponse.status, await updateResponse.clone().text()).toBe(200);
      const updated = (await updateResponse.json()) as {
        role: { name: string; description: string | null; permissions: string[]; updatedAt: string };
      };
      expect(updated.role).toMatchObject({ name: "custom_edited", description: "After edit" });
      expect([...updated.role.permissions].sort()).toEqual(["donations:read", "events:read"]);
      expect(updated.role.updatedAt).not.toBe(created.role.updatedAt);

      expect(
        await queryAll(env.DB, "SELECT id FROM audit_log WHERE action = 'role_updated' AND entity_id = ?", [
          created.role.id,
        ]),
      ).toHaveLength(1);
    });

    it("rejects renaming a system role", async () => {
      const systemRole = await queryAll<{ id: string }>(env.DB, "SELECT id FROM roles WHERE name = 'admin'");
      const response = await call(adminToken, `/api/v1/roles/${systemRole[0].id}`, {
        method: "PATCH",
        body: JSON.stringify({ name: "renamed_admin", revision: "irrelevant" }),
      });
      expect(response.status).toBe(409);
      expect((await response.json()) as { error: { code: string } }).toMatchObject({
        error: { code: "SYSTEM_ROLE" },
      });
    });

    async function systemRole() {
      const id = `role-system-${crypto.randomUUID()}`;
      const now = new Date().toISOString();
      await env.DB.prepare(
        "INSERT INTO roles (id, name, is_system_role, created_at, updated_at) VALUES (?, ?, 1, ?, ?)",
      )
        .bind(id, `system_${crypto.randomUUID().replaceAll("-", "")}`, now, now)
        .run();
      await env.DB.prepare(
        "INSERT INTO role_permissions (id, role_id, permission, created_at) VALUES (?, ?, 'events:read', ?)",
      )
        .bind(crypto.randomUUID(), id, now)
        .run();
      return { id, revision: now };
    }

    it("edits a system bundle, preserves its identity, and changes live holder permissions", async () => {
      const role = await systemRole();
      await assignRole(staffUserId, role.id, adminId);
      const holderToken = await createAdminSession(env.DB, staffUserId, "system-role-holder");
      const before = await call(holderToken, `/api/v1/events/${eventASlug}`);
      expect(before.status).toBe(200);
      const response = await call(adminToken, `/api/v1/roles/${role.id}`, {
        method: "PATCH",
        body: JSON.stringify({ permissions: ["donations:read"], revision: role.revision }),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const updated = (await response.json()) as { role: { id: string; isSystemRole: boolean; permissions: string[] } };
      expect(updated.role).toMatchObject({ id: role.id, isSystemRole: true, permissions: ["donations:read"] });
      expect((await call(holderToken, `/api/v1/events/${eventASlug}`)).status).toBe(404);
      expect(
        await queryAll(env.DB, "SELECT id FROM audit_log WHERE action = 'role_updated' AND entity_id = ?", [role.id]),
      ).toHaveLength(1);
    });

    it("requires revoke authority for removed permissions but does not require possession of retained permissions", async () => {
      const role = await systemRole();
      await env.DB.prepare(
        "INSERT INTO permission_grants (id,user_id,permission,created_at) VALUES (?,?,'access:grant',?)",
      )
        .bind(crypto.randomUUID(), staffUserId, role.revision)
        .run();
      const token = await createAdminSession(env.DB, staffUserId, "system-role-editor");
      const removal = await call(token, `/api/v1/roles/${role.id}`, {
        method: "PATCH",
        body: JSON.stringify({ permissions: [], revision: role.revision }),
      });
      expect(removal.status).toBe(403);
      const retained = await call(token, `/api/v1/roles/${role.id}`, {
        method: "PATCH",
        body: JSON.stringify({ permissions: ["events:read"], description: "Updated", revision: role.revision }),
      });
      expect(retained.status, await retained.clone().text()).toBe(200);
      const updated = (await retained.json()) as { role: { updatedAt: string } };
      const addition = await call(token, `/api/v1/roles/${role.id}`, {
        method: "PATCH",
        body: JSON.stringify({ permissions: ["events:read", "donations:read"], revision: updated.role.updatedAt }),
      });
      expect(addition.status).toBe(403);
    });

    it("protects the last global access administrator and accepts equivalent direct grants", async () => {
      const role = await queryAll<{ updated_at: string }>(env.DB, "SELECT updated_at FROM roles WHERE id='role-admin'");
      const input = { permissions: [], revision: role[0].updated_at };
      const refused = await call(adminToken, "/api/v1/roles/role-admin", {
        method: "PATCH",
        body: JSON.stringify(input),
      });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: "LAST_ACCESS_ADMINISTRATOR" } });
      expect(
        await queryAll(env.DB, "SELECT id FROM audit_log WHERE action='role_updated' AND entity_id='role-admin'"),
      ).toHaveLength(0);
      for (const permission of ["access:grant", "access:revoke"]) {
        await env.DB.prepare("INSERT INTO permission_grants (id,user_id,permission,created_at) VALUES (?,?,?,?)")
          .bind(crypto.randomUUID(), staffUserId, permission, new Date().toISOString())
          .run();
      }
      const accepted = await call(adminToken, "/api/v1/roles/role-admin", {
        method: "PATCH",
        body: JSON.stringify(input),
      });
      expect(accepted.status, await accepted.clone().text()).toBe(200);
    });

    it.each(["scoped", "expired", "revoked", "inactive"])(
      "does not count %s grants as a remaining global administrator",
      async (condition) => {
        for (const permission of ["access:grant", "access:revoke"]) {
          await env.DB.prepare(
            "INSERT INTO permission_grants (id,user_id,permission,context_type,context_id,expires_at,revoked_at,created_at) VALUES (?,?,?,?,?,?,?,?)",
          )
            .bind(
              crypto.randomUUID(),
              staffUserId,
              permission,
              condition === "scoped" ? "event" : null,
              condition === "scoped" ? eventAId : null,
              condition === "expired" ? "2000-01-01T00:00:00.000Z" : null,
              condition === "revoked" ? new Date().toISOString() : null,
              new Date().toISOString(),
            )
            .run();
        }
        if (condition === "inactive")
          await env.DB.prepare("UPDATE users SET active=0 WHERE id=?").bind(staffUserId).run();
        const [{ updated_at: revision }] = await queryAll<{ updated_at: string }>(
          env.DB,
          "SELECT updated_at FROM roles WHERE id='role-admin'",
        );
        const response = await call(adminToken, "/api/v1/roles/role-admin", {
          method: "PATCH",
          body: JSON.stringify({ permissions: [], revision }),
        });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: { code: "LAST_ACCESS_ADMINISTRATOR" } });
      },
    );

    it("rolls back bundle and audit if revoke authority disappears before commit", async () => {
      const role = await systemRole();
      const actor: AuthAdmin = {
        identityType: "user",
        id: adminId,
        email: "admin@pkic.org",
        grants: administratorGrants,
      };
      const racingDb = mutateBeforeNextBatch(env.DB, () =>
        env.DB.prepare("DELETE FROM role_permissions WHERE role_id='role-admin' AND permission='access:revoke'").run(),
      );
      await expect(
        updateRole(racingDb, actor, role.id, { permissions: [], revision: role.revision }),
      ).rejects.toMatchObject({ code: "ACCESS_CONTROL_AUTHORIZATION_CHANGED" });
      expect(await queryAll(env.DB, "SELECT permission FROM role_permissions WHERE role_id=?", [role.id])).toEqual([
        { permission: "events:read" },
      ]);
      expect(
        await queryAll(env.DB, "SELECT id FROM audit_log WHERE action='role_updated' AND entity_id=?", [role.id]),
      ).toHaveLength(0);
    });

    it("advances revisions even when the prior timestamp is ahead of the clock", async () => {
      const role = await systemRole();
      const revision = new Date(Date.now() + 1000).toISOString();
      await env.DB.prepare("UPDATE roles SET updated_at=? WHERE id=?").bind(revision, role.id).run();
      const actor: AuthAdmin = {
        identityType: "user",
        id: adminId,
        email: "admin@pkic.org",
        grants: administratorGrants,
      };
      const updated = await updateRole(env.DB, actor, role.id, { description: "First", revision });
      expect(updated.updatedAt > revision).toBe(true);
      await expect(
        updateRole(env.DB, actor, role.id, { description: "Stale", permissions: [], revision }),
      ).rejects.toMatchObject({ code: "ACCESS_CONTROL_TARGET_CHANGED" });
      expect(await queryAll(env.DB, "SELECT permission FROM role_permissions WHERE role_id=?", [role.id])).toEqual([
        { permission: "events:read" },
      ]);
    });

    it("rechecks the last administrator inside the permission replacement transaction", async () => {
      for (const permission of ["access:grant", "access:revoke"]) {
        await env.DB.prepare("INSERT INTO permission_grants (id,user_id,permission,created_at) VALUES (?,?,?,?)")
          .bind(crypto.randomUUID(), staffUserId, permission, new Date().toISOString())
          .run();
      }
      const [{ updated_at: revision }] = await queryAll<{ updated_at: string }>(
        env.DB,
        "SELECT updated_at FROM roles WHERE id='role-admin'",
      );
      const actor: AuthAdmin = {
        identityType: "user",
        id: adminId,
        email: "admin@pkic.org",
        grants: administratorGrants,
      };
      const racingDb = mutateBeforeNextBatch(env.DB, () =>
        env.DB.prepare("UPDATE users SET active=0 WHERE id=?").bind(staffUserId).run(),
      );
      await expect(updateRole(racingDb, actor, "role-admin", { permissions: [], revision })).rejects.toMatchObject({
        code: "ACCESS_CONTROL_AUTHORIZATION_CHANGED",
      });
      expect(
        (
          await queryAll(
            env.DB,
            "SELECT permission FROM role_permissions WHERE role_id='role-admin' AND permission='access:grant'",
          )
        ).length,
      ).toBe(1);
      expect(
        await queryAll(env.DB, "SELECT id FROM audit_log WHERE action='role_updated' AND entity_id='role-admin'"),
      ).toHaveLength(0);
    });

    it("rejects a stale revision without recording a false audit entry", async () => {
      const createResponse = await call(adminToken, "/api/v1/roles", {
        method: "POST",
        body: JSON.stringify({ name: "custom_stale", permissions: [] }),
      });
      const created = (await createResponse.json()) as { role: { id: string; updatedAt: string } };
      const staleRevision = created.role.updatedAt;

      const firstUpdate = await call(adminToken, `/api/v1/roles/${created.role.id}`, {
        method: "PATCH",
        body: JSON.stringify({ description: "First edit", revision: staleRevision }),
      });
      expect(firstUpdate.status).toBe(200);

      const staleUpdate = await call(adminToken, `/api/v1/roles/${created.role.id}`, {
        method: "PATCH",
        body: JSON.stringify({ description: "Second edit, stale", revision: staleRevision }),
      });
      expect(staleUpdate.status).toBe(409);
      expect((await staleUpdate.json()) as { error: { code: string } }).toMatchObject({
        error: { code: "ACCESS_CONTROL_TARGET_CHANGED" },
      });

      expect(
        await queryAll(env.DB, "SELECT id FROM audit_log WHERE action = 'role_updated' AND entity_id = ?", [
          created.role.id,
        ]),
      ).toHaveLength(1);
      expect(
        await queryAll<{ description: string | null }>(env.DB, "SELECT description FROM roles WHERE id = ?", [
          created.role.id,
        ]),
      ).toEqual([{ description: "First edit" }]);
    });

    it("requires access:grant to update a role", async () => {
      const createResponse = await call(adminToken, "/api/v1/roles", {
        method: "POST",
        body: JSON.stringify({ name: "custom_guarded", permissions: [] }),
      });
      const created = (await createResponse.json()) as { role: { id: string; updatedAt: string } };

      await env.DB.prepare(
        `INSERT INTO permission_grants (id, user_id, permission, granted_by_user_id, created_at)
         VALUES (?, ?, 'access:revoke', ?, datetime('now'))`,
      )
        .bind(crypto.randomUUID(), staffUserId, adminId)
        .run();
      const staffToken = await createAdminSession(env.DB, staffUserId, "staff-role-update-guard-token");

      const response = await call(staffToken, `/api/v1/roles/${created.role.id}`, {
        method: "PATCH",
        body: JSON.stringify({ description: "Should be denied", revision: created.role.updatedAt }),
      });
      expect(response.status).toBe(403);
    });

    it("rolls back a role update when the actor loses authority before commit", async () => {
      const actor: AuthAdmin = {
        identityType: "user",
        id: adminId,
        email: "admin@pkic.org",
        grants: administratorGrants,
      };
      const roleId = crypto.randomUUID();
      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO roles (id, name, description, is_system_role, created_at, updated_at)
           VALUES (?, ?, NULL, 0, ?, ?)`,
      )
        .bind(roleId, `racing_role_update_${crypto.randomUUID()}`, now, now)
        .run();
      const racingDb = mutateBeforeNextBatch(env.DB, () =>
        env.DB.prepare("UPDATE user_roles SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id = ?")
          .bind(adminId)
          .run(),
      );

      await expect(
        updateRole(racingDb, actor, roleId, { description: "Racing edit", revision: now }),
      ).rejects.toMatchObject({
        status: 409,
        code: "ACCESS_CONTROL_AUTHORIZATION_CHANGED",
      });
      expect(
        await queryAll<{ description: string | null }>(env.DB, "SELECT description FROM roles WHERE id = ?", [roleId]),
      ).toEqual([{ description: null }]);
    });
  });

  it("system roles cannot be deleted; custom roles can be deleted if not assigned to any user", async () => {
    const systemRole = await queryAll<{ id: string }>(env.DB, "SELECT id FROM roles WHERE name = 'admin'");
    const deleteSystem = await call(adminToken, `/api/v1/roles/${systemRole[0].id}`, {
      method: "DELETE",
    });
    expect(deleteSystem.status).toBe(409);

    const createResponse = await call(adminToken, "/api/v1/roles", {
      method: "POST",
      body: JSON.stringify({
        name: "custom_reviewer",
        permissions: ["proposals:read"],
      }),
    });
    expect(createResponse.status).toBe(201);
    const created = (await createResponse.json()) as { role: { id: string } };

    const deleteCustom = await call(adminToken, `/api/v1/roles/${created.role.id}`, {
      method: "DELETE",
    });
    expect(deleteCustom.status).toBe(200);

    const rows = await queryAll<{ id: string }>(env.DB, "SELECT id FROM roles WHERE id = ?", created.role.id);
    expect(rows).toHaveLength(0);
  });

  it("a custom role with assignment history cannot be deleted, including after revocation", async () => {
    const createResponse = await call(adminToken, "/api/v1/roles", {
      method: "POST",
      body: JSON.stringify({
        name: "custom_in_use",
        permissions: ["donations:read"],
      }),
    });
    const created = (await createResponse.json()) as { role: { id: string } };
    await assignRole(staffUserId, created.role.id, adminId);

    const deleteResponse = await call(adminToken, `/api/v1/roles/${created.role.id}`, {
      method: "DELETE",
    });
    expect(deleteResponse.status).toBe(409);

    await env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE role_id = ?")
      .bind(created.role.id)
      .run();
    const deleteAfterRevocation = await call(adminToken, `/api/v1/roles/${created.role.id}`, {
      method: "DELETE",
    });
    expect(deleteAfterRevocation.status).toBe(409);
    expect((await deleteAfterRevocation.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "ROLE_HAS_ASSIGNMENT_HISTORY" },
    });
  });

  // ── Consolidated migration 0035: canonical group leadership roles ───────

  it("seeds group deputy lead with the same permission bundle as group lead", async () => {
    const response = await call(adminToken, "/api/v1/roles");
    const body = (await response.json()) as {
      roles: Array<{
        id: string;
        name: string;
        isSystemRole: boolean;
        permissions: string[];
      }>;
    };
    const lead = body.roles.find((r) => r.name === "group_lead");
    const deputy = body.roles.find((r) => r.name === "group_deputy_lead");
    expect(lead).toBeTruthy();
    expect(deputy).toBeTruthy();
    expect(deputy?.isSystemRole).toBe(true);
    expect([...(deputy?.permissions ?? [])].sort()).toEqual([...(lead?.permissions ?? [])].sort());
  });

  it("leaves roles granted elsewhere out of the assignable list before paging", async () => {
    const all = (await (await call(adminToken, "/api/v1/roles?limit=100")).json()) as {
      roles: Array<{ id: string }>;
      page: { total: number };
    };
    const assignable = (await (await call(adminToken, "/api/v1/roles?assignable=true&limit=100")).json()) as {
      roles: Array<{ id: string }>;
      page: { total: number };
    };
    const elsewhere = ["role-group_lead", "role-group_deputy_lead", "role-event_volunteer", "role-event_organizer"];
    expect(all.roles.map((role) => role.id)).toEqual(expect.arrayContaining(elsewhere));
    expect(assignable.roles.some((role) => elsewhere.includes(role.id))).toBe(false);
    // The total counts only what the form can show.
    expect(assignable.page.total).toBe(assignable.roles.length);
    expect(assignable.page.total).toBeLessThan(all.page.total);
  });

  it.each(["role-group_lead", "role-group_deputy_lead"])(
    "requires the group leadership resource to assign %s with an explicit Member capacity",
    async (roleId) => {
      const response = await call(adminToken, `/api/v1/users/${staffUserId}/roles`, {
        method: "POST",
        body: JSON.stringify({ roleId, contextType: "group", contextId: crypto.randomUUID() }),
      });
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        error: { code: "GROUP_LEADERSHIP_REQUIRES_MEMBER_CAPACITY" },
      });
      expect(
        await queryAll(env.DB, "SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?", [staffUserId, roleId]),
      ).toHaveLength(0);
    },
  );

  it.each([
    ["role-event_organizer", null],
    ["role-event_volunteer", "event"],
  ] as const)("refuses to grant the event team role %s outside the event's team", async (roleId, contextType) => {
    const response = await call(adminToken, `/api/v1/users/${staffUserId}/roles`, {
      method: "POST",
      body: JSON.stringify(contextType ? { roleId, contextType, contextId: crypto.randomUUID() } : { roleId }),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "EVENT_TEAM_ROLE_REQUIRES_EVENT_TEAM" } });
    expect(
      await queryAll(env.DB, "SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?", [staffUserId, roleId]),
    ).toHaveLength(0);
  });

  it("does not seed legacy forum or working-group-specific leadership roles", async () => {
    const response = await call(adminToken, "/api/v1/roles");
    const body = (await response.json()) as {
      roles: Array<{
        id: string;
        name: string;
        isSystemRole: boolean;
        permissions: string[];
      }>;
    };
    for (const name of ["forum_chair", "forum_vice_chair", "wg_chair", "wg_vice_chair"]) {
      expect(body.roles.find((r) => r.name === name)).toBeUndefined();
    }
  });

  // ── P6M-P2-07: `data.query`-driven sort + real pagination ────────────────

  it("GET /api/v1/roles honors a valid ?sort= (resolved from data.query, not a second URL parse)", async () => {
    const ascending = await call(adminToken, "/api/v1/roles?sort=name");
    expect(ascending.status).toBe(200);
    const ascendingBody = (await ascending.json()) as {
      roles: Array<{ name: string }>;
    };
    const ascendingNames = ascendingBody.roles.map((r) => r.name);
    expect(ascendingNames).toEqual([...ascendingNames].sort());

    const descending = await call(adminToken, "/api/v1/roles?sort=-name");
    expect(descending.status).toBe(200);
    const descendingBody = (await descending.json()) as {
      roles: Array<{ name: string }>;
    };
    const descendingNames = descendingBody.roles.map((r) => r.name);
    expect(descendingNames).toEqual([...ascendingNames].reverse());
  });

  it("GET /api/v1/roles rejects an unknown ?sort= column with 400 (rolesListQuerySchema's allowlist runs before the handler; nothing left in the handler quietly falls back)", async () => {
    const response = await call(adminToken, "/api/v1/roles?sort=not_a_real_column");
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("GET /api/v1/roles applies shared search and returns the page role's permissions", async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO roles (id, name, description, is_system_role, created_at, updated_at)
         VALUES ('role-search-target', 'search_target', 'Unique catalog description', 0, datetime('now'), datetime('now'))`,
      ),
      env.DB.prepare(
        `INSERT INTO role_permissions (id, role_id, permission, created_at)
         VALUES (?, 'role-search-target', 'events:read', datetime('now'))`,
      ).bind(crypto.randomUUID()),
    ]);

    const response = await call(adminToken, "/api/v1/roles?q=catalog&limit=1");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      roles: Array<{ name: string; permissions: string[] }>;
      page: { total: number };
    };
    expect(body.roles).toHaveLength(1);
    expect(body.roles[0]).toMatchObject({
      name: "search_target",
      permissions: ["events:read"],
    });
    expect(body.page.total).toBe(1);
  });

  it("GET /api/v1/roles paginates with real LIMIT/OFFSET and a page envelope", async () => {
    const unpaged = await call(adminToken, "/api/v1/roles?sort=name");
    const unpagedBody = (await unpaged.json()) as {
      roles: Array<{ name: string }>;
      page: { total: number };
    };
    const totalRoles = unpagedBody.page.total;
    expect(totalRoles).toBeGreaterThan(2);
    expect(unpagedBody.roles).toHaveLength(totalRoles);

    const firstPage = await call(adminToken, "/api/v1/roles?sort=name&limit=2&offset=0");
    expect(firstPage.status).toBe(200);
    const firstPageBody = (await firstPage.json()) as {
      roles: Array<{ name: string }>;
      page: { limit: number; offset: number; total: number; hasMore: boolean };
    };
    expect(firstPageBody.roles).toHaveLength(2);
    expect(firstPageBody.page).toEqual({
      limit: 2,
      offset: 0,
      total: totalRoles,
      hasMore: true,
    });
    expect(firstPageBody.roles.map((r) => r.name)).toEqual(unpagedBody.roles.slice(0, 2).map((r) => r.name));

    const secondPage = await call(adminToken, "/api/v1/roles?sort=name&limit=2&offset=2");
    expect(secondPage.status).toBe(200);
    const secondPageBody = (await secondPage.json()) as {
      roles: Array<{ name: string }>;
      page: { offset: number };
    };
    expect(secondPageBody.page.offset).toBe(2);
    expect(secondPageBody.roles.map((r) => r.name)).toEqual(unpagedBody.roles.slice(2, 4).map((r) => r.name));
  });

  it("GET /api/v1/roles/:id/assignments searches, sorts, and paginates only effective holders", async () => {
    const assignmentRole = (
      await queryAll<{ id: string }>(env.DB, "SELECT id FROM roles WHERE name = 'event_volunteer'")
    )[0];

    const emptyResponse = await call(adminToken, `/api/v1/roles/${assignmentRole.id}/assignments`);
    expect(emptyResponse.status).toBe(200);
    expect(await emptyResponse.json()).toMatchObject({
      assignments: [],
      page: { limit: 25, offset: 0, total: 0, hasMore: false },
    });

    await env.DB.prepare("UPDATE users SET first_name = 'Zelda', last_name = 'Zulu' WHERE id = ?")
      .bind(staffUserId)
      .run();
    await assignRole(staffUserId, assignmentRole.id, adminId);
    const alphaUserId = await insertUser("alpha-holder@example.test");
    await env.DB.prepare("UPDATE users SET first_name = 'Alpha', last_name = 'Able' WHERE id = ?")
      .bind(alphaUserId)
      .run();
    await assignRole(alphaUserId, assignmentRole.id, adminId, {
      type: "event",
      id: eventAId,
    });
    const expiredUserId = await insertUser("expired-holder@example.test");
    await env.DB.prepare(
      `INSERT INTO user_roles
         (id, user_id, role_id, granted_by_user_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, '2020-01-01T00:00:00.000Z', datetime('now'))`,
    )
      .bind(crypto.randomUUID(), expiredUserId, assignmentRole.id, adminId)
      .run();

    const searchResponse = await call(
      adminToken,
      `/api/v1/roles/${assignmentRole.id}/assignments?q=${encodeURIComponent("Alpha Able")}&sort=name&limit=1&offset=0`,
    );
    expect(searchResponse.status).toBe(200);
    expect(await searchResponse.json()).toMatchObject({
      assignments: [
        {
          userId: alphaUserId,
          name: "Alpha Able",
          contextType: "event",
          contextId: eventAId,
        },
      ],
      page: { limit: 1, offset: 0, total: 1, hasMore: false },
    });

    const firstPage = await call(
      adminToken,
      `/api/v1/roles/${assignmentRole.id}/assignments?sort=-email&limit=1&offset=0`,
    );
    const firstBody = (await firstPage.json()) as {
      assignments: Array<{ userId: string }>;
      page: { limit: number; offset: number; total: number; hasMore: boolean };
    };
    expect(firstBody.assignments.map((assignment) => assignment.userId)).toEqual([staffUserId]);
    expect(firstBody.page).toEqual({
      limit: 1,
      offset: 0,
      total: 2,
      hasMore: true,
    });

    const finalPage = await call(
      adminToken,
      `/api/v1/roles/${assignmentRole.id}/assignments?sort=-email&limit=1&offset=1`,
    );
    expect(await finalPage.json()).toMatchObject({
      assignments: [{ userId: alphaUserId }],
      page: { limit: 1, offset: 1, total: 2, hasMore: false },
    });
  });

  it("GET /api/v1/roles/:id/assignments returns 404 for an unknown role id", async () => {
    const response = await call(adminToken, `/api/v1/roles/${crypto.randomUUID()}/assignments`);
    expect(response.status).toBe(404);
  });

  it("GET /api/v1/users/:userId/roles searches, sorts, and paginates non-revoked history", async () => {
    const targetUserId = await insertUser("role-history@example.test");
    const roles = await queryAll<{ id: string; name: string }>(
      env.DB,
      "SELECT id, name FROM roles ORDER BY name ASC LIMIT 3",
    );
    expect(roles).toHaveLength(3);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO user_roles
             (id, user_id, role_id, granted_by_user_id, expires_at, created_at)
           VALUES (?, ?, ?, ?, NULL, '2026-01-01T00:00:00.000Z')`,
      ).bind(crypto.randomUUID(), targetUserId, roles[0].id, adminId),
      env.DB.prepare(
        `INSERT INTO user_roles
             (id, user_id, role_id, granted_by_user_id, expires_at, created_at)
           VALUES (?, ?, ?, ?, '2020-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
      ).bind(crypto.randomUUID(), targetUserId, roles[1].id, adminId),
      env.DB.prepare(
        `INSERT INTO user_roles
             (id, user_id, role_id, granted_by_user_id, revoked_at, created_at)
           VALUES (?, ?, ?, ?, '2026-01-04T00:00:00.000Z', '2026-01-03T00:00:00.000Z')`,
      ).bind(crypto.randomUUID(), targetUserId, roles[2].id, adminId),
    ]);

    const empty = await call(adminToken, `/api/v1/users/${staffUserId}/roles?q=no-such-role`);
    expect(await empty.json()).toMatchObject({
      roles: [],
      page: { limit: 25, offset: 0, total: 0, hasMore: false },
    });

    const searched = await call(
      adminToken,
      `/api/v1/users/${targetUserId}/roles?q=${encodeURIComponent(roles[1].name)}&sort=role_name`,
    );
    expect(await searched.json()).toMatchObject({
      roles: [{ roleName: roles[1].name, expiresAt: "2020-01-01T00:00:00.000Z" }],
      page: { total: 1, hasMore: false },
    });

    const firstPage = await call(adminToken, `/api/v1/users/${targetUserId}/roles?sort=role_name&limit=1&offset=0`);
    expect(await firstPage.json()).toMatchObject({
      roles: [{ roleName: roles[0].name }],
      page: { limit: 1, offset: 0, total: 2, hasMore: true },
    });
    const finalPage = await call(adminToken, `/api/v1/users/${targetUserId}/roles?sort=role_name&limit=1&offset=1`);
    expect(await finalPage.json()).toMatchObject({
      roles: [{ roleName: roles[1].name }],
      page: { limit: 1, offset: 1, total: 2, hasMore: false },
    });
  });

  it("POST /api/v1/users/:userId/roles rejects assigning a role that bundles a permission the caller doesn't hold (privilege escalation containment)", async () => {
    // Staff holds only access:grant — enough to call the endpoint, but not
    // enough to hand out role-admin, which bundles access:grant plus nearly
    // every other permission. Mirrors the containment check the
    // role-creation and access-grants endpoints already enforce.
    await env.DB.prepare(
      `INSERT INTO permission_grants (id, user_id, permission, granted_by_user_id, created_at)
       VALUES (?, ?, 'access:grant', ?, datetime('now'))`,
    )
      .bind(crypto.randomUUID(), staffUserId, adminId)
      .run();
    const staffToken = await createAdminSession(env.DB, staffUserId, "staff-escalation-token");

    const escalate = await call(staffToken, `/api/v1/users/${staffUserId}/roles`, {
      method: "POST",
      body: JSON.stringify({ roleId: "role-admin" }),
    });
    expect(escalate.status).toBe(403);

    const rows = await queryAll<{ id: string }>(
      env.DB,
      "SELECT id FROM user_roles WHERE user_id = ? AND role_id = 'role-admin'",
      staffUserId,
    );
    expect(rows).toHaveLength(0);

    // Once staff is granted every permission role-admin bundles, the same
    // assignment succeeds.
    const bundled = await queryAll<{ permission: string }>(
      env.DB,
      "SELECT permission FROM role_permissions WHERE role_id = 'role-admin'",
    );
    for (const { permission } of bundled) {
      if (permission === "access:grant") continue;
      await env.DB.prepare(
        `INSERT INTO permission_grants (id, user_id, permission, granted_by_user_id, created_at)
         VALUES (?, ?, ?, ?, datetime('now'))`,
      )
        .bind(crypto.randomUUID(), staffUserId, permission, adminId)
        .run();
    }

    const allowed = await call(staffToken, `/api/v1/users/${staffUserId}/roles`, {
      method: "POST",
      body: JSON.stringify({ roleId: "role-admin" }),
    });
    expect(allowed.status).toBe(201);
  });

  it.each(crossOriginBrowserCases)(
    "refuses cookie-authenticated role assignment from %s",
    async (_label, browserHeaders) => {
      const headers = new Headers(browserHeaders);
      headers.set("content-type", "text/plain");
      const response = await callApi(
        env,
        cookieRequest(adminToken, `/api/v1/users/${staffUserId}/roles`, {
          method: "POST",
          headers,
          body: JSON.stringify({ roleId: "role-admin" }),
        }),
      );

      expect(response.status).toBe(403);
      expect(
        await queryAll(env.DB, "SELECT id FROM user_roles WHERE user_id = ? AND role_id = 'role-admin'", [staffUserId]),
      ).toHaveLength(0);
    },
  );

  it("preserves same-origin cookie-authenticated role assignment", async () => {
    const response = await callApi(
      env,
      cookieRequest(adminToken, `/api/v1/users/${staffUserId}/roles`, {
        method: "POST",
        headers: {
          origin: "https://app.test",
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: JSON.stringify({ roleId: "role-admin" }),
      }),
    );

    expect(response.status).toBe(201);
    expect(
      await queryAll(env.DB, "SELECT id FROM user_roles WHERE user_id = ? AND role_id = 'role-admin'", [staffUserId]),
    ).toHaveLength(1);
  });

  it("rolls back role creation when the actor loses a required permission before commit", async () => {
    const actor: AuthAdmin = {
      identityType: "user",
      id: adminId,
      email: "admin@pkic.org",
      grants: administratorGrants,
    };
    const name = `Racing role ${crypto.randomUUID()}`;
    const racingDb = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare("UPDATE user_roles SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id = ?")
        .bind(adminId)
        .run(),
    );

    await expect(createRole(racingDb, actor, { name, permissions: ["events:read"] })).rejects.toMatchObject({
      status: 409,
      code: "ACCESS_CONTROL_AUTHORIZATION_CHANGED",
    });
    expect(await queryAll(env.DB, "SELECT id FROM roles WHERE name = ?", [name])).toHaveLength(0);
  });

  it("rolls back role deletion when the actor loses authority before commit", async () => {
    const actor: AuthAdmin = {
      identityType: "user",
      id: adminId,
      email: "admin@pkic.org",
      grants: administratorGrants,
    };
    const roleId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO roles (id, name, description, is_system_role, created_at, updated_at)
         VALUES (?, ?, NULL, 0, datetime('now'), datetime('now'))`,
    )
      .bind(roleId, `Racing deletion ${crypto.randomUUID()}`)
      .run();
    const racingDb = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare("UPDATE user_roles SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id = ?")
        .bind(adminId)
        .run(),
    );

    await expect(deleteRole(racingDb, actor, roleId)).rejects.toMatchObject({
      status: 409,
      code: "ACCESS_CONTROL_AUTHORIZATION_CHANGED",
    });
    expect(await queryAll(env.DB, "SELECT id FROM roles WHERE id = ?", [roleId])).toHaveLength(1);
  });

  it("reports a conflict without a false audit when another writer deletes the role first", async () => {
    const actor: AuthAdmin = {
      identityType: "user",
      id: adminId,
      email: "admin@pkic.org",
      grants: administratorGrants,
    };
    const roleId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO roles (id, name, description, is_system_role, created_at, updated_at)
         VALUES (?, ?, NULL, 0, datetime('now'), datetime('now'))`,
    )
      .bind(roleId, `Concurrent deletion ${crypto.randomUUID()}`)
      .run();
    const racingDb = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare("DELETE FROM roles WHERE id = ?").bind(roleId).run(),
    );

    await expect(deleteRole(racingDb, actor, roleId)).rejects.toMatchObject({
      status: 409,
      code: "ACCESS_CONTROL_TARGET_CHANGED",
    });
    expect(
      await queryAll(env.DB, "SELECT id FROM audit_log WHERE action = 'role_deleted' AND entity_id = ?", [roleId]),
    ).toHaveLength(0);
  });

  it("rolls back role assignment when the actor loses authority before commit", async () => {
    const actor: AuthAdmin = {
      identityType: "user",
      id: adminId,
      email: "admin@pkic.org",
      grants: administratorGrants,
    };
    const racingDb = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare("UPDATE user_roles SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id = ?")
        .bind(adminId)
        .run(),
    );

    await expect(
      assignUserRole(racingDb, actor, staffUserId, {
        roleId: "role-membership_processor",
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "ACCESS_CONTROL_AUTHORIZATION_CHANGED",
    });
    expect(
      await queryAll(env.DB, "SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?", [
        staffUserId,
        "role-membership_processor",
      ]),
    ).toHaveLength(0);
  });

  it("rolls back role revocation and expiry updates when the actor loses authority before commit", async () => {
    const actor: AuthAdmin = {
      identityType: "user",
      id: adminId,
      email: "admin@pkic.org",
      grants: administratorGrants,
    };
    const assignmentId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO user_roles
           (id, user_id, role_id, context_type, context_id, granted_by_user_id, single_holder_per_context, created_at)
         VALUES (?, ?, 'role-membership_processor', NULL, NULL, ?, 0, datetime('now'))`,
    )
      .bind(assignmentId, staffUserId, adminId)
      .run();
    const revokeDb = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare("UPDATE user_roles SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id = ?")
        .bind(adminId)
        .run(),
    );
    await expect(revokeUserRoleAssignment(revokeDb, actor, staffUserId, assignmentId)).rejects.toMatchObject({
      status: 409,
      code: "ACCESS_CONTROL_AUTHORIZATION_CHANGED",
    });
    expect(
      await queryAll<{ revoked_at: string | null }>(env.DB, "SELECT revoked_at FROM user_roles WHERE id = ?", [
        assignmentId,
      ]),
    ).toEqual([{ revoked_at: null }]);

    await grantAdministrator(env.DB, adminId);
    const expiryDb = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare("UPDATE user_roles SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id = ?")
        .bind(adminId)
        .run(),
    );
    await expect(
      updateUserRoleAssignmentExpiry(expiryDb, actor, staffUserId, assignmentId, {
        expiresAt: fixtureDate("2030-01-01T00:00:00.000Z"),
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "ACCESS_CONTROL_AUTHORIZATION_CHANGED",
    });
    expect(
      await queryAll<{ expires_at: string | null }>(env.DB, "SELECT expires_at FROM user_roles WHERE id = ?", [
        assignmentId,
      ]),
    ).toEqual([{ expires_at: null }]);
  });

  it("does not overwrite or falsely audit concurrent role-assignment target changes", async () => {
    const actor: AuthAdmin = {
      identityType: "user",
      id: adminId,
      email: "admin@pkic.org",
      grants: administratorGrants,
    };
    const revokeId = crypto.randomUUID();
    const expiryId = crypto.randomUUID();
    const expiryUserId = await insertUser(`expiry-race-${crypto.randomUUID()}@example.test`);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO user_roles
             (id, user_id, role_id, context_type, context_id, granted_by_user_id, single_holder_per_context, created_at)
           VALUES (?, ?, 'role-membership_processor', NULL, NULL, ?, 0, datetime('now'))`,
      ).bind(revokeId, staffUserId, adminId),
      env.DB.prepare(
        `INSERT INTO user_roles
             (id, user_id, role_id, context_type, context_id, granted_by_user_id, single_holder_per_context, created_at)
           VALUES (?, ?, 'role-membership_processor', NULL, NULL, ?, 0, datetime('now'))`,
      ).bind(expiryId, expiryUserId, adminId),
    ]);
    const revokeDb = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE id = ?").bind(revokeId).run(),
    );
    await expect(revokeUserRoleAssignment(revokeDb, actor, staffUserId, revokeId)).rejects.toMatchObject({
      status: 409,
      code: "ACCESS_CONTROL_TARGET_CHANGED",
    });

    const concurrentExpiry = fixtureDate("2029-01-01T00:00:00.000Z");
    const expiryDb = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare("UPDATE user_roles SET expires_at = ? WHERE id = ?").bind(concurrentExpiry, expiryId).run(),
    );
    await expect(
      updateUserRoleAssignmentExpiry(expiryDb, actor, expiryUserId, expiryId, {
        expiresAt: fixtureDate("2030-01-01T00:00:00.000Z"),
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "ACCESS_CONTROL_TARGET_CHANGED",
    });
    expect(
      await queryAll<{ expires_at: string | null }>(env.DB, "SELECT expires_at FROM user_roles WHERE id = ?", [
        expiryId,
      ]),
    ).toEqual([{ expires_at: concurrentExpiry }]);
    expect(
      await queryAll(
        env.DB,
        "SELECT id FROM audit_log WHERE entity_id IN (?, ?) AND action IN ('user_role_revoked', 'user_role_expiry_updated')",
        [revokeId, expiryId],
      ),
    ).toHaveLength(0);
  });

  it("revokes administrator authority through the live assignment", async () => {
    const assignmentId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO user_roles
             (id, user_id, role_id, context_type, context_id, granted_by_user_id, created_at)
           VALUES (?, ?, 'role-admin', NULL, NULL, ?, datetime('now'))`,
      ).bind(assignmentId, staffUserId, adminId),
    ]);
    const targetToken = await createAdminSession(env.DB, staffUserId, `legacy-admin-${crypto.randomUUID()}`);

    const response = await call(adminToken, `/api/v1/users/${staffUserId}/roles/${assignmentId}`, { method: "DELETE" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });

    expect(
      await queryAll<{ revoked_at: string | null }>(
        env.DB,
        "SELECT revoked_at FROM sessions WHERE user_id = ? AND revoked_at IS NOT NULL",
        [staffUserId],
      ),
    ).toHaveLength(0);
    expect([401, 403]).toContain((await call(targetToken, "/api/v1/roles")).status);
  });

  it("does not revoke sessions when the role target changes concurrently", async () => {
    const assignmentId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO user_roles
             (id, user_id, role_id, context_type, context_id, granted_by_user_id, created_at)
           VALUES (?, ?, 'role-admin', NULL, NULL, ?, datetime('now'))`,
      ).bind(assignmentId, staffUserId, adminId),
    ]);
    await createAdminSession(env.DB, staffUserId, `legacy-admin-race-${crypto.randomUUID()}`);
    const actor: AuthAdmin = {
      identityType: "user",
      id: adminId,
      email: "admin@pkic.org",
      grants: administratorGrants,
    };
    const racedDb = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE id = ?").bind(assignmentId).run(),
    );

    await expect(revokeUserRoleAssignment(racedDb, actor, staffUserId, assignmentId)).rejects.toMatchObject({
      status: 409,
      code: "ACCESS_CONTROL_TARGET_CHANGED",
    });
    expect(
      await queryAll<{ revoked_at: string | null }>(env.DB, "SELECT revoked_at FROM sessions WHERE user_id = ?", [
        staffUserId,
      ]),
    ).toEqual([{ revoked_at: null }]);
  });

  it("rejects API-key role assignment because System access control requires a user-backed session", async () => {
    const apiKey = env.ADMIN_API_KEY ?? "test-admin-key";
    const generic = await call(apiKey, `/api/v1/users/${staffUserId}/roles`, {
      method: "POST",
      body: JSON.stringify({ roleId: "role-membership_processor" }),
    });
    expect(generic.status).toBe(403);
    expect(await generic.json()).toMatchObject({
      error: { code: "USER_BACKED_ADMIN_REQUIRED" },
    });

    expect(
      await queryAll<{ role_id: string }>(
        env.DB,
        "SELECT role_id FROM user_roles WHERE user_id = ? AND role_id = 'role-membership_processor'",
        [staffUserId],
      ),
    ).toHaveLength(0);
  });

  describe("POST /api/v1/users/:userId/roles rejects representative role IDs granted outside an organization context", () => {
    // An organization-contact role (primary/secondary contact) is
    // singleton-per-organization and carries a service-layer invariant (the
    // target user must actively represent the organization). The mounted
    // route must reject every context other than
    // contextType='organization' + a real contextId outright — it must
    // never fall through to the generic single_holder_per_context insert
    // path, which has no concept of "actively represents this org".
    for (const roleId of [REPRESENTATIVE_ROLE_IDS.primaryContact, REPRESENTATIVE_ROLE_IDS.secondaryContact]) {
      it(`rejects ${roleId} with no context at all`, async () => {
        const { userId } = await insertOrgRepresentative(env.DB);
        const response = await call(adminToken, `/api/v1/users/${userId}/roles`, {
          method: "POST",
          body: JSON.stringify({ roleId }),
        });
        expect(response.status).toBe(422);
        const body = (await response.json()) as { error: { code: string } };
        expect(body.error.code).toBe("REPRESENTATIVE_ROLE_REQUIRES_ORGANIZATION_CONTEXT");
        const rows = await queryAll(env.DB, "SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?", [
          userId,
          roleId,
        ]);
        expect(rows).toHaveLength(0);
      });

      it(`rejects ${roleId} with a group context`, async () => {
        const { userId } = await insertOrgRepresentative(env.DB);
        const response = await call(adminToken, `/api/v1/users/${userId}/roles`, {
          method: "POST",
          body: JSON.stringify({
            roleId,
            contextType: "group",
            contextId: crypto.randomUUID(),
          }),
        });
        expect(response.status).toBe(422);
        const body = (await response.json()) as { error: { code: string } };
        expect(body.error.code).toBe("REPRESENTATIVE_ROLE_REQUIRES_ORGANIZATION_CONTEXT");
        const rows = await queryAll(env.DB, "SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?", [
          userId,
          roleId,
        ]);
        expect(rows).toHaveLength(0);
      });

      it(`rejects ${roleId} with an event context`, async () => {
        const { userId } = await insertOrgRepresentative(env.DB);
        const response = await call(adminToken, `/api/v1/users/${userId}/roles`, {
          method: "POST",
          body: JSON.stringify({
            roleId,
            contextType: "event",
            contextId: eventAId,
          }),
        });
        expect(response.status).toBe(422);
        const body = (await response.json()) as { error: { code: string } };
        expect(body.error.code).toBe("REPRESENTATIVE_ROLE_REQUIRES_ORGANIZATION_CONTEXT");
        const rows = await queryAll(env.DB, "SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?", [
          userId,
          roleId,
        ]);
        expect(rows).toHaveLength(0);
      });

      it(`rejects ${roleId} with contextType='organization' but no contextId (schema-level rejection)`, async () => {
        const { userId } = await insertOrgRepresentative(env.DB);
        const response = await call(adminToken, `/api/v1/users/${userId}/roles`, {
          method: "POST",
          body: JSON.stringify({ roleId, contextType: "organization" }),
        });
        // contextType without a matching contextId is already rejected by
        // userRoleAssignSchema's superRefine before the handler runs — this
        // confirms the schema layer closes the gap too, not just the
        // handler's own check.
        expect(response.status).toBe(400);
        const rows = await queryAll(env.DB, "SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?", [
          userId,
          roleId,
        ]);
        expect(rows).toHaveLength(0);
      });
    }

    it("requires membership-management authority in addition to access:grant for contact designations", async () => {
      const representative = await insertOrgRepresentative(env.DB);
      await env.DB.prepare(
        `INSERT INTO permission_grants (id, user_id, permission, granted_by_user_id, created_at)
           VALUES (?, ?, 'access:grant', ?, datetime('now'))`,
      )
        .bind(crypto.randomUUID(), staffUserId, adminId)
        .run();
      const staffToken = await createAdminSession(env.DB, staffUserId, `semantic-role-${crypto.randomUUID()}`);
      const input = {
        roleId: REPRESENTATIVE_ROLE_IDS.primaryContact,
        contextType: "organization",
        contextId: representative.memberId,
      };

      const denied = await call(staffToken, `/api/v1/users/${representative.userId}/roles`, {
        method: "POST",
        body: JSON.stringify(input),
      });
      expect(denied.status).toBe(403);
      expect((await denied.json()) as { error: { code: string } }).toMatchObject({
        error: { code: "ORGANIZATION_IDENTITY_MANAGEMENT_REQUIRED" },
      });

      await env.DB.prepare(
        `INSERT INTO permission_grants (id, user_id, permission, granted_by_user_id, created_at)
           VALUES (?, ?, 'membership:write', ?, datetime('now'))`,
      )
        .bind(crypto.randomUUID(), staffUserId, adminId)
        .run();
      const allowed = await call(staffToken, `/api/v1/users/${representative.userId}/roles`, {
        method: "POST",
        body: JSON.stringify(input),
      });
      expect(allowed.status, await allowed.clone().text()).toBe(201);
    });

    it("rolls back a contact designation when membership-management authority is revoked before commit", async () => {
      const representative = await insertOrgRepresentative(env.DB);
      const membershipGrantId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO permission_grants (id, user_id, permission, granted_by_user_id, created_at)
             VALUES (?, ?, 'access:grant', ?, datetime('now'))`,
        ).bind(crypto.randomUUID(), staffUserId, adminId),
        env.DB.prepare(
          `INSERT INTO permission_grants (id, user_id, permission, granted_by_user_id, created_at)
             VALUES (?, ?, 'membership:write', ?, datetime('now'))`,
        ).bind(membershipGrantId, staffUserId, adminId),
      ]);
      const actor: AuthAdmin = {
        identityType: "user",
        id: staffUserId,
        email: "staff-roles@example.test",
        grants: [
          { permission: "access:grant", contextType: null, contextId: null },
          {
            permission: "membership:write",
            contextType: null,
            contextId: null,
          },
        ],
      };
      const racingDb = mutateBeforeNextBatch(env.DB, () =>
        env.DB.prepare("UPDATE permission_grants SET revoked_at = datetime('now') WHERE id = ?")
          .bind(membershipGrantId)
          .run(),
      );

      await expect(
        assignUserRole(racingDb, actor, representative.userId, {
          roleId: REPRESENTATIVE_ROLE_IDS.secondaryContact,
          contextType: "organization",
          contextId: representative.memberId,
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: "ACCESS_CONTROL_AUTHORIZATION_CHANGED",
      });
      expect(
        await queryAll(env.DB, "SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?", [
          representative.userId,
          REPRESENTATIVE_ROLE_IDS.secondaryContact,
        ]),
      ).toHaveLength(0);
    });

    it("requires membership-management authority to revoke a contact designation", async () => {
      const representative = await insertOrgRepresentative(env.DB);
      const adminActor: AuthAdmin = {
        identityType: "user",
        id: adminId,
        email: "admin@pkic.org",
        grants: administratorGrants,
      };
      const assignment = await assignUserRole(env.DB, adminActor, representative.userId, {
        roleId: REPRESENTATIVE_ROLE_IDS.secondaryContact,
        contextType: "organization",
        contextId: representative.memberId,
      });
      await env.DB.prepare(
        `INSERT INTO permission_grants (id, user_id, permission, granted_by_user_id, created_at)
           VALUES (?, ?, 'access:revoke', ?, datetime('now'))`,
      )
        .bind(crypto.randomUUID(), staffUserId, adminId)
        .run();
      const staffToken = await createAdminSession(env.DB, staffUserId, `semantic-revoke-${crypto.randomUUID()}`);
      const path = `/api/v1/users/${representative.userId}/roles/${assignment.id}`;

      const denied = await call(staffToken, path, { method: "DELETE" });
      expect(denied.status).toBe(403);
      expect(
        await queryAll<{ revoked_at: string | null }>(env.DB, "SELECT revoked_at FROM user_roles WHERE id = ?", [
          assignment.id,
        ]),
      ).toEqual([{ revoked_at: null }]);

      await env.DB.prepare(
        `INSERT INTO permission_grants (id, user_id, permission, granted_by_user_id, created_at)
           VALUES (?, ?, 'membership:write', ?, datetime('now'))`,
      )
        .bind(crypto.randomUUID(), staffUserId, adminId)
        .run();
      const allowed = await call(staffToken, path, { method: "DELETE" });
      expect(allowed.status, await allowed.clone().text()).toBe(200);
    });

    it("still succeeds with a real organization context and an active representative", async () => {
      const { userId, memberId } = await insertOrgRepresentative(env.DB);
      const response = await call(adminToken, `/api/v1/users/${userId}/roles`, {
        method: "POST",
        body: JSON.stringify({
          roleId: REPRESENTATIVE_ROLE_IDS.primaryContact,
          contextType: "organization",
          contextId: memberId,
        }),
      });
      expect(response.status).toBe(201);
    });
  });
});
