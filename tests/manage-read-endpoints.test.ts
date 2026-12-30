import { ADMINISTRATOR_FIXTURE_USER_SQL } from "./helpers/administrator";
import { describe, expect, it, beforeEach } from "vitest";
import { resetDb } from "./helpers/reset-db";
import { env } from "cloudflare:workers";
import { queryAll, seedEventAndAdmin } from "./helpers/context";
import { createAdminSession } from "./helpers/auth";
import { issueDatabaseCapability } from "../functions/_lib/services/capability-links";
import app from "./helpers/app";

const signingSecret = "test-signing-secret";
const absentUserId = "00000000000000000000000000000000";

const retiredCapabilityRoutes = [
  { method: "GET", path: "/api/v1/registrations/manage/no-such-token" },
  { method: "GET", path: "/api/v1/proposals/manage/no-such-token" },
  { method: "PATCH", path: "/api/v1/proposals/manage/no-such-token" },
  { method: "POST", path: "/api/v1/proposals/manage/no-such-token/speakers" },
  { method: "POST", path: "/api/v1/proposals/manage/no-such-token/speakers/remind" },
  { method: "PATCH", path: `/api/v1/proposals/manage/no-such-token/speakers/${absentUserId}` },
  { method: "DELETE", path: `/api/v1/proposals/manage/no-such-token/speakers/${absentUserId}` },
  { method: "GET", path: `/api/v1/proposals/manage/no-such-token/speakers/${absentUserId}/headshot` },
  { method: "PUT", path: `/api/v1/proposals/manage/no-such-token/speakers/${absentUserId}/headshot` },
  { method: "DELETE", path: `/api/v1/proposals/manage/no-such-token/speakers/${absentUserId}/headshot` },
  { method: "GET", path: "/api/v1/proposals/speaker/no-such-token" },
  { method: "POST", path: "/api/v1/proposals/speaker/no-such-token" },
  { method: "PATCH", path: "/api/v1/proposals/speaker/no-such-token" },
  { method: "GET", path: "/api/v1/proposals/speaker/no-such-token/headshot" },
  { method: "PUT", path: "/api/v1/proposals/speaker/no-such-token/headshot" },
  { method: "DELETE", path: "/api/v1/proposals/speaker/no-such-token/headshot" },
  { method: "PUT", path: "/api/v1/proposals/speaker/no-such-token/presentation" },
  { method: "GET", path: "/api/v1/proposals/speaker/no-such-token/presentation/download" },
  { method: "POST", path: "/api/v1/proposals/speaker/no-such-token/reminders" },
  {
    method: "GET",
    path: "/api/v1/proposals/access/no-such-token/speakers/reminders",
    expectedStatus: 405,
  },
  { method: "GET", path: "/api/v1/proposals/speakers/access/no-such-token/reminders" },
  { method: "GET", path: "/api/v1/proposals/speakers/access/no-such-token/presentation/download" },
] as const;

function callApp(request: Request): Promise<Response> {
  return app.fetch(request, env as any, { passThroughOnException: () => {}, waitUntil: () => {} } as any);
}

