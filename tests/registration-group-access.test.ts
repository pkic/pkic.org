import { env } from "cloudflare:workers";
import ICAL from "ical.js";
import { getEventBySlug } from "../functions/_lib/services/events";
import { prepareRegistrationConfirmedEmail } from "../functions/_lib/services/registrations/status-notifications";
import { beforeEach, describe, expect, it } from "vitest";
import { registrationCreateSchema, registrationSubmissionResponseSchema } from "../assets/shared/schemas/registration";
import { createGroup, joinGroup } from "../functions/_lib/services/groups";
import { grantResourceToGroup } from "../functions/_lib/services/resource-grants";
import { nowIso } from "../functions/_lib/utils/time";
import { callApi } from "./helpers/app";
import { createMemberSession } from "./helpers/auth";
import type { DatabaseLike } from "../functions/_lib/types";
import { mutateBeforeMatchingQuery } from "./helpers/database-races";
import { createTestRateLimiter, deliveredEmailPayload, seedEventAndAdmin } from "./helpers/context";
import { insertOrgRepresentative } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";
import { fixtureDate } from "./helpers/fixture-calendar";

async function fixture(delegated = false) {
  const { eventId, admin } = await seedEventAndAdmin(env.DB);
  const create = (name: string) =>
    createGroup(env.DB, admin, {
      typeKey: "working_group",
      name,
      visibility: "authenticated",
      eligibilityMode: "open",
    });
  const owner = await create("Registration owner");
  const group = delegated ? await create("Registration delegate") : owner;
  const email = `group-attendee-${crypto.randomUUID()}@example.test`;
  const member = await insertOrgRepresentative(env.DB, {
    category: "A",
    email,
  });
  await env.DB.prepare("UPDATE users SET first_name='Test', last_name='Attendee' WHERE id=?").bind(member.userId).run();
  await joinGroup(env.DB, group.id, {
    actorUserId: member.userId,
    targetUserId: member.userId,
    selection: { mode: "all_eligible", confirmed: true },
    source: "self_service",
    allowManaged: false,
  });
  await env.DB.prepare("UPDATE events SET owner_group_id=?, registration_mode='required' WHERE id=?")
    .bind(owner.id, eventId)
    .run();
  await env.DB.prepare(
    `INSERT INTO event_days(id,event_id,day_date,created_at,updated_at) VALUES(?,?,'${fixtureDate("2026-12-01")}',?,?)`,
  )
    .bind(crypto.randomUUID(), eventId, nowIso(), nowIso())
    .run();
  if (delegated)
    await grantResourceToGroup(env.DB, admin, owner.id, "event", eventId, {
      granteeGroupId: group.id,
      capability: "register",
    });
  const token = await createMemberSession(env.DB, member.userId, crypto.randomUUID());
  const body = registrationCreateSchema.parse({
    identityId: member.identityId,
    email,
    dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "virtual" }],
    consents: [
      { termKey: "privacy-policy", version: "v1" },
      { termKey: "code-of-conduct", version: "v1" },
    ],
  });
  const submit = (payload: unknown = body, authenticated = true, database: DatabaseLike = env.DB) =>
    callApi(
      {
        ...env,
        DB: database,
        EMAIL_RATE_LIMITER: createTestRateLimiter(20),
        IP_RATE_LIMITER: createTestRateLimiter(20),
      },
      "/api/v1/events/pqc-2026/registrations",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authenticated ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(payload),
      },
    );
  return { eventId, groupId: group.id, userId: member.userId, body, submit };
}

beforeEach(resetDb);

