import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { accountDeletionPreviewResponseSchema } from "../assets/shared/schemas/account-deletion";
import { accountDeletionEmailHash, deleteAccount } from "../functions/_lib/services/account-deletion/delete";
import { queueEmail } from "../functions/_lib/email/outbox-queue";
import { readAccountDeletion } from "../functions/_lib/services/account-deletion/preview";
import {
  ACCOUNT_DELETION_BLOCKING_RULES,
  ACCOUNT_DELETION_COVERED_REFERENCES,
  ACCOUNT_DELETION_KEPT_REFERENCES,
  ACCOUNT_DELETION_REMOVED_TABLES,
} from "../functions/_lib/services/account-deletion/registry";
import type { UserBackedAuthAdmin } from "../functions/_lib/types";
import { nowIso } from "../functions/_lib/utils/time";
import app from "./helpers/app";
import { createAdminSession } from "./helpers/auth";
import { seedEventAndAdmin, queryAll } from "./helpers/context";
import { gateNextBatch } from "./helpers/d1-batch-gate";
import { insertOrgRepresentative, insertUser } from "./helpers/membership";
import { insertGroupSeat } from "./helpers/person-profile";
import { resetDb } from "./helpers/reset-db";

interface ForeignKey {
  tbl: string;
  col: string;
  ref: string;
  on_delete: string;
}

async function foreignKeys(): Promise<ForeignKey[]> {
  return queryAll<ForeignKey>(
    env.DB,
    `SELECT m.name AS tbl, p."from" AS col, p."table" AS ref, p.on_delete
       FROM sqlite_master m, pragma_foreign_key_list(m.name) p
      WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND m.name NOT LIKE '_cf_%'`,
  );
}

/** D1 refuses `pragma_table_info` as a table-valued function, so read each table's columns with its own PRAGMA. */
async function tableColumns(): Promise<{ tbl: string; col: string; keyed: boolean }[]> {
  const tables = await queryAll<{ name: string }>(
    env.DB,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  );
  const keys = await foreignKeys();
  const results = await env.DB.batch(tables.map(({ name }) => env.DB.prepare(`PRAGMA table_info("${name}")`)));
  return tables.flatMap(({ name }, index) =>
    (results[index].results as { name: string }[]).map((column) => ({
      tbl: name,
      col: column.name,
      keyed: keys.some((key) => key.tbl === name && key.col === column.name),
    })),
  );
}

const removedIndex = new Map(ACCOUNT_DELETION_REMOVED_TABLES.map((entry, index) => [entry.table, index]));
const removedLinks = ACCOUNT_DELETION_REMOVED_TABLES.flatMap((entry) =>
  entry.links.map((link) => ({ table: entry.table, ...link })),
);

function classified(table: string, column: string, parent: string) {
  const matches = (rule: { table: string; column: string; from?: string }) =>
    rule.table === table && rule.column === column && (rule.from ?? "users") === parent;
  return (
    removedLinks.some(matches) ||
    ACCOUNT_DELETION_BLOCKING_RULES.some(matches) ||
    ACCOUNT_DELETION_COVERED_REFERENCES.some(
      (reference) => reference.table === table && reference.column === column && reference.references === parent,
    )
  );
}