describe("manage read endpoints", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("does not retain the retired capability route operations", async () => {
    await seedEventAndAdmin(env.DB);
    const admin = (await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL))[0];
    const sessionToken = await createAdminSession(env.DB, admin.id, "retired-capability-route-test");

    for (const route of retiredCapabilityRoutes) {
      const response = await callApp(
        new Request(`https://app.test${route.path}`, {
          method: route.method,
          headers: { authorization: `Bearer ${sessionToken}` },
        }),
      );

      expect({ method: route.method, path: route.path, status: response.status }).toEqual({
        method: route.method,
        path: route.path,
        status: "expectedStatus" in route ? route.expectedStatus : 404,
      });
    }
  });

  it("returns proposal state for a valid manage token", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);

    const userId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    const linkSecret = "proposal-link-secret";

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
        VALUES ('${userId}', 'speaker@example.test', 'speaker@example.test', 'Sam', 'Taylor', datetime('now'), datetime('now'))
      `),
      env.DB.prepare(`
        INSERT INTO session_proposals (
          id, event_id, proposer_user_id, status, proposal_type, title, abstract,
          manage_link_secret, submitted_at, updated_at
        ) VALUES (
          '${proposalId}', '${eventId}', '${userId}', 'submitted', 'talk', 'Proposal title',
          'Proposal abstract text that is sufficiently long for test payload validation.',
          '${linkSecret}', datetime('now'), datetime('now')
        )
      `),
      env.DB.prepare(`
        INSERT INTO proposal_speakers (id, proposal_id, user_id, role, created_at)
        VALUES ('${crypto.randomUUID()}', '${proposalId}', '${userId}', 'proposer', datetime('now'))
      `),
    ]);
    const token = await issueDatabaseCapability({
      db: env.DB,
      signingSecret,
      purpose: "proposal_manage",
      resourceId: proposalId,
    });

    const response = await callApp(new Request(`https://app.test/api/v1/proposals/access/${token}`));

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      proposal: { id: string; manage_link_secret?: string };
      speakers: Array<{ email: string }>;
    };
    expect(payload.proposal.id).toBe(proposalId);
    expect(payload.proposal.manage_link_secret).toBeUndefined();
    expect(payload.speakers[0].email).toBe("speaker@example.test");
  });

  it("lets proposers update session type and presentation role without changing ownership", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);

    await env.DB.prepare("UPDATE events SET settings_json = ? WHERE id = ?")
      .bind(
        JSON.stringify({
          proposal: {
            sessionTypes: [
              { label: "talk", requiresPresentation: true },
              { label: "Ask Me Anything", requiresPresentation: false },
            ],
          },
        }),
        eventId,
      )
      .run();

    const userId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    const linkSecret = "proposal-update-link-secret";

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
        VALUES ('${userId}', 'panel-lead@example.test', 'panel-lead@example.test', 'Panel', 'Lead', datetime('now'), datetime('now'))
      `),
      env.DB.prepare(`
        INSERT INTO session_proposals (
          id, event_id, proposer_user_id, status, proposal_type, title, abstract,
          details_json, manage_link_secret, submitted_at, updated_at
        ) VALUES (
          '${proposalId}', '${eventId}', '${userId}', 'submitted', 'talk', 'Proposal title',
          'Proposal abstract text that is sufficiently long for test payload validation.',
          '{"existing":"preserved"}', '${linkSecret}', datetime('now'), datetime('now')
        )
      `),
      env.DB.prepare(`
        INSERT INTO proposal_speakers (id, proposal_id, user_id, role, status, created_at)
        VALUES ('${crypto.randomUUID()}', '${proposalId}', '${userId}', 'proposer', 'confirmed', datetime('now'))
      `),
    ]);
    const token = await issueDatabaseCapability({
      db: env.DB,
      signingSecret,
      purpose: "proposal_manage",
      resourceId: proposalId,
    });

    const updateResponse = await callApp(
      new Request(`https://app.test/api/v1/proposals/access/${token}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proposalType: "ask me anything" }),
      }),
    );
    expect(updateResponse.status).toBe(200);
    await expect(updateResponse.json()).resolves.toMatchObject({
      proposal: { proposal_type: "Ask Me Anything", details: { existing: "preserved" } },
    });

    const unsupportedType = await callApp(
      new Request(`https://app.test/api/v1/proposals/access/${token}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proposalType: "unconfigured session" }),
      }),
    );
    expect(unsupportedType.status).toBe(400);
    await expect(unsupportedType.json()).resolves.toMatchObject({ error: { code: "PROPOSAL_TYPE_NOT_ALLOWED" } });

    const emptyUpdate = await callApp(
      new Request(`https://app.test/api/v1/proposals/access/${token}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(emptyUpdate.status).toBe(400);

    const ambiguousWithdrawal = await callApp(
      new Request(`https://app.test/api/v1/proposals/access/${token}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "withdrawn", title: "Do not apply this title" }),
      }),
    );
    expect(ambiguousWithdrawal.status).toBe(400);

    const speakerResponse = await callApp(
      new Request(`https://app.test/api/v1/proposals/access/${token}/speakers/${userId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "moderator" }),
      }),
    );
    expect(speakerResponse.status).toBe(200);

    const rows = await queryAll<{ proposal_type: string; role: string }>(
      env.DB,
      `SELECT sp.proposal_type, ps.role
       FROM session_proposals sp
       JOIN proposal_speakers ps ON ps.proposal_id = sp.id
       WHERE sp.id = ? AND ps.user_id = ?`,
      [proposalId, userId],
    );
    expect(rows[0]).toEqual({ proposal_type: "Ask Me Anything", role: "moderator" });
  });
});
