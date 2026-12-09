import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import { callApi } from "./helpers/app";
import { createAdminSession, createMemberSession } from "./helpers/auth";
import { queryAll, seedEventAndAdmin } from "./helpers/context";
import { insertIndividualMember, insertOrgRepresentative } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";

const AT = "2020-01-01T00:00:00.000Z";

async function register(eventId: string, userId: string) {
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO registrations (id, event_id, user_id, status, source_type, source_ref, custom_answers_json,
         manage_link_secret, created_at, updated_at)
       VALUES (?, ?, ?, 'registered', 'direct', 'sensitive-source', '{"diet":"vegan"}', ?, ?, ?)`,
    ).bind(id, eventId, userId, `manage-${id}`, AT, AT),
    env.DB.prepare(
      `INSERT INTO consent_acceptances (id, registration_id, proposal_id, event_id, user_id, audience_type,
         term_key, term_version, accepted_at, ip_hash, user_agent_hash)
       VALUES (?, ?, NULL, ?, ?, 'attendee', 'privacy-policy', 'v1', ?, 'iphash', 'uahash')`,
    ).bind(crypto.randomUUID(), id, eventId, userId, AT),
  ]);
}

/** Everything the job once cleared, and the publication it requested for that. */
const stored = async () => ({
  registrations: await queryAll(env.DB, "SELECT * FROM registrations ORDER BY id"),
  consents: await queryAll(env.DB, "SELECT * FROM consent_acceptances ORDER BY id"),
  users: await queryAll(env.DB, "SELECT * FROM users ORDER BY id"),
  identities: await queryAll(env.DB, "SELECT * FROM identities ORDER BY id"),
  titles: await queryAll(env.DB, "SELECT * FROM individual_job_titles ORDER BY user_id"),
  reviews: await queryAll(env.DB, "SELECT * FROM affiliation_reviews ORDER BY id"),
  publications: await queryAll(env.DB, "SELECT * FROM site_publication_requests ORDER BY sequence"),
});

describe("retention on hold", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("keeps every registration and account when an event's period has ended", async () => {
    const { eventId, admin } = await seedEventAndAdmin(env.DB);
    const laterEventId = crypto.randomUUID();
    const member = await insertIndividualMember(env.DB, "H6", "retention-member@example.test");
    const attendee = await insertOrgRepresentative(env.DB, { email: "retention-attendee@example.test" });
    await env.DB.batch([
      env.DB.prepare("UPDATE events SET starts_at = ?, ends_at = '2020-01-02T00:00:00.000Z' WHERE id = ?").bind(
        AT,
        eventId,
      ),
      env.DB.prepare(
        `INSERT INTO events (id, slug, name, timezone, starts_at, ends_at, registration_mode, invite_limit_attendee,
           settings_json, created_at, updated_at)
         VALUES (?, 'later-event', 'Later Event', 'UTC', '2099-01-01', '2099-01-02', 'invite_or_open', 5, '{}', ?, ?)`,
      ).bind(laterEventId, AT, AT),
      ...[eventId, laterEventId].map((id) =>
        env.DB.prepare(
          "INSERT INTO retention_policies (event_id, user_retention_days, updated_at) VALUES (?, 30, ?)",
        ).bind(id, AT),
      ),
      env.DB.prepare(
        `UPDATE users SET first_name = 'Kept', last_name = 'Person', preferred_name = 'Keep', data_json = '{"x":1}'`,
      ),
      env.DB.prepare(
        "UPDATE identities SET job_title = IIF(organization_id IS NULL, NULL, 'Kept title'), biography = 'Kept biography', links_json = '[]'",
      ),
      env.DB.prepare(
        "INSERT INTO individual_job_titles (user_id, job_title, created_at, updated_at) VALUES (?, 'Kept role', ?, ?)",
      ).bind(attendee.userId, AT, AT),
      env.DB.prepare(
        `INSERT INTO affiliation_reviews (id, user_id, organization_name, normalized_name, job_title, group_key,
           source_type, source_id, created_at)
         VALUES ('kept-review', ?1, 'Unmatched Co', 'unmatched co', 'Role', 'unmatched', 'user_profile', ?1, ?2)`,
      ).bind(attendee.userId, AT),
    ]);
    for (const userId of [admin.id, member.userId, attendee.userId]) await register(eventId, userId);
    await register(laterEventId, attendee.userId);
    const staffToken = await createAdminSession(env.DB, admin.id, "retention-staff");
    const headers = { authorization: `Bearer ${staffToken}`, "content-type": "application/json" };
    const before = await stored();

    const run = await callApi(env, "/api/v1/scheduler/jobs/retention/runs", { method: "POST", headers, body: "{}" });
    expect(run.status).toBe(200);
    await expect(run.json()).resolves.toMatchObject({ jobKey: "retention", status: "succeeded" });

    expect(await stored()).toEqual(before);
    // Staff and a member can still sign in, and the event is listed as on hold.
    await expect(createMemberSession(env.DB, member.userId, "retention-member")).resolves.toBeTruthy();
    const due = await callApi(env, "/api/v1/retention/due", { headers });
    expect(due.status).toBe(200);
    await expect(due.json()).resolves.toMatchObject({
      items: [{ subtitle: "3 registrations", statusLabel: "Cleanup on hold" }],
      page: { total: 1 },
    });
  });

  it("offers no way to start a retention run by hand", async () => {
    const { admin } = await seedEventAndAdmin(env.DB);
    const token = await createAdminSession(env.DB, admin.id, "retention-run");
    const response = await callApi(env, "/api/v1/retention/runs", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "execute" }),
    });
    expect(response.status).toBe(404);
  });
});