describe("account deletion registry", () => {
  it("classifies every reference to an account and to the records deleted with it", async () => {
    const keys = await foreignKeys();
    const cascades = (into: Set<string>) => {
      let grew = true;
      while (grew) {
        grew = false;
        for (const key of keys)
          if (into.has(key.ref) && key.on_delete === "CASCADE" && !into.has(key.tbl)) {
            into.add(key.tbl);
            grew = true;
          }
      }
      return into;
    };
    const deleted = cascades(new Set(["users", ...removedIndex.keys()]));
    const unclassified = keys
      .filter((key) => deleted.has(key.ref))
      .filter((key) => !classified(key.tbl, key.col, key.ref))
      .map((key) => `${key.tbl}.${key.col} -> ${key.ref}`);
    expect(unclassified).toEqual([]);
  });

  it("names only references that exist", async () => {
    const keys = await foreignKeys();
    const columns = await tableColumns();
    const stale = [...removedLinks, ...ACCOUNT_DELETION_BLOCKING_RULES]
      .filter((rule) =>
        rule.foreignKey === false
          ? !columns.some((column) => column.tbl === rule.table && column.col === rule.column)
          : !keys.some(
              (key) => key.tbl === rule.table && key.col === rule.column && key.ref === (rule.from ?? "users"),
            ),
      )
      .map((rule) => `${rule.table}.${rule.column}`);
    expect(stale).toEqual([]);
  });

  it("classifies account columns that have no foreign key", async () => {
    const unkeyed = (await tableColumns()).filter((column) => !column.keyed && /(user_id|actor_id)$/.test(column.col));
    const known = [
      ...[...removedLinks, ...ACCOUNT_DELETION_BLOCKING_RULES].filter((rule) => rule.foreignKey === false),
      ...ACCOUNT_DELETION_KEPT_REFERENCES,
    ];
    const unclassified = unkeyed
      .filter((column) => !known.some((rule) => rule.table === column.tbl && rule.column === column.col))
      .map((column) => `${column.tbl}.${column.col}`);
    expect(unclassified).toEqual([]);
  });

  it("deletes every child before its parent", async () => {
    const outOfOrder = (await foreignKeys())
      .filter((key) => key.tbl !== key.ref && removedIndex.has(key.tbl) && removedIndex.has(key.ref))
      .filter((key) => key.on_delete !== "CASCADE" && key.on_delete !== "SET NULL")
      .filter((key) => removedIndex.get(key.tbl)! < removedIndex.get(key.ref)!)
      .map((key) => `${key.tbl} before ${key.ref}`);
    expect(outOfOrder).toEqual([]);
  });
});

