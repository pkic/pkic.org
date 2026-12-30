import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { callApi } from "./helpers/app";
import { createAdminSession, createMcpSession } from "./helpers/auth";
import { createMeetingInvitationFixture } from "./helpers/meeting-invitations";
import { insertUser } from "./helpers/membership";
import { ensureGroupMembershipCapacity } from "./helpers/group-leadership";
import { resetDb } from "./helpers/reset-db";
import { gateMatchingBatch } from "./helpers/d1-batch-gate";
import { profileD1Flow } from "./helpers/d1-flow-profile";
import type { AuthAdmin } from "../functions/_lib/types";

const GROUP_ID = "20000000-0000-4000-8000-000000000003";
describe("bounded meeting invitation requests", () => {
  let admin: AuthAdmin, seriesId: string, occurrenceId: string, person: string, token: string, endpoint: string;
  beforeEach(async () => {
    await resetDb();
    ({ admin, seriesId, occurrenceId } = await createMeetingInvitationFixture());
    person = await insertUser(env.DB, "request-invitee@example.test");
    await ensureGroupMembershipCapacity(env.DB, GROUP_ID, person);
    token = await createAdminSession(env.DB, admin.id, crypto.randomUUID());
    endpoint = `/api/v1/groups/${GROUP_ID}/meetings/series/${seriesId}/occurrences/${occurrenceId}/invitations`;
  });
  const headers = (value: string) => ({ authorization: `Bearer ${value}`, "content-type": "application/json" });
  it.each([false, true])("uses two calls for chosen invitations and withdrawal (series: %s)", async (seriesWide) => {
    const response = await callApi(
      env,
      endpoint,
      { method: "POST", headers: headers(token), body: JSON.stringify({ userIds: [person], seriesWide }) },
      { maxRoundTrips: 2 },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const secret = await env.DB.prepare("SELECT link_secret FROM users WHERE id=?")
      .bind(person)
      .first<{ link_secret: string }>();
    expect(secret?.link_secret).toBeTruthy();
    const invitation = await env.DB.prepare("SELECT id,version FROM meeting_invitations WHERE user_id=?")
      .bind(person)
      .first<{ id: string; version: number }>();
    const withdrawal = await callApi(
      env,
      `${endpoint}/${invitation!.id}/withdrawal`,
      { method: "POST", headers: headers(token), body: JSON.stringify({ expectedVersion: invitation!.version }) },
      { maxRoundTrips: 2 },
    );
    expect(withdrawal.status, await withdrawal.clone().text()).toBe(200);
  });
  it.each([true, false])("preserves delegated scope ceilings (permitted: %s)", async (permitted) => {
    const delegated = await createMcpSession(
      env.DB,
      { id: admin.id, email: admin.email },
      crypto.randomUUID(),
      permitted ? ["groups:read", "groups:write"] : ["groups:read"],
    );
    const response = await callApi(
      env,
      endpoint,
      {
        method: "POST",
        headers: { ...headers(delegated), "x-pkic-machine-auth": "mcp" },
        body: JSON.stringify({ userIds: [person], seriesWide: true }),
      },
      { maxRoundTrips: 2 },
    );
    expect(response.status, await response.clone().text()).toBe(permitted ? 200 : 403);
  });
  it("composes recipient search with live authority in one call", async () => {
    const response = await callApi(
      env,
      `${endpoint}/candidates?q=request-invitee&limit=1`,
      { headers: headers(token) },
      { maxRoundTrips: 1 },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.text()).toContain("request-invitee@example.test");
  });
  it.each(["session", "manager", "membership", "initialization", "schedule"] as const)(
    "rolls back all work after a concurrent %s change",
    async (change) => {
      const gate = gateMatchingBatch(env.DB, "INSERT INTO event_resource_management_guards");
      const pending = callApi(
        { ...env, DB: gate.db },
        endpoint,
        { method: "POST", headers: headers(token), body: JSON.stringify({ userIds: [person], seriesWide: false }) },
        { maxRoundTrips: 2 },
      );
      await gate.reached;
      const now = new Date().toISOString();
      if (change === "session")
        await env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE user_id=?").bind(now, admin.id).run();
      if (change === "manager")
        await env.DB.prepare("UPDATE user_roles SET revoked_at=? WHERE user_id=?").bind(now, admin.id).run();
      if (change === "membership")
        await env.DB.prepare("UPDATE group_memberships SET left_at=? WHERE user_id=? AND group_id=?")
          .bind(now, person, GROUP_ID)
          .run();
      if (change === "initialization")
        await env.DB.prepare("UPDATE users SET link_secret='concurrent-initializer' WHERE id=?").bind(person).run();
      if (change === "schedule")
        await env.DB.prepare("UPDATE event_occurrences SET calendar_sequence=calendar_sequence+1 WHERE id=?")
          .bind(occurrenceId)
          .run();
      gate.release();
      const response = await pending;
      expect(response.status, await response.clone().text()).toBe(409);
      expect(await env.DB.prepare("SELECT count(*) AS count FROM meeting_invitations").first("count")).toBe(0);
      expect(
        await env.DB.prepare(
          "SELECT count(*) AS count FROM email_outbox WHERE template_key='meeting-participant-invitation'",
        ).first("count"),
      ).toBe(0);
      expect(await env.DB.prepare("SELECT link_secret FROM users WHERE id=?").bind(person).first("link_secret")).toBe(
        change === "initialization" ? "concurrent-initializer" : null,
      );
    },
  );
  it("refuses oversized calendar batches before committing invitations or secrets", async () => {
    const people = [person];
    for (let index = 1; index < 5; index++) {
      const id = await insertUser(env.DB, `large-calendar-${index}@example.test`);
      await ensureGroupMembershipCapacity(env.DB, GROUP_ID, id);
      people.push(id);
    }
    const anchor = await env.DB.prepare("SELECT starts_at FROM event_occurrences WHERE id=?")
      .bind(occurrenceId)
      .first<string>("starts_at");
    const now = new Date().toISOString();
    const dates = Array.from({ length: 598 }, (_, index) => ({
      id: crypto.randomUUID(),
      starts: new Date(Date.parse(anchor!) + (index + 1) * 60_000).toISOString(),
      ends: new Date(Date.parse(anchor!) + (index + 61) * 60_000).toISOString(),
    }));
    await env.DB.prepare(`INSERT INTO event_occurrences(id,series_id,starts_at,ends_at,recurrence_id,status,location_override,created_at,updated_at)
      SELECT json_extract(value,'$.id'),?,json_extract(value,'$.starts'),json_extract(value,'$.ends'),json_extract(value,'$.starts'),'scheduled',?,?,? FROM json_each(?)`)
      .bind(seriesId, "Meeting room " + "x".repeat(480), now, now, JSON.stringify(dates))
      .run();
    const response = await callApi(
      env,
      endpoint,
      { method: "POST", headers: headers(token), body: JSON.stringify({ userIds: people, seriesWide: true }) },
      { maxRoundTrips: 2 },
    );
    expect(response.status, await response.clone().text()).toBe(422);
    expect(await response.text()).toContain("MEETING_INVITATIONS_TOO_LARGE");
    expect(await env.DB.prepare("SELECT count(*) AS count FROM meeting_invitations").first("count")).toBe(0);
    expect(
      await env.DB.prepare("SELECT link_secret FROM users WHERE id=?").bind(person).first("link_secret"),
    ).toBeNull();
  });
  it("bounds one maximum-selection request and response payload", async () => {
    const people = [person];
    for (let index = 1; index < 50; index++) {
      const id = await insertUser(env.DB, `batch-${index}@example.test`);
      await ensureGroupMembershipCapacity(env.DB, GROUP_ID, id);
      people.push(id);
    }
    const profile = profileD1Flow(env.DB, { measurePayloadBytes: true });
    const response = await callApi(
      { ...env, DB: profile.db },
      endpoint,
      { method: "POST", headers: headers(token), body: JSON.stringify({ userIds: people, seriesWide: true }) },
      { maxRoundTrips: 2 },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const measured = profile.summary();
    expect(measured.roundTrips).toBe(2);
    expect(measured.queries.reduce((n, q) => n + (q.requestBytes ?? 0), 0)).toBeLessThan(1_000_000);
    expect(measured.queries.reduce((n, q) => n + (q.resultBytes ?? 0), 0)).toBeLessThan(250_000);
  });
});