describe("group access through the canonical registration route", () => {
  it.each([false, true])("registers a signed-in member using live group access (delegated: %s)", async (delegated) => {
    const f = await fixture(delegated);
    const response = await f.submit();
    expect(response.status, await response.clone().text()).toBe(200);
    const result = registrationSubmissionResponseSchema.parse(await response.json());
    expect(result.status).toBe("registered");
    expect(
      await env.DB.prepare("SELECT user_id, registration_group_id FROM registrations WHERE id=?")
        .bind(result.registrationId)
        .first(),
    ).toEqual({ user_id: f.userId, registration_group_id: f.groupId });
  });

  it.each(["submission", "confirmation"])("preserves sign-in-free calendar access after %s", async (producer) => {
    const f = await fixture();
    // The token management page is a public event's; an event without public pages manages in the portal.
    await env.DB.prepare("UPDATE events SET visibility = 'public' WHERE id = ?").bind(f.eventId).run();
    const response = await f.submit();
    expect(response.status, await response.clone().text()).toBe(200);
    const result = registrationSubmissionResponseSchema.parse(await response.json());
    let outboxId: string;
    if (producer === "confirmation") {
      const prepared = await prepareRegistrationConfirmedEmail(env.DB, {
        event: await getEventBySlug(env.DB, "pqc-2026"),
        registrationId: result.registrationId,
        appBaseUrl: "https://app.test",
      });
      await env.DB.batch([prepared.statement]);
      outboxId = prepared.outboxId;
    } else {
      outboxId = (await env.DB.prepare(
        "SELECT id FROM email_outbox WHERE recipient_user_id=? AND template_key='registration_confirmed'",
      )
        .bind(f.userId)
        .first<string>("id"))!;
    }
    const stored = await env.DB.prepare("SELECT payload_json FROM email_outbox WHERE id=?")
      .bind(outboxId)
      .first<string>("payload_json");
    const payload = await deliveredEmailPayload<{
      manageUrl: string;
      __calendarInvite: { icsFiles: { content: string }[] };
    }>(env.DB, env, stored!);
    const entries = new ICAL.Component(ICAL.parse(payload.__calendarInvite.icsFiles[0]!.content)).getAllSubcomponents(
      "vevent",
    );
    expect(entries).toHaveLength(1);
    expect(new URL(payload.manageUrl).searchParams.get("token")).toBeTruthy();
    expect(new URL(payload.manageUrl).pathname).toContain("/register/manage/");
    expect(entries[0]!.getFirstPropertyValue("url")).toBe("https://app.test/portal/#/events/pqc-2026/virtual");
    expect(String(entries[0]!.getFirstPropertyValue("description"))).toContain(payload.manageUrl);
    const access = await callApi(
      env,
      `/api/v1/registrations/access/${encodeURIComponent(new URL(payload.manageUrl).searchParams.get("token")!)}`,
    );
    expect(access.status, await access.clone().text()).toBe(200);
  });

  it("keeps open registration independent of group membership", async () => {
    const f = await fixture();
    await env.DB.prepare("UPDATE events SET registration_mode='public' WHERE id=?").bind(f.eventId).run();
    const response = await f.submit();
    expect(response.status, await response.clone().text()).toBe(200);
    const result = registrationSubmissionResponseSchema.parse(await response.json());
    expect(
      await env.DB.prepare("SELECT registration_group_id FROM registrations WHERE id=?")
        .bind(result.registrationId)
        .first("registration_group_id"),
    ).toBeNull();
  });

  it.each(["membership", "grant", "group"])("still requires an invitation after losing %s access", async (revoked) => {
    const f = await fixture(true);
    if (revoked === "membership")
      await env.DB.prepare("UPDATE group_memberships SET left_at=? WHERE group_id=? AND user_id=?")
        .bind(nowIso(), f.groupId, f.userId)
        .run();
    if (revoked === "grant")
      await env.DB.prepare("DELETE FROM event_group_grants WHERE event_id=? AND group_id=? AND capability='register'")
        .bind(f.eventId, f.groupId)
        .run();
    if (revoked === "group") await env.DB.prepare("UPDATE groups SET active=0 WHERE id=?").bind(f.groupId).run();
    const response = await f.submit();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: "EVENT_REGISTRATION_ACCESS_REQUIRED" },
    });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS total FROM registrations WHERE event_id=?")
        .bind(f.eventId)
        .first("total"),
    ).toBe(0);
  });

  it("rolls back registration and its effects if group access is revoked before commit", async () => {
    const f = await fixture(true);
    const racingDb = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("INSERT INTO registrations"),
      () =>
        env.DB.prepare("DELETE FROM event_group_grants WHERE event_id=? AND group_id=? AND capability='register'")
          .bind(f.eventId, f.groupId)
          .run(),
    );
    const response = await f.submit(f.body, true, racingDb);
    expect(response.status, await response.clone().text()).toBe(409);
    for (const table of ["registrations", "consent_acceptances", "email_outbox"]) {
      expect(
        await env.DB.prepare(`SELECT COUNT(*) AS total FROM ${table} WHERE event_id=?`).bind(f.eventId).first("total"),
      ).toBe(0);
    }
  });

  it("never authorizes an anonymous caller or a client-supplied group ID", async () => {
    const f = await fixture();
    const { identityId: _identityId, ...unselectedBody } = f.body;
    const anonymous = await f.submit(unselectedBody, false);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ error: { code: "AUTH_REQUIRED" } });
    expect((await f.submit({ ...f.body, registrationGroupId: f.groupId })).status).toBe(400);
    const otherAddress = await f.submit({ ...unselectedBody, email: "other-attendee@example.test" });
    expect(otherAddress.status).toBe(422);
    expect(await otherAddress.json()).toMatchObject({ error: { code: "REGISTRATION_SESSION_EMAIL_REQUIRED" } });
  });
});