describe("account deletion", () => {
  let admin: UserBackedAuthAdmin;
  let eventId: string;
  let token: string;

  beforeEach(async () => {
    await resetDb();
    ({ admin, eventId } = await seedEventAndAdmin(env.DB));
    token = await createAdminSession(env.DB, admin.id, "account-deletion-admin");
  });

  function request(path: string, method: string) {
    return app.fetch(
      new Request(`https://app.test${path}`, { method, headers: { authorization: `Bearer ${token}` } }),
      env as never,
      { waitUntil: () => {}, passThroughOnException: () => {} } as never,
    );
  }

  async function preview(userId: string) {
    const response = await request(`/api/v1/users/${userId}/deletion`, "GET");
    expect(response.status).toBe(200);
    return accountDeletionPreviewResponseSchema.parse(await response.json()).deletion;
  }

  async function accountExists(userId: string) {
    return (await queryAll(env.DB, "SELECT 1 FROM users WHERE id = ?", [userId])).length > 0;
  }

  it("includes scoped meeting invitations in the reviewed removal and deletes them with the account", async () => {
    const userId = await insertUser(env.DB, "invited-unused@example.test");
    const seriesId = crypto.randomUUID();
    const at = nowIso();
    await env.DB.prepare(
      "INSERT INTO event_series(id,event_id,starts_at,recurrence_rule,timezone,duration_minutes,created_at,updated_at) VALUES(?,?,?,'FREQ=WEEKLY;COUNT=1','UTC',60,?,?)",
    )
      .bind(seriesId, eventId, at, at, at)
      .run();
    await env.DB.prepare("INSERT INTO meeting_invitations(id,series_id,user_id,version,sent_at) VALUES(?,?,?,1,?)")
      .bind(crypto.randomUUID(), seriesId, userId, at)
      .run();
    const deletion = await preview(userId);
    expect(deletion.deletable).toBe(true);
    expect(deletion.removes).toContainEqual({ kind: "email", count: 1 });
    const response = await request(`/api/v1/users/${userId}?revision=${deletion.revision}`, "DELETE");
    expect(response.status).toBe(200);
    expect(await queryAll(env.DB, "SELECT id FROM meeting_invitations WHERE user_id=?", [userId])).toEqual([]);
  });
  it("deletes an unused account and keeps only a keyed hash of its address", async () => {
    const userId = await insertUser(env.DB, "unused@example.test");
    const at = nowIso();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user_emails (id, user_id, email, normalized_email, created_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(crypto.randomUUID(), userId, "second@example.test", "second@example.test", at),
      env.DB.prepare("UPDATE users SET headshot_r2_key = ? WHERE id = ?").bind(`headshots/${userId}/a.png`, userId),
    ]);

    const deletion = await preview(userId);
    expect(deletion.deletable).toBe(true);
    expect(deletion.removes).toContainEqual({ kind: "email_address", count: 1 });

    const response = await request(`/api/v1/users/${userId}?revision=${deletion.revision}`, "DELETE");
    expect(response.status).toBe(200);
    expect(await accountExists(userId)).toBe(false);
    expect(await queryAll(env.DB, "SELECT 1 FROM user_emails WHERE user_id = ?", [userId])).toEqual([]);

    const [audit] = await queryAll<{ details_json: string }>(
      env.DB,
      "SELECT details_json FROM audit_log WHERE action = 'user_deleted' AND entity_id = ?",
      [userId],
    );
    expect(audit.details_json).not.toMatch(/example\.test/i);
    const emailHashes = (JSON.parse(audit.details_json) as { emailHashes: { to: string[] } }).emailHashes.to;
    expect(emailHashes).toContain(await accountDeletionEmailHash("test-signing-secret", "unused@example.test"));
    expect(emailHashes).toHaveLength(2);
    expect(
      await queryAll(env.DB, "SELECT 1 FROM storage_deletion_outbox WHERE object_key = ?", [
        `headshots/${userId}/a.png`,
      ]),
    ).toHaveLength(1);
  });

  it("erases verified primary and secondary addresses from historical BCC reminders without current receipts", async () => {
    const email = "historical-reminder@example.test";
    const alias = "historical-alias@example.test";
    const remaining = "remaining-recipient@example.test";
    const userId = await insertUser(env.DB, email);
    await env.DB.prepare("UPDATE users SET email_verified_at=? WHERE id=?").bind(nowIso(), userId).run();
    await env.DB.prepare(
      "INSERT INTO user_emails (id,user_id,email,normalized_email,verified_at,created_at) VALUES (?,?,?,?,?,?)",
    )
      .bind(crypto.randomUUID(), userId, alias, alias, nowIso(), nowIso())
      .run();
    const ids: string[] = [];
    for (const status of ["cancelled", "sent", "queued"]) {
      const id = await queueEmail(env.DB, {
        templateKey: "meeting-starting-soon",
        recipientEmail: "noreply@example.test",
        messageType: "transactional",
        data: { __bccRecipients: status === "queued" ? [remaining] : [email, alias, remaining] },
      });
      ids.push(id);
      await env.DB.prepare("UPDATE email_outbox SET status=? WHERE id=?").bind(status, id).run();
    }
    const deletion = await preview(userId);
    expect(deletion.deletable).toBe(true);
    expect((await request(`/api/v1/users/${userId}?revision=${deletion.revision}`, "DELETE")).status).toBe(200);
    expect(await accountExists(userId)).toBe(false);
    const rows = await queryAll<{ id: string; payload_json: string; status: string }>(
      env.DB,
      "SELECT id,payload_json,status FROM email_outbox WHERE template_key='meeting-starting-soon'",
    );
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(JSON.parse(row.payload_json).__bccRecipients).toEqual([remaining]);
    expect(ids.map((id) => rows.find((row) => row.id === id)?.status)).toEqual(["cancelled", "sent", "queued"]);
  });

  it("deletes a withdrawn proposal, a cancelled registration, and ended group history with the account", async () => {
    const { userId, identityId, memberId } = await insertOrgRepresentative(env.DB, { email: "speaker@example.test" });
    const proposalId = crypto.randomUUID();
    const at = nowIso();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO session_proposals (id, event_id, proposer_user_id, status, proposal_type, title, abstract,
           manage_link_secret, submitted_at, updated_at, withdrawn_at)
         VALUES (?, ?, ?, 'withdrawn', 'talk', 'Withdrawn talk', 'Abstract', ?, ?, ?, ?)`,
      ).bind(proposalId, eventId, userId, crypto.randomUUID(), at, at, at),
      env.DB.prepare(
        `INSERT INTO proposal_speakers (id, proposal_id, user_id, role, status, manage_link_secret, created_at)
         VALUES (?, ?, ?, 'speaker', 'confirmed', ?, ?)`,
      ).bind(crypto.randomUUID(), proposalId, userId, crypto.randomUUID(), at),
      env.DB.prepare(
        `INSERT INTO registrations (id, event_id, user_id, status, source_type, manage_link_secret, cancelled_at, created_at, updated_at)
         VALUES (?, ?, ?, 'cancelled', 'test', ?, ?, ?, ?)`,
      ).bind(crypto.randomUUID(), eventId, userId, crypto.randomUUID(), at, at, at),
    ]);
    await insertGroupSeat("account-deletion", { publicRoster: false }, { userId, memberId, identityId });
    await env.DB.prepare("UPDATE group_memberships SET left_at = ? WHERE user_id = ?")
      .bind(new Date(Date.now() + 1000).toISOString(), userId)
      .run();

    const deletion = await preview(userId);
    expect(deletion.blockers).toEqual([]);
    expect(deletion.removes.map((item) => item.kind)).toEqual(
      expect.arrayContaining(["identity", "registration", "proposal", "group_history"]),
    );
    // The proposal's speaker row is part of the proposal, not a second one.
    expect(deletion.removes).toContainEqual({ kind: "proposal", count: 1 });

    const response = await request(`/api/v1/users/${userId}?revision=${deletion.revision}`, "DELETE");
    expect(response.status).toBe(200);
    expect(await accountExists(userId)).toBe(false);
    expect(await queryAll(env.DB, "SELECT 1 FROM session_proposals WHERE id = ?", [proposalId])).toEqual([]);
    expect(await queryAll(env.DB, "SELECT 1 FROM group_membership_erasures")).toEqual([]);
  });

  /** A canceled registration whose priced ticket had a payment page opened, expiring at `expiresAt`. */
  async function insertCanceledTicketCheckout(email: string, expiresAt: string) {
    const userId = await insertUser(env.DB, email);
    const registrationId = crypto.randomUUID();
    const ticketTypeId = crypto.randomUUID();
    const ticketId = crypto.randomUUID();
    const at = nowIso();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO registrations (id, event_id, user_id, status, source_type, manage_link_secret, cancelled_at, created_at, updated_at)
         VALUES (?, ?, ?, 'cancelled', 'test', ?, ?, ?, ?)`,
      ).bind(registrationId, eventId, userId, crypto.randomUUID(), at, at, at),
      env.DB.prepare(
        `INSERT INTO event_ticket_types (id, event_id, ticket_key, name, created_at, updated_at)
         VALUES (?, ?, ?, 'Attendee', ?, ?)`,
      ).bind(ticketTypeId, eventId, `attendee-${ticketTypeId}`, at, at),
    ]);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO registration_tickets (id, registration_id, event_id, ticket_type_id, assignment_source,
           amount, currency, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'decided', 1000, 'eur', 'canceled', ?, ?)`,
      ).bind(ticketId, registrationId, eventId, ticketTypeId, at, at),
      env.DB.prepare(
        `INSERT INTO registration_ticket_checkouts (id, ticket_id, created_at, expires_at)
         VALUES (?, ?, ?, ?)`,
      ).bind(crypto.randomUUID(), ticketId, at, expiresAt),
    ]);
    return { userId, ticketId };
  }

  async function expectTicketKeepsAccount(userId: string, ticketId: string) {
    const deletion = await preview(userId);
    expect(deletion.deletable).toBe(false);
    expect(deletion.blockers).toContainEqual({ kind: "ticket_payment", count: 1 });
    expect((await request(`/api/v1/users/${userId}?revision=${deletion.revision}`, "DELETE")).status).toBe(409);
    expect(await accountExists(userId)).toBe(true);
    expect(await queryAll(env.DB, "SELECT id FROM registration_tickets WHERE id = ?", [ticketId])).toHaveLength(1);
  }

  it("keeps a canceled account's ticket history while an asynchronous payment may settle", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const { userId, ticketId } = await insertCanceledTicketCheckout("processing-payment@example.test", past);
    await env.DB.prepare(
      `INSERT INTO registration_ticket_payment_events (provider_event_id, ticket_id, event_type, outcome, created_at)
       VALUES (?, ?, 'checkout.session.completed', 'processing', ?)`,
    )
      .bind(`evt_${crypto.randomUUID()}`, ticketId, nowIso())
      .run();

    await expectTicketKeepsAccount(userId, ticketId);
  });

  it("keeps a canceled account's ticket while its payment page is still open", async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const { userId, ticketId } = await insertCanceledTicketCheckout("open-checkout@example.test", future);

    await expectTicketKeepsAccount(userId, ticketId);
  });

  it("deletes a canceled ticket whose payment page expired unpaid with the account", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const { userId, ticketId } = await insertCanceledTicketCheckout("expired-checkout@example.test", past);

    const deletion = await preview(userId);
    expect(deletion.blockers).toEqual([]);
    expect((await request(`/api/v1/users/${userId}?revision=${deletion.revision}`, "DELETE")).status).toBe(200);
    expect(await accountExists(userId)).toBe(false);
    expect(await queryAll(env.DB, "SELECT id FROM registration_tickets WHERE id = ?", [ticketId])).toEqual([]);
  });

  it("keeps an account that other records depend on", async () => {
    const userId = await insertUser(env.DB, "staff@example.test");
    await env.DB.prepare(
      "INSERT INTO permission_grants (id, user_id, permission, granted_by_user_id, created_at) VALUES (?, ?, 'users:read', ?, ?)",
    )
      .bind(crypto.randomUUID(), userId, admin.id, nowIso())
      .run();

    const deletion = await preview(userId);
    expect(deletion.deletable).toBe(false);
    expect(deletion.blockers).toEqual([{ kind: "staff_access", count: 1 }]);
    const response = await request(`/api/v1/users/${userId}?revision=${deletion.revision}`, "DELETE");
    expect(response.status).toBe(409);
    expect(await accountExists(userId)).toBe(true);
  });

  it("refuses a delete when the account changed after it was reviewed", async () => {
    const userId = await insertUser(env.DB, "changed@example.test");
    const deletion = await preview(userId);
    await env.DB.prepare(
      "INSERT INTO user_emails (id, user_id, email, normalized_email, created_at) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(crypto.randomUUID(), userId, "late@example.test", "late@example.test", nowIso())
      .run();

    const response = await request(`/api/v1/users/${userId}?revision=${deletion.revision}`, "DELETE");
    expect(response.status).toBe(409);
    expect(await accountExists(userId)).toBe(true);
  });

  it("rolls back when a record that keeps the account appears during the delete", async () => {
    const userId = await insertUser(env.DB, "race@example.test");
    const { preview: reviewed } = await readAccountDeletion(env.DB, userId);
    const gate = gateNextBatch(env.DB, 1);
    const pending = deleteAccount(gate.db, admin, userId, reviewed.revision, "test-signing-secret");
    await gate.reached;
    await env.DB.prepare(
      "INSERT INTO permission_grants (id, user_id, permission, granted_by_user_id, created_at) VALUES (?, ?, 'users:read', ?, ?)",
    )
      .bind(crypto.randomUUID(), userId, admin.id, nowIso())
      .run();
    gate.release();

    await expect(pending).rejects.toMatchObject({ status: 409 });
    expect(await accountExists(userId)).toBe(true);
    expect(await queryAll(env.DB, "SELECT 1 FROM audit_log WHERE action = 'user_deleted'")).toEqual([]);
  });

  it("rolls back when an address is added during the delete", async () => {
    const userId = await insertUser(env.DB, "late-address@example.test");
    const { preview: reviewed } = await readAccountDeletion(env.DB, userId);
    const gate = gateNextBatch(env.DB, 1);
    const pending = deleteAccount(gate.db, admin, userId, reviewed.revision, "test-signing-secret");
    await gate.reached;
    await env.DB.prepare(
      "INSERT INTO user_emails (id, user_id, email, normalized_email, created_at) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(crypto.randomUUID(), userId, "unreviewed@example.test", "unreviewed@example.test", nowIso())
      .run();
    gate.release();

    await expect(pending).rejects.toMatchObject({ status: 409 });
    expect(await accountExists(userId)).toBe(true);
  });

  it("rolls back when a promotion image is replaced during the delete", async () => {
    const userId = await insertUser(env.DB, "replaced-render@example.test");
    const insertRender = (id: string) => {
      const at = nowIso();
      return env.DB.prepare(
        `INSERT INTO event_promotion_renders(id,event_id,user_id,revision,format,origin,cache_key,status,next_attempt_at,created_at,updated_at)
         VALUES (?, ?, ?, 1, 'square', 'test', ?, 'rendered', ?, ?, ?)`,
      ).bind(id, eventId, userId, crypto.randomUUID(), at, at, at);
    };
    const original = crypto.randomUUID();
    await insertRender(original).run();
    const { preview: reviewed } = await readAccountDeletion(env.DB, userId);
    const gate = gateNextBatch(env.DB, 1);
    const pending = deleteAccount(gate.db, admin, userId, reviewed.revision, "test-signing-secret");
    await gate.reached;
    await env.DB.batch([
      insertRender(crypto.randomUUID()),
      env.DB.prepare("DELETE FROM event_promotion_renders WHERE id = ?").bind(original),
    ]);
    gate.release();

    await expect(pending).rejects.toMatchObject({ status: 409 });
    expect(await accountExists(userId)).toBe(true);
  });

  it("refuses a reviewed delete after a promotion image was regenerated", async () => {
    const userId = await insertUser(env.DB, "regenerated@example.test");
    const at = nowIso();
    const renderId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO event_promotion_renders(id,event_id,user_id,revision,format,origin,cache_key,status,next_attempt_at,created_at,updated_at)
       VALUES (?, ?, ?, 1, 'square', 'test', ?, 'rendered', ?, ?, ?)`,
    )
      .bind(renderId, eventId, userId, crypto.randomUUID(), at, at, at)
      .run();
    const deletion = await preview(userId);
    await env.DB.prepare("UPDATE event_promotion_renders SET cache_key = ? WHERE id = ?")
      .bind(crypto.randomUUID(), renderId)
      .run();

    const response = await request(`/api/v1/users/${userId}?revision=${deletion.revision}`, "DELETE");
    expect(response.status).toBe(409);
    expect(await accountExists(userId)).toBe(true);
  });

  it("keeps an account while a promotion image for it is being created", async () => {
    const userId = await insertUser(env.DB, "rendering@example.test");
    const at = nowIso();
    await env.DB.prepare(
      `INSERT INTO event_promotion_renders(id,event_id,user_id,revision,format,origin,cache_key,status,next_attempt_at,
         processing_token,lease_expires_at,created_at,updated_at)
       VALUES (?, ?, ?, 1, 'square', 'test', ?, 'rendering', ?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        eventId,
        userId,
        crypto.randomUUID(),
        at,
        crypto.randomUUID(),
        new Date(Date.now() + 60_000).toISOString(),
        at,
        at,
      )
      .run();

    const deletion = await preview(userId);
    expect(deletion.blockers).toEqual([{ kind: "promotion_render", count: 1 }]);
  });

  it("removes current and former addresses from earlier audit details about the account", async () => {
    const userId = await insertUser(env.DB, "audited@example.test");
    await env.DB.prepare("UPDATE users SET email = 'Audited@Example.test' WHERE id = ?").bind(userId).run();
    await env.DB.prepare(
      `INSERT INTO audit_log (id, actor_type, actor_id, action, entity_type, entity_id, details_json, created_at)
       VALUES (?, 'admin', ?, 'user_updated', 'user', ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        admin.id,
        userId,
        JSON.stringify({ from: "Audited@Example.test", to: "audited@example.test" }),
        nowIso(),
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO audit_log (id, actor_type, actor_id, action, entity_type, entity_id, details_json, created_at)
       VALUES (?, 'admin', ?, 'user_email_removed', 'user', ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        admin.id,
        userId,
        JSON.stringify({ email: "former@example.test", note: "Asked billing@example.test about invoice 481" }),
        nowIso(),
      )
      .run();

    const deletion = await preview(userId);
    const response = await request(`/api/v1/users/${userId}?revision=${deletion.revision}`, "DELETE");
    expect(response.status).toBe(200);
    const [earlier] = await queryAll<{ details_json: string }>(
      env.DB,
      "SELECT details_json FROM audit_log WHERE action = 'user_updated' AND entity_id = ?",
      [userId],
    );
    expect(JSON.parse(earlier.details_json)).toEqual({ from: "[deleted address]", to: "[deleted address]" });
    const [removed] = await queryAll<{ details_json: string }>(
      env.DB,
      "SELECT details_json FROM audit_log WHERE action = 'user_email_removed' AND entity_id = ?",
      [userId],
    );
    // A note that mentions another address keeps its text.
    expect(JSON.parse(removed.details_json)).toEqual({
      email: "[deleted address]",
      note: "Asked billing@example.test about invoice 481",
    });
  });

  it("refuses to delete the signed-in account", async () => {
    const deletion = await preview(admin.id);
    const response = await request(`/api/v1/users/${admin.id}?revision=${deletion.revision}`, "DELETE");
    expect(response.status).toBe(403);
  });
});
