import { eventFormsResponseSchema } from "../assets/shared/schemas/forms";
import { profileD1Flow } from "./helpers/d1-flow-profile";
import { getEventById } from "../functions/_lib/services/events";
import { getEventRegistrationConfiguration } from "../functions/_lib/services/events/registration-configuration";
import { grantAdministrator } from "./helpers/administrator";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { groupEventsListQuerySchema } from "../assets/shared/schemas/group-events";
import { getEventDetail } from "../functions/_lib/services/events/detail";
import {
  createGroupManagedEvent,
  listGroupManagedEventRegistrations,
  updateGroupManagedEventSettings,
} from "../functions/_lib/services/events/group-management";
import {
  replaceGroupManagedEventDays,
  replaceGroupManagedEventTerms,
} from "../functions/_lib/services/events/group-configuration";
import { replaceGroupEventRegistrationSettings } from "../functions/_lib/services/events/registration-settings";
import { getGroupEvent, listGroupEvents } from "../functions/_lib/services/events/group-read-model";
import { CONFIGURED_EVENT_DAY_ATTENDANCE_COUNTS_SQL } from "../functions/_lib/services/event-days";
import { attendanceOptionLabel, listEventDays } from "../functions/_lib/services/event-days";
import { groupEventDaysResponseSchema } from "../assets/shared/schemas/group-events";
import { getRegistrationById } from "../functions/_lib/services/registrations/queries";
import { buildRegistrationManageView } from "../functions/_lib/services/registrations/manage-view";
import {
  createManagedFormPlacement,
  getActiveFormForEvent,
  updateGroupFormPlacement,
  validateCustomAnswersForSubmission,
} from "../functions/_lib/services/forms";
import { replaceGroupEventForm } from "../functions/_lib/services/events/form-placement-mutations";
import { createGroup } from "../functions/_lib/services/groups";
import { grantResourceToGroup } from "../functions/_lib/services/resource-grants";
import type { DatabaseLike, StatementLike, UserBackedAuthAdmin } from "../functions/_lib/types";
import { callApi } from "./helpers/app";
import { createAdminSession } from "./helpers/auth";
import { mutateBeforeMatchingQuery, mutateBeforeNextBatch } from "./helpers/database-races";
import { insertUser } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";
import { seedPersona } from "./personas/seed";
import { fixtureDate } from "./helpers/fixture-calendar";

interface Fixture {
  administrator: UserBackedAuthAdmin;
  ownerGroupId: string;
  granteeGroupId: string;
  ownerLeader: UserBackedAuthAdmin;
  granteeLeader: UserBackedAuthAdmin;
  ownerLeaderToken: string;
  granteeLeaderToken: string;
}

async function userActor(label: string, role = "user"): Promise<UserBackedAuthAdmin> {
  const email = `${label}-${crypto.randomUUID()}@example.test`;
  const id = await insertUser(env.DB, email);
  const grants = role === "admin" ? await grantAdministrator(env.DB, id) : [];
  return { identityType: "user", id, email, grants };
}

async function createFixture(): Promise<Fixture> {
  const administrator = await userActor("group-event-administrator", "admin");
  const [ownerGroup, granteeGroup] = await Promise.all(
    ["owner", "grantee"].map((suffix) =>
      createGroup(env.DB, administrator, {
        typeKey: "working_group",
        name: `Event ${suffix} ${crypto.randomUUID()}`,
        visibility: "authenticated",
        eligibilityMode: "open",
      }),
    ),
  );
  // Two chairs, one per group. The assertions turn on what a chair may do in
  // their own group and may not do in the other, so both have to be real
  // chairs rather than administrators who could reach either.
  const ownerLeaderPersona = await seedPersona(env.DB, "groupLead", { groupId: ownerGroup.id });
  const granteeLeaderPersona = await seedPersona(env.DB, "groupLead", { groupId: granteeGroup.id });
  const ownerLeader: UserBackedAuthAdmin = {
    identityType: "user",
    id: ownerLeaderPersona.userId,
    email: ownerLeaderPersona.email,
    memberId: ownerLeaderPersona.capacities[0]!.memberId,
  };
  const granteeLeader: UserBackedAuthAdmin = {
    identityType: "user",
    id: granteeLeaderPersona.userId,
    email: granteeLeaderPersona.email,
    memberId: granteeLeaderPersona.capacities[0]!.memberId,
  };
  return {
    administrator,
    ownerGroupId: ownerGroup.id,
    granteeGroupId: granteeGroup.id,
    ownerLeader,
    granteeLeader,
    ownerLeaderToken: await createAdminSession(env.DB, ownerLeader.id, `owner-leader-${crypto.randomUUID()}`),
    granteeLeaderToken: await createAdminSession(env.DB, granteeLeader.id, `grantee-leader-${crypto.randomUUID()}`),
  };
}

function request(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  if (init.body) headers.set("content-type", "application/json");
  return callApi(env, path, { ...init, headers });
}

/** Runs a permitted placement move after registration settings read its current placement. */
function movePlacementAfterRead(db: DatabaseLike, mutation: () => Promise<unknown>): DatabaseLike {
  let moved = false;
  const wrap = (sql: string, statement: StatementLike) => {
    const wrapBound = (bound: StatementLike): StatementLike => ({
      bind(...values: unknown[]) {
        return wrapBound(bound.bind(...values));
      },
      async run<T = Record<string, unknown>>() {
        return bound.run<T>();
      },
      async all<T = Record<string, unknown>>() {
        const result = await bound.all<T>();
        if (!moved && sql.includes("ORDER BY placement.created_at ASC")) {
          moved = true;
          await mutation();
        }
        return result;
      },
      async first<T = Record<string, unknown>>(columnName?: string) {
        return bound.first<T>(columnName);
      },
    });
    return wrapBound(statement);
  };
  return {
    prepare: (sql: string) =>
      sql.includes("ORDER BY placement.created_at ASC") ? wrap(sql, db.prepare(sql)) : db.prepare(sql),
    batch: (statements) => db.batch(statements),
  };
}

async function createGroupEvent(fixture: Fixture): Promise<{ id: string; updatedAt: string }> {
  const response = await request(fixture.ownerLeaderToken, `/api/v1/groups/${fixture.ownerGroupId}/events`, {
    method: "POST",
    body: JSON.stringify({
      slug: `group-workshop-${crypto.randomUUID()}`,
      name: "Group workshop",
      timezone: "Europe/Amsterdam",
      startsAt: fixtureDate("2027-04-12T08:00:00.000Z"),
      endsAt: fixtureDate("2027-04-12T17:00:00.000Z"),
      profileKey: "workshop",
      registrationPolicy: "no_registration",
      inviteLimitAttendee: 5,
      city: "Amsterdam",
      country: "NL",
      links: ["https://example.test/register"],
    }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  const body = (await response.json()) as {
    event: {
      id: string;
      updatedAt: string;
      sourceMode: string;
      inviteLimitAttendee: number;
      city: string | null;
      country: string | null;
      capabilities: string[];
    };
  };
  expect(body.event).toMatchObject({
    sourceMode: "portal",
    inviteLimitAttendee: 5,
    city: "Amsterdam",
    country: "NL",
    meetingLocation: null,
  });
  expect(body.event.capabilities).not.toContain("register");
  return body.event;
}

beforeEach(resetDb);

describe("group event management routes", () => {
  it("sorts and pages Next using the date shown for events without a series", async () => {
    const fixture = await createFixture();
    const dates = [
      fixtureDate("2027-09-01T08:00:00.000Z"),
      fixtureDate("2027-02-01T08:00:00.000Z"),
      fixtureDate("2027-06-01T08:00:00.000Z"),
    ];
    for (const startsAt of dates) {
      const event = await createGroupEvent(fixture);
      await env.DB.prepare("UPDATE events SET starts_at = ?, ends_at = ? WHERE id = ?")
        .bind(startsAt, startsAt, event.id)
        .run();
    }
    for (const sort of ["next_occurrence_at", "-next_occurrence_at"]) {
      const actual: string[] = [];
      for (let offset = 0; offset < dates.length; offset++) {
        const response = await request(
          fixture.ownerLeaderToken,
          `/api/v1/groups/${fixture.ownerGroupId}/events?sort=${sort}&limit=1&offset=${offset}`,
        );
        expect(response.status).toBe(200);
        const body = (await response.json()) as { events: Array<{ startsAt: string }> };
        actual.push(body.events[0].startsAt);
      }
      expect(actual).toEqual(sort.startsWith("-") ? [...dates].sort().reverse() : [...dates].sort());
    }
  });

  it("splits upcoming and past at the requested instant, soonest and most recent first", async () => {
    const fixture = await createFixture();
    const now = "2026-06-01T12:00:00.000Z";
    const schedules: Array<{ name: string; startsAt: string | null; endsAt: string | null }> = [
      { name: "Long past", startsAt: "2025-01-10T08:00:00.000Z", endsAt: "2025-01-10T17:00:00.000Z" },
      { name: "Unscheduled", startsAt: null, endsAt: null },
      { name: "Later", startsAt: "2026-09-01T08:00:00.000Z", endsAt: "2026-09-01T17:00:00.000Z" },
      { name: "Recent", startsAt: "2026-05-20T08:00:00.000Z", endsAt: "2026-05-20T17:00:00.000Z" },
      { name: "In progress", startsAt: "2026-05-31T08:00:00.000Z", endsAt: "2026-06-02T17:00:00.000Z" },
      { name: "Soon", startsAt: "2026-06-10T08:00:00.000Z", endsAt: "2026-06-10T17:00:00.000Z" },
    ];
    for (const schedule of schedules) {
      const event = await createGroupEvent(fixture);
      await env.DB.prepare("UPDATE events SET name = ?, starts_at = ?, ends_at = ? WHERE id = ?")
        .bind(schedule.name, schedule.startsAt, schedule.endsAt, event.id)
        .run();
    }
    async function names(query: string): Promise<string[]> {
      const response = await request(
        fixture.ownerLeaderToken,
        `/api/v1/groups/${fixture.ownerGroupId}/events?collection=events&limit=20&${query}`,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const body = (await response.json()) as { events: Array<{ name: string }> };
      return body.events.map((event) => event.name);
    }
    const upcoming = ["In progress", "Soon", "Later", "Unscheduled"];
    const past = ["In progress", "Recent", "Long past"];

    // The server default follows the window; the explicit Next sort agrees.
    expect(await names(`from=${now}`)).toEqual(upcoming);
    expect(await names(`from=${now}&sort=next_occurrence_at`)).toEqual(upcoming);
    expect(await names(`to=${now}`)).toEqual(past);
    expect(await names(`to=${now}&sort=-next_occurrence_at`)).toEqual(past);
  });

  it("uses indexed D1 joins for event-day attendance counts", async () => {
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${CONFIGURED_EVENT_DAY_ATTENDANCE_COUNTS_SQL}`)
      .bind("event-id")
      .all<{ detail: string }>();
    const details = plan.results.map((row) => row.detail).join("\n");
    expect(details).toContain("idx_registrations_event_status_created");
    expect(details).toContain("USING COVERING INDEX registration_day_attendance_capacity_cover");
    expect(details).toContain("idx_event_days_event_sort");
    expect(details).not.toMatch(/SCAN (?:registrations|rda|day)\b/);
  });

  it("creates, updates, and lists attendees through the selected owner group", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);

    const update = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/settings`,
      {
        method: "PATCH",
        body: JSON.stringify({
          expectedUpdatedAt: created.updatedAt,
          inviteLimitAttendee: 0,
          city: "Rotterdam",
          links: ["https://example.test/register", "https://example.test/agenda"],
        }),
      },
    );
    expect(update.status, await update.clone().text()).toBe(200);
    expect(await update.json()).toMatchObject({
      event: {
        id: created.id,
        registrationPolicy: "no_registration",
        inviteLimitAttendee: 0,
        city: "Rotterdam",
        country: "NL",
        links: ["https://example.test/register", "https://example.test/agenda"],
      },
    });

    const auditBeforeStaleUpdate = await env.DB.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE entity_id = ?")
      .bind(created.id)
      .first<{ count: number }>();
    const staleUpdate = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/settings`,
      {
        method: "PATCH",
        body: JSON.stringify({ expectedUpdatedAt: created.updatedAt, name: "Stale overwrite" }),
      },
    );
    expect(staleUpdate.status, await staleUpdate.clone().text()).toBe(409);
    expect(await staleUpdate.json()).toMatchObject({ error: { code: "GROUP_EVENT_CHANGED" } });
    expect(await env.DB.prepare("SELECT name FROM events WHERE id = ?").bind(created.id).first()).toMatchObject({
      name: "Group workshop",
    });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE entity_id = ?")
        .bind(created.id)
        .first<{ count: number }>(),
    ).toEqual(auditBeforeStaleUpdate);

    const attendeeId = crypto.randomUUID();
    const attendeeUserId = await insertUser(env.DB, "group-event-attendee@example.test");
    await env.DB.prepare(
      `INSERT INTO registrations
           (id, event_id, user_id, status, source_type, manage_link_secret, created_at, updated_at)
         VALUES (?, ?, ?, 'registered', 'direct', ?, datetime('now'), datetime('now'))`,
    )
      .bind(attendeeId, created.id, attendeeUserId, `manage-${crypto.randomUUID()}`)
      .run();

    const attendees = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/registrations?q=group-event-attendee&limit=1`,
    );
    expect(attendees.status, await attendees.clone().text()).toBe(200);
    expect(await attendees.json()).toMatchObject({
      registrations: [{ id: attendeeId, user_email: "group-event-attendee@example.test" }],
      page: { limit: 1, total: 1, hasMore: false },
    });
  });

  it("lets the owning group correct a portal event website path and refuses invalid or mismatched paths", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    const path = `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/settings`;
    const stored = await env.DB.prepare("SELECT slug FROM events WHERE id = ?")
      .bind(created.id)
      .first<{ slug: string }>();
    const websitePath = `/events/2027/${stored!.slug}/`;
    const update = await request(fixture.ownerLeaderToken, path, {
      method: "PATCH",
      body: JSON.stringify({ expectedUpdatedAt: created.updatedAt, basePath: websitePath }),
    });
    expect(update.status, await update.clone().text()).toBe(200);
    const updated = (await update.json()) as { event: { basePath: string; updatedAt: string } };
    expect(updated.event.basePath).toBe(websitePath);
    expect(await env.DB.prepare("SELECT base_path FROM events WHERE id = ?").bind(created.id).first()).toEqual({
      base_path: websitePath,
    });

    for (const invalidPath of ["https://example.test/events/2027/", "/events/../admin/"]) {
      const invalid = await request(fixture.ownerLeaderToken, path, {
        method: "PATCH",
        body: JSON.stringify({ expectedUpdatedAt: updated.event.updatedAt, basePath: invalidPath }),
      });
      expect(invalid.status).toBe(400);
    }

    const mismatched = await request(fixture.ownerLeaderToken, path, {
      method: "PATCH",
      body: JSON.stringify({ expectedUpdatedAt: updated.event.updatedAt, basePath: "/events/2027/other-site/" }),
    });
    expect(mismatched.status).toBe(409);
    expect(await mismatched.json()).toMatchObject({ error: { code: "EVENT_WEBSITE_PATH_SLUG_CONFLICT" } });

    const second = await createGroupEvent(fixture);
    await env.DB.prepare("UPDATE events SET base_path = ? WHERE id = ?").bind(websitePath, second.id).run();
    const shared = await request(fixture.ownerLeaderToken, path, {
      method: "PATCH",
      body: JSON.stringify({ expectedUpdatedAt: updated.event.updatedAt, basePath: websitePath }),
    });
    expect(shared.status).toBe(409);
    expect(await shared.json()).toMatchObject({ error: { code: "EVENT_WEBSITE_PATH_ALREADY_USED" } });
  });

  it("keeps a Hugo-owned website path outside portal settings", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    const original = await env.DB.prepare("SELECT base_path FROM events WHERE id = ?")
      .bind(created.id)
      .first<{ base_path: string }>();
    await env.DB.prepare("UPDATE events SET source_mode = 'hugo' WHERE id = ?").bind(created.id).run();
    const update = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/settings`,
      {
        method: "PATCH",
        body: JSON.stringify({ expectedUpdatedAt: created.updatedAt, basePath: "/events/2027/other-site/" }),
      },
    );
    expect(update.status).toBe(409);
    expect(await update.json()).toMatchObject({ error: { code: "EVENT_WEBSITE_PATH_SOURCE_CONFLICT" } });
    expect(await env.DB.prepare("SELECT base_path FROM events WHERE id = ?").bind(created.id).first()).toEqual(
      original,
    );
  });

  it("allows an explicitly delegated manage capability but not another group leader", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);

    const denied = await request(
      fixture.granteeLeaderToken,
      `/api/v1/groups/${fixture.granteeGroupId}/events/${created.id}/settings`,
      { method: "PATCH", body: JSON.stringify({ expectedUpdatedAt: created.updatedAt, name: "Denied" }) },
    );
    expect(denied.status).toBe(403);

    await grantResourceToGroup(env.DB, fixture.administrator, fixture.ownerGroupId, "event", created.id, {
      granteeGroupId: fixture.granteeGroupId,
      capability: "manage",
    });
    const delegated = await request(
      fixture.granteeLeaderToken,
      `/api/v1/groups/${fixture.granteeGroupId}/events/${created.id}/settings`,
      { method: "PATCH", body: JSON.stringify({ expectedUpdatedAt: created.updatedAt, name: "Delegated update" }) },
    );
    expect(delegated.status, await delegated.clone().text()).toBe(200);
    expect(await delegated.json()).toMatchObject({ event: { name: "Delegated update" } });
  });

  it("manages sponsor attendee-data tiers through owner and delegated group authority", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    const ownerPath = `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/sponsors/tiers`;
    const granteePath = `/api/v1/groups/${fixture.granteeGroupId}/events/${created.id}/sponsors/tiers`;

    const initial = await request(fixture.ownerLeaderToken, ownerPath);
    expect(initial.status, await initial.clone().text()).toBe(200);
    const noConsortiumTiers = ["Diamond", "Titanium", "Platinum", "Gold", "Silver", "Bronze"].map((tier) => ({
      tier,
      capturesLeads: false,
    }));
    expect(await initial.json()).toEqual({ tiers: [], consortiumTiers: noConsortiumTiers });

    const denied = await request(fixture.granteeLeaderToken, granteePath);
    expect(denied.status).toBe(403);

    const saved = await request(fixture.ownerLeaderToken, ownerPath, {
      method: "PUT",
      body: JSON.stringify({
        tiers: [
          { tierName: "Leader", hasAttendeeDataAccess: true },
          { tierName: "Supporter", hasAttendeeDataAccess: false },
        ],
        consortiumLeadTiers: [],
      }),
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toEqual({
      tiers: [
        { tierName: "Leader", hasAttendeeDataAccess: true },
        { tierName: "Supporter", hasAttendeeDataAccess: false },
      ],
      consortiumTiers: noConsortiumTiers,
    });

    await grantResourceToGroup(env.DB, fixture.administrator, fixture.ownerGroupId, "event", created.id, {
      granteeGroupId: fixture.granteeGroupId,
      capability: "manage",
    });
    const delegated = await request(fixture.granteeLeaderToken, granteePath, {
      method: "PUT",
      body: JSON.stringify({ tiers: [{ tierName: "Partner", hasAttendeeDataAccess: true }], consortiumLeadTiers: [] }),
    });
    expect(delegated.status, await delegated.clone().text()).toBe(200);
    expect(await delegated.json()).toEqual({
      tiers: [{ tierName: "Partner", hasAttendeeDataAccess: true }],
      consortiumTiers: noConsortiumTiers,
    });
  });

  it("runs waitlist promotions and exports registrations through exact group event management", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    const ownerPath = `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/registrations`;
    const granteePath = `/api/v1/groups/${fixture.granteeGroupId}/events/${created.id}/registrations`;

    const deniedPromotion = await request(fixture.granteeLeaderToken, `${granteePath}/promotions`, {
      method: "POST",
    });
    expect(deniedPromotion.status).toBe(403);

    const promoted = await request(fixture.ownerLeaderToken, `${ownerPath}/promotions`, { method: "POST" });
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    expect(await promoted.json()).toEqual({
      success: true,
      dayRegistrationOffers: 0,
      affectedRegistrations: [],
    });

    const exported = await request(fixture.ownerLeaderToken, `${ownerPath}/exports`);
    expect(exported.status, await exported.clone().text()).toBe(200);
    expect(exported.headers.get("content-type")).toContain("text/csv");
    expect(await exported.text()).toContain("ID,Name,Email,Organization");

    await grantResourceToGroup(env.DB, fixture.administrator, fixture.ownerGroupId, "event", created.id, {
      granteeGroupId: fixture.granteeGroupId,
      capability: "manage",
    });
    const delegatedExport = await request(fixture.granteeLeaderToken, `${granteePath}/exports`);
    expect(delegatedExport.status, await delegatedExport.clone().text()).toBe(200);
  });

  it("persists a website event's selected proposal form and returns it after reloading through either read model", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    const formId = crypto.randomUUID();
    const at = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("UPDATE events SET source_mode='hugo', updated_at='2026-10-01 12:00:00' WHERE id=?").bind(
        created.id,
      ),
      env.DB.prepare(`INSERT INTO forms (id,key,scope_type,scope_ref,purpose,status,title,created_at,updated_at)
        VALUES (?,'synthetic-proposal-form','event',?,'proposal_submission','active','Synthetic proposal form',?,?)`).bind(
        formId,
        created.id,
        at,
        at,
      ),
    ]);
    const base = `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/settings`;
    const initial = await getEventById(env.DB, created.id);
    const revision = (await getEventDetail(env.DB, initial.slug, ["read"])).updatedAt;
    expect(revision).toBe("2026-10-01T12:00:00.000Z");
    const saved = await request(fixture.ownerLeaderToken, base, {
      method: "PATCH",
      body: JSON.stringify({
        expectedUpdatedAt: revision,
        proposalFormKey: "synthetic-proposal-form",
        proposalSubmissionWindow: {
          opensAt: fixtureDate("2027-01-01T00:00:00.000Z"),
          closesAt: fixtureDate("2027-02-01T00:00:00.000Z"),
        },
      }),
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    const event = await getEventById(env.DB, created.id);
    expect((await getEventDetail(env.DB, event.slug, ["read"])).settings.forms).toMatchObject({
      proposal_submission: "synthetic-proposal-form",
    });
    const configuration = await getEventRegistrationConfiguration(env.DB, event, "proposal_submission");
    expect(configuration.form?.key).toBe("synthetic-proposal-form");
    expect(configuration.form?.placement?.opensAt).toBe(fixtureDate("2027-01-01T00:00:00.000Z"));
    const stale = await request(fixture.ownerLeaderToken, base, {
      method: "PATCH",
      body: JSON.stringify({
        expectedUpdatedAt: revision,
        proposalFormKey: null,
      }),
    });
    expect(stale.status).toBe(409);
    const denied = await request(fixture.granteeLeaderToken, base, {
      method: "PATCH",
      body: JSON.stringify({
        expectedUpdatedAt: event.updated_at,
        proposalFormKey: null,
      }),
    });
    expect(denied.status).toBe(403);
    expect((await getEventRegistrationConfiguration(env.DB, event, "proposal_submission")).form?.key).toBe(
      "synthetic-proposal-form",
    );
  });

  it("turns an option off and back on without losing its definition or registered attendance", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    const endpoint = `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/days`;
    let revision = created.updatedAt;
    async function configure(enabled: boolean) {
      const result = await request(fixture.ownerLeaderToken, endpoint, {
        method: "PUT",
        body: JSON.stringify({
          expectedUpdatedAt: revision,
          configuration: {
            days: [
              {
                date: fixtureDate("2027-04-12"),
                attendanceOptions: [{ value: "virtual", label: "Live online", capacity: 100, enabled }],
              },
            ],
          },
        }),
      });
      expect(result.status, await result.clone().text()).toBe(200);
      revision = ((await result.json()) as { eventUpdatedAt: string }).eventUpdatedAt;
    }
    await configure(true);
    const [day] = await listEventDays(env.DB, created.id);
    const registrationId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO registrations (id,event_id,user_id,status,source_type,manage_link_secret,created_at,updated_at)
        VALUES (?,?,?,'registered','direct',?,'${fixtureDate("2027-04-01T00:00:00.000Z")}','${fixtureDate("2027-04-01T00:00:00.000Z")}')`).bind(
        registrationId,
        created.id,
        fixture.ownerLeader.id,
        crypto.randomUUID(),
      ),
      env.DB.prepare(`INSERT INTO registration_day_attendance (id,registration_id,event_day_id,attendance_type,created_at,updated_at)
        VALUES (?,?,?,'virtual','${fixtureDate("2027-04-01T00:00:00.000Z")}','${fixtureDate("2027-04-01T00:00:00.000Z")}')`).bind(
        crypto.randomUUID(),
        registrationId,
        day.id,
      ),
    ]);
    await configure(false);
    const managed = groupEventDaysResponseSchema.parse(
      await (await request(fixture.ownerLeaderToken, endpoint)).json(),
    );
    expect(managed.days[0].attendanceOptions).toEqual([
      { value: "virtual", label: "Live online", capacity: 100, enabled: false },
    ]);
    expect(managed.days[0].attendanceCounts.virtual).toBe(1);
    expect(attendanceOptionLabel(await listEventDays(env.DB, created.id), "virtual")).toBe("Live online");
    const configuration = await getEventRegistrationConfiguration(
      env.DB,
      await getEventById(env.DB, created.id),
      "event_registration",
    );
    expect(configuration.eventDays[0].attendanceOptions).toEqual([]);
    const manageView = await buildRegistrationManageView(
      env.DB,
      (await getRegistrationById(env.DB, registrationId))!,
      "https://app.test",
    );
    expect(manageView.eventDays[0].attendanceOptions).toContainEqual({
      value: "virtual",
      label: "Live online",
      accessMode: "remote",
      enabled: false,
      spotsRemainingPercent: 99,
    });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS total FROM registration_day_attendance WHERE registration_id = ?")
        .bind(registrationId)
        .first(),
    ).toEqual({ total: 1 });
    await configure(true);
    const restored = await getEventRegistrationConfiguration(
      env.DB,
      await getEventById(env.DB, created.id),
      "event_registration",
    );
    expect(restored.eventDays[0].attendanceOptions).toContainEqual({
      value: "virtual",
      label: "Live online",
      accessMode: "remote",
      enabled: true,
      spotsRemainingPercent: 99,
    });
  });

  it("uses the same date, attendance, search, and selection scope for the roster, label population, and CSV", async () => {
    const fixture = await createFixture();
    const event = await createGroupEvent(fixture);
    const base = `/api/v1/groups/${fixture.ownerGroupId}/events/${event.id}/registrations`;
    const day = crypto.randomUUID();
    await env.DB.prepare(`INSERT INTO event_days (id,event_id,day_date,sort_order,attendance_options_json,created_at,updated_at)
      VALUES (?,?,'${fixtureDate("2027-04-12")}',1,?,'2026-10-01T00:00:00.000Z','2026-10-01T00:00:00.000Z')`)
      .bind(
        day,
        event.id,
        JSON.stringify([
          { value: "in_person", label: "In person" },
          { value: "virtual", label: "Online" },
        ]),
      )
      .run();
    const ids: string[] = [];
    for (const [index, type, date] of [
      [1, "in_person", "2026-10-01T09:00:00.000Z"],
      [2, "in_person", fixtureDate("2026-11-01T09:00:00.000Z")],
      [3, "virtual", fixtureDate("2026-11-01T09:00:00.000Z")],
    ] as const) {
      const user = await insertUser(env.DB, `batch-export-${index}@example.test`);
      const id = crypto.randomUUID();
      ids.push(id);
      await env.DB.prepare(`INSERT INTO registrations
        (id,event_id,user_id,status,source_type,manage_link_secret,created_at,updated_at)
        VALUES (?,?,?,'registered','direct',?,?,?)`)
        .bind(id, event.id, user, crypto.randomUUID(), date, date)
        .run();
      await env.DB.prepare(`INSERT INTO registration_day_attendance (id,registration_id,event_day_id,attendance_type,created_at,updated_at)
        VALUES (?,?,?,?,?,?)`)
        .bind(crypto.randomUUID(), id, day, type, date, date)
        .run();
    }
    const filters = new URLSearchParams({
      q: "batch-export",
      attendance_type: "in_person",
      created_since: fixtureDate("2026-11-01T00:00:00.000Z"),
    });
    const roster = await request(fixture.ownerLeaderToken, `${base}?${filters}`);
    expect(roster.status).toBe(200);
    expect(await roster.json()).toMatchObject({ registrations: [{ id: ids[1] }], page: { total: 1 } });
    const labels = await request(fixture.ownerLeaderToken, `${base}/badges/population?${filters}`);
    expect(labels.status).toBe(200);
    expect(await labels.json()).toMatchObject({ registrations: [{ id: ids[1] }], page: { total: 1 } });
    const exported = await request(fixture.ownerLeaderToken, `${base}/exports?${filters}`);
    expect(exported.status).toBe(200);
    const csv = await exported.text();
    expect(csv).toContain("batch-export-2@example.test");
    expect(csv).not.toContain("batch-export-1@example.test");
    expect(csv).not.toContain("batch-export-3@example.test");
    const selected = await request(fixture.ownerLeaderToken, `${base}/exports?ids=${ids[0]}`);
    expect(selected.status).toBe(200);
    const selectedCsv = await selected.text();
    expect(selectedCsv).toContain("batch-export-1@example.test");
    expect(selectedCsv).not.toContain("batch-export-2@example.test");
    await env.DB.prepare("UPDATE registrations SET status='cancelled' WHERE id=?").bind(ids[2]).run();
    for (const query of ["", "?q=batch-export"]) {
      const defaultExport = await request(fixture.ownerLeaderToken, `${base}/exports${query}`);
      expect(defaultExport.status).toBe(200);
      const defaultCsv = await defaultExport.text();
      expect(defaultCsv).toContain("batch-export-1@example.test");
      expect(defaultCsv).toContain("batch-export-2@example.test");
      expect(defaultCsv).toContain("batch-export-3@example.test");
    }
    const cancelledExport = await request(fixture.ownerLeaderToken, `${base}/exports?status=cancelled`);
    expect(cancelledExport.status).toBe(200);
    const cancelledCsv = await cancelledExport.text();
    expect(cancelledCsv).toContain("batch-export-3@example.test");
    expect(cancelledCsv).not.toContain("batch-export-1@example.test");
    const selectedCancelled = await request(fixture.ownerLeaderToken, `${base}/exports?ids=${ids[2]}`);
    expect(selectedCancelled.status).toBe(200);
    expect(await selectedCancelled.text()).toContain("batch-export-3@example.test");
    const invalid = await request(fixture.ownerLeaderToken, `${base}/exports?created_since=yesterday`);
    expect(invalid.status).toBe(400);
    const foreign = await request(fixture.ownerLeaderToken, `${base}/exports?ids=${crypto.randomUUID()}`);
    expect(foreign.status).toBe(200);
    expect(await foreign.text()).not.toContain("batch-export-");
  });

  it("configures terms and attendance days through one guarded selected-group contract", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    const terms = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/terms`,
      {
        method: "PUT",
        body: JSON.stringify({
          expectedUpdatedAt: created.updatedAt,
          configuration: {
            attendee: [
              {
                termKey: "event-terms",
                version: "1.0",
                required: true,
                displayText: "I agree to the event terms",
                contentRef: "https://example.test/terms",
              },
            ],
            speaker: [],
            presentation: [],
          },
        }),
      },
    );
    expect(terms.status, await terms.clone().text()).toBe(200);
    const termsBody = (await terms.json()) as { success: boolean; eventUpdatedAt: string };
    expect(termsBody.success).toBe(true);
    expect(termsBody.eventUpdatedAt).not.toBe(created.updatedAt);
    const configuredTerms = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/terms`,
    );
    expect(configuredTerms.status, await configuredTerms.clone().text()).toBe(200);
    expect(((await configuredTerms.json()) as { terms: { attendee: unknown[] } }).terms.attendee).toEqual([
      expect.objectContaining({
        audience_type: "attendee",
        term_key: "event-terms",
        version: "1.0",
        required: 1,
        display_text: "I agree to the event terms",
      }),
    ]);

    const duplicateTerms = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/terms`,
      {
        method: "PUT",
        body: JSON.stringify({
          expectedUpdatedAt: termsBody.eventUpdatedAt,
          configuration: {
            attendee: [
              { termKey: "duplicate", version: "1", displayText: "First duplicate" },
              { termKey: "duplicate", version: "1", displayText: "Second duplicate" },
            ],
          },
        }),
      },
    );
    expect(duplicateTerms.status).toBe(400);

    const days = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/days`,
      {
        method: "PUT",
        body: JSON.stringify({
          expectedUpdatedAt: termsBody.eventUpdatedAt,
          configuration: {
            days: [
              {
                date: fixtureDate("2027-04-12"),
                label: "Workshop day",
                startTime: "10:00",
                endTime: "17:00",
                sortOrder: 10,
                attendanceOptions: [
                  { value: "in_person", label: "In person", capacity: 25 },
                  {
                    value: "virtual",
                    label: "Virtual",
                    icon: "video_people",
                    description: "Watch together at a partner venue",
                  },
                ],
              },
            ],
          },
        }),
      },
    );
    expect(days.status, await days.clone().text()).toBe(200);
    expect(await days.json()).toMatchObject({
      success: true,
      skipped: [],
    });
    const configuredDays = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/days`,
    );
    expect(configuredDays.status, await configuredDays.clone().text()).toBe(200);
    expect(await configuredDays.json()).toMatchObject({
      days: [
        {
          date: fixtureDate("2027-04-12"),
          label: "Workshop day",
          sortOrder: 10,
          attendanceOptions: [
            { value: "in_person", label: "In person", capacity: 25 },
            {
              value: "virtual",
              label: "Virtual",
              icon: "video_people",
              description: "Watch together at a partner venue",
            },
          ],
          attendanceCounts: {},
        },
      ],
    });

    const registrationConfiguration = await getEventRegistrationConfiguration(
      env.DB,
      await getEventById(env.DB, created.id),
      "event_registration",
    );
    expect(registrationConfiguration.eventDays[0].attendanceOptions).toContainEqual({
      value: "virtual",
      label: "Virtual",
      accessMode: "remote",
      enabled: true,
      icon: "video_people",
      description: "Watch together at a partner venue",
      spotsRemainingPercent: null,
    });

    const audits = await env.DB.prepare(
      `SELECT action, scope_type, scope_id
         FROM audit_log
        WHERE entity_id = ? AND action IN ('event_terms_replaced', 'event_days_updated')
        ORDER BY created_at`,
    )
      .bind(created.id)
      .all<{ action: string; scope_type: string; scope_id: string }>();
    expect(audits.results).toEqual([
      { action: "event_terms_replaced", scope_type: "group", scope_id: fixture.ownerGroupId },
      { action: "event_days_updated", scope_type: "group", scope_id: fixture.ownerGroupId },
    ]);
  });

  it("requires manage capability for event configuration and honors an explicit delegated manager", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    for (const capability of ["view", "register"] as const) {
      await grantResourceToGroup(env.DB, fixture.administrator, fixture.ownerGroupId, "event", created.id, {
        granteeGroupId: fixture.granteeGroupId,
        capability,
      });
    }
    const denied = await request(
      fixture.granteeLeaderToken,
      `/api/v1/groups/${fixture.granteeGroupId}/events/${created.id}/terms`,
    );
    expect(denied.status).toBe(403);

    await grantResourceToGroup(env.DB, fixture.administrator, fixture.ownerGroupId, "event", created.id, {
      granteeGroupId: fixture.granteeGroupId,
      capability: "manage",
    });
    const delegated = await request(
      fixture.granteeLeaderToken,
      `/api/v1/groups/${fixture.granteeGroupId}/events/${created.id}/terms`,
      {
        method: "PUT",
        body: JSON.stringify({
          expectedUpdatedAt: created.updatedAt,
          configuration: {
            attendee: [{ termKey: "delegated", version: "1", displayText: "Delegated terms" }],
          },
        }),
      },
    );
    expect(delegated.status, await delegated.clone().text()).toBe(200);
    expect(await delegated.json()).toMatchObject({ success: true });
    const configured = await request(
      fixture.granteeLeaderToken,
      `/api/v1/groups/${fixture.granteeGroupId}/events/${created.id}/terms`,
    );
    expect(await configured.json()).toMatchObject({ terms: { attendee: [{ term_key: "delegated" }] } });
  });

  it("rolls back stale and concurrently unauthorized event configuration writes", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    const first = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/terms`,
      {
        method: "PUT",
        body: JSON.stringify({
          expectedUpdatedAt: created.updatedAt,
          configuration: {
            attendee: [{ termKey: "current", version: "1", displayText: "Current terms" }],
          },
        }),
      },
    );
    expect(first.status, await first.clone().text()).toBe(200);

    const stale = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/days`,
      {
        method: "PUT",
        body: JSON.stringify({
          expectedUpdatedAt: created.updatedAt,
          configuration: { days: [{ date: fixtureDate("2027-04-12"), attendanceOptions: [] }] },
        }),
      },
    );
    expect(stale.status, await stale.clone().text()).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "GROUP_EVENT_CHANGED" } });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM event_days WHERE event_id = ?").bind(created.id).first(),
    ).toEqual({ count: 0 });

    const latest = (await first.json()) as { eventUpdatedAt: string };
    await expect(
      replaceGroupManagedEventTerms(
        mutateBeforeNextBatch(env.DB, async () => {
          await env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE user_id = ?")
            .bind(fixture.ownerLeader.id)
            .run();
        }),
        fixture.ownerLeader,
        fixture.ownerGroupId,
        created.id,
        latest.eventUpdatedAt,
        {
          attendee: [{ termKey: "must-not-save", version: "1", required: true, displayText: "No" }],
          speaker: [],
          presentation: [],
        },
      ),
    ).rejects.toMatchObject({ code: "EVENT_MANAGEMENT_CONTEXT_CHANGED" });
    expect(
      await env.DB.prepare("SELECT term_key FROM event_terms WHERE event_id = ? AND active = 1").bind(created.id).all(),
    ).toMatchObject({ results: [{ term_key: "current" }] });
  });

  it("rolls back a day replacement if the event becomes series-managed before commit", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    await expect(
      replaceGroupManagedEventDays(
        mutateBeforeNextBatch(env.DB, async () => {
          await env.DB.prepare(
            `INSERT INTO event_series
               (id, event_id, starts_at, recurrence_rule, timezone, duration_minutes, active, created_at, updated_at)
             VALUES (?, ?, ?, 'FREQ=WEEKLY', 'UTC', 60, 1, datetime('now'), datetime('now'))`,
          )
            .bind(crypto.randomUUID(), created.id, fixtureDate("2027-04-12T08:00:00.000Z"))
            .run();
        }),
        fixture.ownerLeader,
        fixture.ownerGroupId,
        created.id,
        created.updatedAt,
        { days: [{ date: fixtureDate("2027-04-12"), attendanceOptions: [] }] },
      ),
    ).rejects.toMatchObject({ code: "EVENT_MANAGED_BY_MEETING_SERIES" });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM event_days WHERE event_id = ?").bind(created.id).first(),
    ).toEqual({ count: 0 });
  });

  it("retains participant visibility but removes management after leadership is revoked before the read", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    const viewer = { userId: fixture.ownerLeader.id, admin: fixture.ownerLeader };
    const query = groupEventsListQuerySchema.parse({ limit: 20 });

    const list = await listGroupEvents(
      mutateBeforeNextBatch(env.DB, async () => {
        await env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE user_id = ?")
          .bind(fixture.ownerLeader.id)
          .run();
      }),
      viewer,
      fixture.ownerGroupId,
      query,
    );
    expect(list.total).toBe(1);
    expect(list.events[0]).toMatchObject({
      id: created.id,
      capabilities: ["view", "attend"],
    });

    await env.DB.prepare("UPDATE user_roles SET revoked_at = NULL WHERE user_id = ?")
      .bind(fixture.ownerLeader.id)
      .run();
    const detail = await getGroupEvent(
      mutateBeforeNextBatch(env.DB, async () => {
        await env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE user_id = ?")
          .bind(fixture.ownerLeader.id)
          .run();
      }),
      viewer,
      fixture.ownerGroupId,
      created.id,
    );
    expect(detail.event).toMatchObject({
      id: created.id,
      capabilities: ["view", "attend"],
    });
    // The managed event carries the server's verdict on its call for proposals; this one has no proposal form.
    expect(detail.event.proposalCall).toEqual({ open: false, path: null, closesAt: null });
  });

  it("rejects meeting profiles from standalone event creation", async () => {
    const fixture = await createFixture();
    const response = await request(fixture.ownerLeaderToken, `/api/v1/groups/${fixture.ownerGroupId}/events`, {
      method: "POST",
      body: JSON.stringify({
        slug: `invalid-meeting-${crypto.randomUUID()}`,
        name: "This must be a meeting series",
        profileKey: "meeting",
      }),
    });
    expect(response.status).toBe(400);
  });

  it("rejects standalone settings updates for meeting-profile and series-owned events", async () => {
    const fixture = await createFixture();
    const profileManaged = await createGroupEvent(fixture);
    await env.DB.prepare("UPDATE events SET profile_key = 'meeting' WHERE id = ?").bind(profileManaged.id).run();

    const profileUpdate = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${profileManaged.id}/settings`,
      {
        method: "PATCH",
        body: JSON.stringify({ expectedUpdatedAt: profileManaged.updatedAt, name: "Wrong settings path" }),
      },
    );
    expect(profileUpdate.status, await profileUpdate.clone().text()).toBe(409);
    expect(await profileUpdate.json()).toMatchObject({ error: { code: "EVENT_MANAGED_BY_MEETING_SERIES" } });

    const seriesManaged = await createGroupEvent(fixture);
    await env.DB.prepare(
      `INSERT INTO event_series
         (id, event_id, starts_at, recurrence_rule, timezone, duration_minutes, active, created_at, updated_at)
       VALUES (?, ?, ?, 'FREQ=WEEKLY', 'UTC', 60, 1, datetime('now'), datetime('now'))`,
    )
      .bind(crypto.randomUUID(), seriesManaged.id, fixtureDate("2027-04-12T08:00:00.000Z"))
      .run();

    const seriesUpdate = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${seriesManaged.id}/settings`,
      {
        method: "PATCH",
        body: JSON.stringify({ expectedUpdatedAt: seriesManaged.updatedAt, name: "Wrong settings path" }),
      },
    );
    expect(seriesUpdate.status, await seriesUpdate.clone().text()).toBe(409);
    expect(await seriesUpdate.json()).toMatchObject({ error: { code: "EVENT_MANAGED_BY_MEETING_SERIES" } });
  });

  it("serves only active event profiles and keeps meeting profiles series-only", async () => {
    const fixture = await createFixture();
    await env.DB.prepare("UPDATE event_profiles SET active = 0 WHERE key = 'tutorial'").run();
    const response = await request(fixture.ownerLeaderToken, `/api/v1/groups/${fixture.ownerGroupId}/events/profiles`);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      profiles: [
        {
          key: "meeting",
          label: "Meeting",
          description: "A recurring or one-off group meeting.",
          standaloneEligible: false,
        },
        {
          key: "board_meeting",
          label: "Board Meeting",
          description: "A meeting for a governing group.",
          standaloneEligible: false,
        },
        {
          key: "conference",
          label: "Conference",
          description: "A multi-session conference.",
          standaloneEligible: true,
        },
        {
          key: "workshop",
          label: "Workshop",
          description: "An interactive workshop that may permit public registration.",
          standaloneEligible: true,
        },
      ],
    });

    const staleChoice = await request(fixture.ownerLeaderToken, `/api/v1/groups/${fixture.ownerGroupId}/events`, {
      method: "POST",
      body: JSON.stringify({
        slug: `stale-profile-${crypto.randomUUID()}`,
        name: "Stale profile choice",
        profileKey: "tutorial",
      }),
    });
    expect(staleChoice.status, await staleChoice.clone().text()).toBe(409);
    expect(await staleChoice.json()).toMatchObject({
      error: { code: "GROUP_EVENT_CREATE_AUTHORIZATION_CHANGED" },
    });
  });

  it("does not leak attendees to view/register grants and aborts a read when authority changes", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    for (const capability of ["view", "register"] as const) {
      await grantResourceToGroup(env.DB, fixture.administrator, fixture.ownerGroupId, "event", created.id, {
        granteeGroupId: fixture.granteeGroupId,
        capability,
      });
    }
    const denied = await request(
      fixture.granteeLeaderToken,
      `/api/v1/groups/${fixture.granteeGroupId}/events/${created.id}/registrations`,
    );
    expect(denied.status).toBe(403);

    await grantResourceToGroup(env.DB, fixture.administrator, fixture.ownerGroupId, "event", created.id, {
      granteeGroupId: fixture.granteeGroupId,
      capability: "manage_attendance",
    });
    await expect(
      listGroupManagedEventRegistrations(
        mutateBeforeNextBatch(env.DB, async () => {
          await env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE user_id = ?")
            .bind(fixture.granteeLeader.id)
            .run();
        }),
        fixture.granteeLeader,
        fixture.granteeGroupId,
        created.id,
        { limit: 10, offset: 0 },
      ),
    ).rejects.toMatchObject({ code: "EVENT_ATTENDANCE_MANAGEMENT_CONTEXT_CHANGED" });
  });

  it("rolls back creation and update when live profile or leadership authorization changes", async () => {
    const fixture = await createFixture();
    const beforeEvents = await env.DB.prepare("SELECT COUNT(*) AS count FROM events").first<{ count: number }>();
    await expect(
      createGroupManagedEventForRace(
        fixture,
        mutateBeforeNextBatch(env.DB, async () => {
          await env.DB.prepare("UPDATE event_profiles SET active = 0 WHERE key = 'workshop'").run();
        }),
      ),
    ).rejects.toMatchObject({ code: "GROUP_EVENT_CREATE_AUTHORIZATION_CHANGED" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM events").first<{ count: number }>()).toEqual(
      beforeEvents,
    );

    await env.DB.prepare("UPDATE event_profiles SET active = 1 WHERE key = 'workshop'").run();
    const created = await createGroupEvent(fixture);
    await expect(
      updateGroupManagedEventSettings(
        mutateBeforeMatchingQuery(
          env.DB,
          (sql) => sql.includes("INSERT INTO event_resource_management_guards"),
          async () => {
            await env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE user_id = ?")
              .bind(fixture.ownerLeader.id)
              .run();
          },
        ),
        fixture.ownerLeader,
        fixture.ownerGroupId,
        created.id,
        { expectedUpdatedAt: created.updatedAt, name: "Must not save" },
        "https://app.test",
      ),
    ).rejects.toMatchObject({ code: "EVENT_MANAGEMENT_CONTEXT_CHANGED" });
    expect(
      await env.DB.prepare("SELECT name FROM events WHERE id = ?").bind(created.id).first<{ name: string }>(),
    ).toEqual({
      name: "Group workshop",
    });

    await env.DB.prepare("UPDATE user_roles SET revoked_at = NULL WHERE user_id = ?")
      .bind(fixture.ownerLeader.id)
      .run();
    await expect(
      updateGroupManagedEventSettings(
        mutateBeforeMatchingQuery(
          env.DB,
          (sql) => sql.includes("INSERT INTO event_resource_management_guards"),
          async () => {
            await env.DB.prepare(
              `INSERT INTO event_series
               (id, event_id, starts_at, recurrence_rule, timezone, duration_minutes, active, created_at, updated_at)
             VALUES (?, ?, ?, 'FREQ=WEEKLY', 'UTC', 60, 1, datetime('now'), datetime('now'))`,
            )
              .bind(crypto.randomUUID(), created.id, fixtureDate("2027-04-12T08:00:00.000Z"))
              .run();
          },
        ),
        fixture.ownerLeader,
        fixture.ownerGroupId,
        created.id,
        { expectedUpdatedAt: created.updatedAt, name: "Must still not save" },
        "https://app.test",
      ),
    ).rejects.toMatchObject({ code: "EVENT_MANAGED_BY_MEETING_SERIES" });
    expect(
      await env.DB.prepare("SELECT name FROM events WHERE id = ?").bind(created.id).first<{ name: string }>(),
    ).toEqual({
      name: "Group workshop",
    });
  });

  it.each(["registration-settings", "terms"] as const)(
    "reads and updates legacy SQLite revisions through %s without accepting a stale revision",
    async (resource) => {
      const fixture = await createFixture();
      const created = await createGroupEvent(fixture);
      await env.DB.prepare("UPDATE events SET updated_at = '2026-09-09 12:00:00' WHERE id = ?").bind(created.id).run();
      const path = `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/${resource}`;
      const read = await request(fixture.ownerLeaderToken, path);
      expect(read.status, await read.clone().text()).toBe(200);
      const revision = (await read.json()) as { eventUpdatedAt: string };
      expect(revision.eventUpdatedAt).toBe("2026-09-09T12:00:00.000Z");
      const body =
        resource === "registration-settings"
          ? { expectedUpdatedAt: revision.eventUpdatedAt, registrationPolicy: "no_registration" }
          : {
              expectedUpdatedAt: revision.eventUpdatedAt,
              configuration: {
                attendee: [{ termKey: "terms", version: "1", required: true, displayText: "I agree to the terms" }],
                speaker: [],
                presentation: [],
              },
            };
      const saved = await request(fixture.ownerLeaderToken, path, { method: "PUT", body: JSON.stringify(body) });
      expect(saved.status, await saved.clone().text()).toBe(200);
      const savedBody = (await saved.json()) as { eventUpdatedAt: string };
      expect(savedBody.eventUpdatedAt).not.toBe(revision.eventUpdatedAt);
      const stale = await request(fixture.ownerLeaderToken, path, { method: "PUT", body: JSON.stringify(body) });
      expect(stale.status, await stale.clone().text()).toBe(409);
      const latest = await request(fixture.ownerLeaderToken, path);
      expect(latest.status, await latest.clone().text()).toBe(200);
      expect((await latest.json()) as { eventUpdatedAt: string }).toMatchObject({
        eventUpdatedAt: savedBody.eventUpdatedAt,
      });
    },
  );

  it("reads a migrated event's legacy registration mode as the policy the detail already shows", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    // The production import left conferences on the vocabulary the public
    // site used before the policy enum existed. The settings panel used to
    // fail on it with an internal error while the event detail beside it
    // rendered the same event without complaint.
    await env.DB.prepare("UPDATE events SET registration_mode = 'invite_or_open' WHERE id = ?").bind(created.id).run();

    const response = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/registration-settings`,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({ eventUpdatedAt: expect.any(String), registrationPolicy: "public" });
  });

  it("keeps registration disabled without a form, then creates an exact group-owned attendee placement", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);

    const invalidPolicy = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/registration-settings`,
      {
        method: "PUT",
        body: JSON.stringify({ expectedUpdatedAt: created.updatedAt, registrationPolicy: "open" }),
      },
    );
    expect(invalidPolicy.status).toBe(400);

    const missingTerms = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/registration-settings`,
      {
        method: "PUT",
        body: JSON.stringify({ expectedUpdatedAt: created.updatedAt, registrationPolicy: "optional" }),
      },
    );
    expect(missingTerms.status, await missingTerms.clone().text()).toBe(422);

    await env.DB.prepare(
      `INSERT INTO event_terms
         (id, event_id, audience_type, term_key, version, required, content_ref, active, display_text, created_at)
       VALUES (?, ?, 'attendee', 'terms', '1', 1, 'https://example.test/terms', 1, 'I agree', datetime('now'))`,
    )
      .bind(crypto.randomUUID(), created.id)
      .run();

    const noForm = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/registration-settings`,
      {
        method: "PUT",
        body: JSON.stringify({ expectedUpdatedAt: created.updatedAt, registrationPolicy: "optional" }),
      },
    );
    expect(noForm.status, await noForm.clone().text()).toBe(200);
    const noFormBody = (await noForm.json()) as { eventUpdatedAt: string; registrationPolicy: string };
    expect(noFormBody).toEqual({ eventUpdatedAt: expect.any(String), registrationPolicy: "optional" });
    const noFormRevision = (await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/registration-settings`,
    ).then((response) => response.json())) as { eventUpdatedAt: string };

    const removeRequiredTerms = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/terms`,
      {
        method: "PUT",
        body: JSON.stringify({
          expectedUpdatedAt: noFormRevision.eventUpdatedAt,
          configuration: { attendee: [], speaker: [], presentation: [] },
        }),
      },
    );
    expect(removeRequiredTerms.status, await removeRequiredTerms.clone().text()).toBe(422);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM event_terms WHERE event_id = ? AND audience_type = 'attendee' AND active = 1 AND required = 1",
      )
        .bind(created.id)
        .first(),
    ).toEqual({ count: 1 });

    const form = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/forms/event_registration`,
      {
        method: "POST",
        body: JSON.stringify({
          expectedUpdatedAt: noFormRevision.eventUpdatedAt,
          definition: {
            key: `event-attendee-${crypto.randomUUID()}`,
            title: "Workshop attendee questions",
            fields: [{ key: "topic", label: "Topic", fieldType: "text", required: true, sortOrder: 0 }],
          },
        }),
      },
    );
    expect(form.status, await form.clone().text()).toBe(201);
    const formBody = (await form.json()) as {
      form: { form: { id: string }; placement: { id: string; contextType: string; contextRef: string } };
      eventUpdatedAt: string;
    };
    expect(formBody.form.placement).toMatchObject({ contextType: "event", contextRef: created.id });
    expect(
      await env.DB.prepare("SELECT scope_type, scope_ref FROM forms WHERE id = ?").bind(formBody.form.form.id).first(),
    ).toEqual({ scope_type: "community", scope_ref: fixture.ownerGroupId });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM form_placements WHERE form_id = ?")
        .bind(formBody.form.form.id)
        .first(),
    ).toEqual({ count: 1 });
    expect(
      await env.DB.prepare("SELECT context_type, context_ref, audience FROM form_placements WHERE form_id = ?")
        .bind(formBody.form.form.id)
        .first(),
    ).toEqual({ context_type: "event", context_ref: created.id, audience: "attendee" });

    const catalog = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/forms/event_registration/available?q=Workshop&limit=1`,
    );
    expect(catalog.status, await catalog.clone().text()).toBe(200);
    expect(await catalog.json()).toMatchObject({ forms: [{ id: formBody.form.form.id }], page: { total: 1 } });

    const remove = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/forms/event_registration`,
      {
        method: "PUT",
        body: JSON.stringify({
          expectedUpdatedAt: formBody.eventUpdatedAt,
          formId: null,
        }),
      },
    );
    expect(remove.status, await remove.clone().text()).toBe(200);
    expect(await remove.json()).toMatchObject({ purpose: "event_registration", form: null });
    expect(
      await env.DB.prepare("SELECT active FROM form_placements WHERE id = ?").bind(formBody.form.placement.id).first(),
    ).toEqual({ active: 0 });
    expect(noFormRevision.eventUpdatedAt).not.toBe(formBody.eventUpdatedAt);
  });

  it("rejects a stale settings read and preserves a repurposed placement", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    await env.DB.prepare(
      `INSERT INTO event_terms
         (id, event_id, audience_type, term_key, version, required, active, display_text, created_at)
       VALUES (?, ?, 'attendee', 'terms', '1', 1, 1, 'I agree', datetime('now'))`,
    )
      .bind(crypto.randomUUID(), created.id)
      .run();

    const form = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/forms/event_registration`,
      {
        method: "POST",
        body: JSON.stringify({
          expectedUpdatedAt: created.updatedAt,
          definition: {
            key: `event-attendee-race-${crypto.randomUUID()}`,
            title: "Repurposed attendee form",
            fields: [],
          },
        }),
      },
    );
    expect(form.status, await form.clone().text()).toBe(201);
    const formBody = (await form.json()) as {
      form: { form: { id: string }; placement: { id: string } };
      eventUpdatedAt: string;
    };

    const racingDb = movePlacementAfterRead(env.DB, () =>
      updateGroupFormPlacement(env.DB, fixture.ownerLeader, fixture.ownerGroupId, formBody.form.placement.id, {
        contextType: "group",
        contextRef: fixture.ownerGroupId,
        audience: "group_member",
      }),
    );
    await expect(
      replaceGroupEventForm(
        racingDb,
        fixture.ownerLeader,
        fixture.ownerGroupId,
        created.id,
        "event_registration",
        formBody.eventUpdatedAt,
        null,
      ),
    ).rejects.toMatchObject({ code: "EVENT_FLOW_FORM_CHANGED" });

    expect(
      await env.DB.prepare("SELECT context_type, context_ref, audience, active FROM form_placements WHERE id = ?")
        .bind(formBody.form.placement.id)
        .first(),
    ).toEqual({
      context_type: "group",
      context_ref: fixture.ownerGroupId,
      audience: "group_member",
      active: 1,
    });
  });

  it("rolls back when an inactive replacement placement is repurposed before reactivation", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    await env.DB.prepare(
      `INSERT INTO event_terms
         (id, event_id, audience_type, term_key, version, required, active, display_text, created_at)
       VALUES (?, ?, 'attendee', 'terms', '1', 1, 1, 'I agree', datetime('now'))`,
    )
      .bind(crypto.randomUUID(), created.id)
      .run();

    const activeFormResponse = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/forms/event_registration`,
      {
        method: "POST",
        body: JSON.stringify({
          expectedUpdatedAt: created.updatedAt,
          definition: {
            key: `event-attendee-active-${crypto.randomUUID()}`,
            title: "Active attendee form",
            fields: [],
          },
        }),
      },
    );
    expect(activeFormResponse.status, await activeFormResponse.clone().text()).toBe(201);
    const activeFormBody = (await activeFormResponse.json()) as { eventUpdatedAt: string };

    const inactiveFormId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO forms
         (id, key, scope_type, scope_ref, purpose, status, title, description, created_at, updated_at)
       VALUES (?, ?, 'community', ?, 'event_registration', 'active', 'Inactive attendee form', NULL,
               datetime('now'), datetime('now'))`,
    )
      .bind(inactiveFormId, `event-attendee-inactive-${crypto.randomUUID()}`, fixture.ownerGroupId)
      .run();
    const inactivePlacement = await createManagedFormPlacement(env.DB, fixture.ownerLeader.id, inactiveFormId, {
      ownerGroupId: fixture.ownerGroupId,
      contextType: "event",
      contextRef: created.id,
      audience: "attendee",
      active: false,
    });

    const racingDb = mutateBeforeNextBatch(env.DB, () =>
      updateGroupFormPlacement(env.DB, fixture.ownerLeader, fixture.ownerGroupId, inactivePlacement.id, {
        contextType: "group",
        contextRef: fixture.ownerGroupId,
        audience: "group_member",
      }),
    );
    await expect(
      replaceGroupEventForm(
        racingDb,
        fixture.ownerLeader,
        fixture.ownerGroupId,
        created.id,
        "event_registration",
        activeFormBody.eventUpdatedAt,
        inactiveFormId,
      ),
    ).rejects.toMatchObject({ code: "EVENT_FLOW_FORM_CHANGED" });

    expect(
      await env.DB.prepare("SELECT context_type, context_ref, audience, active FROM form_placements WHERE id = ?")
        .bind(inactivePlacement.id)
        .first(),
    ).toEqual({
      context_type: "group",
      context_ref: fixture.ownerGroupId,
      audience: "group_member",
      active: 0,
    });
    expect(await env.DB.prepare("SELECT registration_mode FROM events WHERE id = ?").bind(created.id).first()).toEqual({
      registration_mode: "no_registration",
    });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM audit_log WHERE action = 'event_registration_settings_updated' AND entity_id = ?",
      )
        .bind(created.id)
        .first(),
    ).toEqual({ count: 0 });
  });

  it("requires exact event management and rolls back stale or revoked registration settings", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    await env.DB.prepare(
      `INSERT INTO event_terms
         (id, event_id, audience_type, term_key, version, required, active, display_text, created_at)
       VALUES (?, ?, 'attendee', 'terms', '1', 1, 1, 'I agree', datetime('now'))`,
    )
      .bind(crypto.randomUUID(), created.id)
      .run();

    const denied = await request(
      fixture.granteeLeaderToken,
      `/api/v1/groups/${fixture.granteeGroupId}/events/${created.id}/registration-settings`,
    );
    expect(denied.status).toBe(403);
    await grantResourceToGroup(env.DB, fixture.administrator, fixture.ownerGroupId, "event", created.id, {
      granteeGroupId: fixture.granteeGroupId,
      capability: "view",
    });
    expect(
      (
        await request(
          fixture.granteeLeaderToken,
          `/api/v1/groups/${fixture.granteeGroupId}/events/${created.id}/registration-settings`,
        )
      ).status,
    ).toBe(403);
    await grantResourceToGroup(env.DB, fixture.administrator, fixture.ownerGroupId, "event", created.id, {
      granteeGroupId: fixture.granteeGroupId,
      capability: "register",
    });
    expect(
      (
        await request(
          fixture.granteeLeaderToken,
          `/api/v1/groups/${fixture.granteeGroupId}/events/${created.id}/registration-settings`,
        )
      ).status,
    ).toBe(403);

    const current = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/registration-settings`,
    );
    const currentBody = (await current.json()) as { eventUpdatedAt: string };
    const first = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/registration-settings`,
      {
        method: "PUT",
        body: JSON.stringify({ expectedUpdatedAt: currentBody.eventUpdatedAt, registrationPolicy: "required" }),
      },
    );
    expect(first.status, await first.clone().text()).toBe(200);
    const firstBody = (await first.json()) as { eventUpdatedAt: string };
    const stale = await request(
      fixture.ownerLeaderToken,
      `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/registration-settings`,
      {
        method: "PUT",
        body: JSON.stringify({ expectedUpdatedAt: currentBody.eventUpdatedAt, registrationPolicy: "public" }),
      },
    );
    expect(stale.status, await stale.clone().text()).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "EVENT_REGISTRATION_SETTINGS_CHANGED" } });
    expect(await env.DB.prepare("SELECT registration_mode FROM events WHERE id = ?").bind(created.id).first()).toEqual({
      registration_mode: "required",
    });

    await expect(
      replaceGroupEventRegistrationSettings(
        mutateBeforeNextBatch(env.DB, async () => {
          await env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE user_id = ?")
            .bind(fixture.ownerLeader.id)
            .run();
        }),
        fixture.ownerLeader,
        fixture.ownerGroupId,
        created.id,
        firstBody.eventUpdatedAt,
        "optional",
      ),
    ).rejects.toMatchObject({ code: "EVENT_REGISTRATION_SETTINGS_CHANGED" });
    expect(await env.DB.prepare("SELECT registration_mode FROM events WHERE id = ?").bind(created.id).first()).toEqual({
      registration_mode: "required",
    });
  });

  it("manages exact portal event forms through one purpose-parameterized lifecycle", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    const base = `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/forms`;

    const attendeeCreate = await request(fixture.ownerLeaderToken, `${base}/event_registration`, {
      method: "POST",
      body: JSON.stringify({
        expectedUpdatedAt: created.updatedAt,
        definition: {
          key: `event-attendee-${crypto.randomUUID()}`,
          title: "Attendee questions",
          fields: [{ key: "topic", label: "Topic", fieldType: "text", required: true, sortOrder: 0 }],
        },
      }),
    });
    expect(attendeeCreate.status, await attendeeCreate.clone().text()).toBe(201);
    const attendee = (await attendeeCreate.json()) as {
      eventUpdatedAt: string;
      purpose: string;
      form: { form: { id: string }; placement: { id: string; ownerGroupId: string; audience: string } };
    };
    expect(attendee).toMatchObject({
      purpose: "event_registration",
      form: { placement: { ownerGroupId: fixture.ownerGroupId, audience: "attendee" } },
    });

    const proposalCreate = await request(fixture.ownerLeaderToken, `${base}/proposal_submission`, {
      method: "POST",
      body: JSON.stringify({
        expectedUpdatedAt: attendee.eventUpdatedAt,
        definition: {
          key: `event-proposal-${crypto.randomUUID()}`,
          title: "Proposal questions",
          fields: [{ key: "audience", label: "Audience", fieldType: "text", required: true, sortOrder: 0 }],
        },
      }),
    });
    expect(proposalCreate.status, await proposalCreate.clone().text()).toBe(201);
    const proposal = (await proposalCreate.json()) as {
      eventUpdatedAt: string;
      form: { form: { id: string }; placement: { ownerGroupId: string; audience: string } };
    };
    expect(proposal.form.placement).toMatchObject({ ownerGroupId: fixture.ownerGroupId, audience: "speaker" });

    const listed = await request(
      fixture.ownerLeaderToken,
      `${base}/event_registration/available?q=attendee&sort=title&limit=1`,
    );
    expect(listed.status, await listed.clone().text()).toBe(200);
    expect(await listed.json()).toMatchObject({ forms: [{ id: attendee.form.form.id }], page: { limit: 1, total: 1 } });

    const read = await request(fixture.ownerLeaderToken, `${base}/event_registration`);
    expect(read.status, await read.clone().text()).toBe(200);
    expect(await read.json()).toMatchObject({ form: { form: { id: attendee.form.form.id } } });

    const clear = await request(fixture.ownerLeaderToken, `${base}/event_registration`, {
      method: "PUT",
      body: JSON.stringify({ expectedUpdatedAt: proposal.eventUpdatedAt, formId: null }),
    });
    expect(clear.status, await clear.clone().text()).toBe(200);
    const cleared = (await clear.json()) as { eventUpdatedAt: string; form: null };
    expect(cleared.form).toBeNull();

    const reactivate = await request(fixture.ownerLeaderToken, `${base}/event_registration`, {
      method: "PUT",
      body: JSON.stringify({ expectedUpdatedAt: cleared.eventUpdatedAt, formId: attendee.form.form.id }),
    });
    expect(reactivate.status, await reactivate.clone().text()).toBe(200);
    const reactivated = (await reactivate.json()) as { eventUpdatedAt: string };
    expect(
      await env.DB.prepare("SELECT active FROM form_placements WHERE id = ?").bind(attendee.form.placement.id).first(),
    ).toEqual({ active: 1 });

    const stale = await request(fixture.ownerLeaderToken, `${base}/event_registration`, {
      method: "PUT",
      body: JSON.stringify({ expectedUpdatedAt: cleared.eventUpdatedAt, formId: null }),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "EVENT_FLOW_FORM_CHANGED" } });
    expect(reactivated.eventUpdatedAt).not.toBe(cleared.eventUpdatedAt);

    const invalidPurpose = await request(fixture.ownerLeaderToken, `${base}/survey`);
    expect(invalidPurpose.status).toBe(400);
  });

  /*
   * #38: an event's form takes responses inside an optional window.
   *
   * The window belongs to the placement, so one reusable form placed in two
   * events can open and close on different days. Asserted through the effect
   * that matters — whether the event actually offers the form — rather than
   * by reading the columns back, because a window that is stored and not
   * enforced is not a window.
   */
  it("opens and closes an event form on a submission window, and refuses an impossible one", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    // Anonymous readers see a public event's forms; other events hide them.
    await env.DB.prepare("UPDATE events SET visibility = 'public' WHERE id = ?").bind(created.id).run();
    const base = `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/forms/event_registration`;

    const createdForm = await request(fixture.ownerLeaderToken, base, {
      method: "POST",
      body: JSON.stringify({
        expectedUpdatedAt: created.updatedAt,
        definition: {
          key: `event-window-${crypto.randomUUID()}`,
          title: "Attendee questions",
          fields: [{ key: "topic", label: "Topic", fieldType: "text", required: true, sortOrder: 0 }],
        },
      }),
    });
    expect(createdForm.status, await createdForm.clone().text()).toBe(201);
    const placed = (await createdForm.json()) as {
      eventUpdatedAt: string;
      form: { placement: { id: string; opensAt: string | null; closesAt: string | null } };
    };
    // With no window, the event offers the form.
    expect(placed.form.placement).toMatchObject({ opensAt: null, closesAt: null });
    const formProfile = profileD1Flow(env.DB);
    expect(
      await getActiveFormForEvent(formProfile.db, { id: created.id, source_mode: "portal" }, "event_registration"),
    ).not.toBeNull();
    expect(formProfile.summary().roundTrips).toBe(1);
    const event = await getEventById(env.DB, created.id);
    const configurationProfile = profileD1Flow(env.DB);
    const configuration = await getEventRegistrationConfiguration(configurationProfile.db, event, "event_registration");
    expect(configuration.form?.placement?.id).toBe(placed.form.placement.id);
    expect(configurationProfile.summary().roundTrips).toBe(1);
    for (const purpose of ["event_registration", "proposal_submission"]) {
      const response = await callApi(env, `/api/v1/events/${event.slug}/forms/placements/${purpose}`, undefined, {
        maxRoundTrips: 1,
      });
      expect(response.status).toBe(200);
      const publicConfiguration = eventFormsResponseSchema.parse(await response.json());
      expect(publicConfiguration.form?.placement?.id ?? null).toBe(
        purpose === "event_registration" ? placed.form.placement.id : null,
      );
    }

    // Registration that has not opened yet: the form exists for management
    // and is not offered to a reader.
    const scheduled = await request(fixture.ownerLeaderToken, base, {
      method: "PATCH",
      body: JSON.stringify({ expectedUpdatedAt: placed.eventUpdatedAt, opensAt: "2099-01-01T00:00:00.000Z" }),
    });
    expect(scheduled.status, await scheduled.clone().text()).toBe(200);
    const scheduledBody = (await scheduled.json()) as {
      eventUpdatedAt: string;
      form: { placement: { opensAt: string | null } };
    };
    expect(scheduledBody.form.placement.opensAt).toBe("2099-01-01T00:00:00.000Z");
    expect(
      await getActiveFormForEvent(env.DB, { id: created.id, source_mode: "portal" }, "event_registration"),
    ).toBeNull();
    // And management can still see what it configured.
    const managementRead = await request(fixture.ownerLeaderToken, base);
    expect((await managementRead.json()) as unknown).toMatchObject({
      form: { placement: { opensAt: "2099-01-01T00:00:00.000Z" } },
    });

    // Registration that has closed: same shape, other end.
    const closed = await request(fixture.ownerLeaderToken, base, {
      method: "PATCH",
      body: JSON.stringify({
        expectedUpdatedAt: scheduledBody.eventUpdatedAt,
        opensAt: null,
        closesAt: "2000-01-01T00:00:00.000Z",
      }),
    });
    expect(closed.status, await closed.clone().text()).toBe(200);
    const closedBody = (await closed.json()) as { eventUpdatedAt: string };
    expect(
      await getActiveFormForEvent(env.DB, { id: created.id, source_mode: "portal" }, "event_registration"),
    ).toBeNull();

    // Cleared, it takes responses again — a window is not a one-way door.
    const reopened = await request(fixture.ownerLeaderToken, base, {
      method: "PATCH",
      body: JSON.stringify({ expectedUpdatedAt: closedBody.eventUpdatedAt, opensAt: null, closesAt: null }),
    });
    expect(reopened.status, await reopened.clone().text()).toBe(200);
    const reopenedBody = (await reopened.json()) as { eventUpdatedAt: string };
    expect(
      await getActiveFormForEvent(env.DB, { id: created.id, source_mode: "portal" }, "event_registration"),
    ).not.toBeNull();

    // A close that is not after its open is refused rather than stored.
    const impossible = await request(fixture.ownerLeaderToken, base, {
      method: "PATCH",
      body: JSON.stringify({
        expectedUpdatedAt: reopenedBody.eventUpdatedAt,
        opensAt: fixtureDate("2030-06-01T12:00:00.000Z"),
        closesAt: fixtureDate("2030-06-01T09:00:00.000Z"),
      }),
    });
    expect([400, 422]).toContain(impossible.status);
    expect(
      await getActiveFormForEvent(env.DB, { id: created.id, source_mode: "portal" }, "event_registration"),
    ).not.toBeNull();

    // A stale event revision conflicts rather than overwriting somebody's
    // concurrent change — the same optimistic check the selection uses.
    const stale = await request(fixture.ownerLeaderToken, base, {
      method: "PATCH",
      body: JSON.stringify({ expectedUpdatedAt: created.updatedAt, closesAt: fixtureDate("2031-01-01T00:00:00.000Z") }),
    });
    expect(stale.status).toBe(409);
  });

  it("uses event ownership for delegated form management and fails closed for malformed or stale portal placement state", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    const base = `/api/v1/groups/${fixture.ownerGroupId}/events/${created.id}/forms/event_registration`;
    const createdForm = await request(fixture.ownerLeaderToken, base, {
      method: "POST",
      body: JSON.stringify({
        expectedUpdatedAt: created.updatedAt,
        definition: { key: `owned-${crypto.randomUUID()}`, title: "Owner form", fields: [] },
      }),
    });
    const ownerForm = (await createdForm.json()) as {
      eventUpdatedAt: string;
      form: { form: { id: string }; placement: { id: string } };
    };
    await grantResourceToGroup(env.DB, fixture.administrator, fixture.ownerGroupId, "event", created.id, {
      granteeGroupId: fixture.granteeGroupId,
      capability: "manage",
    });
    const delegatedBase = `/api/v1/groups/${fixture.granteeGroupId}/events/${created.id}/forms/event_registration`;
    const delegatedCatalog = await request(fixture.granteeLeaderToken, `${delegatedBase}/available?q=Owner`);
    expect(delegatedCatalog.status, await delegatedCatalog.clone().text()).toBe(200);
    expect(await delegatedCatalog.json()).toMatchObject({ forms: [{ id: ownerForm.form.form.id }] });

    const detached = await request(fixture.granteeLeaderToken, delegatedBase, {
      method: "PUT",
      body: JSON.stringify({ expectedUpdatedAt: ownerForm.eventUpdatedAt, formId: null }),
    });
    expect(detached.status, await detached.clone().text()).toBe(200);
    const detachedBody = (await detached.json()) as { eventUpdatedAt: string };
    const reattached = await request(fixture.granteeLeaderToken, delegatedBase, {
      method: "PUT",
      body: JSON.stringify({ expectedUpdatedAt: detachedBody.eventUpdatedAt, formId: ownerForm.form.form.id }),
    });
    expect(reattached.status, await reattached.clone().text()).toBe(200);
    expect(
      await env.DB.prepare("SELECT owner_group_id FROM form_placements WHERE id = ?")
        .bind(ownerForm.form.placement.id)
        .first(),
    ).toEqual({ owner_group_id: fixture.ownerGroupId });

    await env.DB.prepare("UPDATE form_placements SET opens_at = '2099-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(ownerForm.form.placement.id)
      .run();
    const managementRead = await request(fixture.ownerLeaderToken, base);
    expect(managementRead.status, await managementRead.clone().text()).toBe(200);
    expect(await managementRead.json()).toMatchObject({ form: { form: { id: ownerForm.form.form.id } } });
    expect(
      await getActiveFormForEvent(env.DB, { id: created.id, source_mode: "portal" }, "event_registration"),
    ).toBeNull();

    await env.DB.prepare("UPDATE form_placements SET opens_at = NULL, owner_group_id = NULL WHERE id = ?")
      .bind(ownerForm.form.placement.id)
      .run();
    expect(
      await getActiveFormForEvent(env.DB, { id: created.id, source_mode: "portal" }, "event_registration"),
    ).toBeNull();
    await expect(
      validateCustomAnswersForSubmission(env.DB, {
        event: { id: created.id, source_mode: "portal" },
        purpose: "event_registration",
        customAnswers: { topic: "must not persist" },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await expect(
      replaceGroupEventForm(
        mutateBeforeNextBatch(env.DB, async () => {
          await env.DB.prepare("UPDATE events SET owner_group_id = ? WHERE id = ?")
            .bind(fixture.granteeGroupId, created.id)
            .run();
        }),
        fixture.ownerLeader,
        fixture.ownerGroupId,
        created.id,
        "proposal_submission",
        detachedBody.eventUpdatedAt,
        null,
      ),
    ).rejects.toMatchObject({ code: "EVENT_FLOW_FORM_CHANGED" });
  });

  it("rejects global placement creation and retargeting for portal event flows", async () => {
    const fixture = await createFixture();
    const created = await createGroupEvent(fixture);
    const adminToken = await createAdminSession(
      env.DB,
      fixture.administrator.id,
      `legacy-admin-${crypto.randomUUID()}`,
    );
    const formId = crypto.randomUUID();
    const formKey = `legacy-event-flow-${crypto.randomUUID()}`;
    await env.DB.prepare(
      `INSERT INTO forms
         (id, key, scope_type, scope_ref, purpose, status, title, description, created_at, updated_at)
       VALUES (?, ?, 'global', NULL, 'event_registration', 'active', 'Legacy flow form', NULL, datetime('now'), datetime('now'))`,
    )
      .bind(formId, formKey)
      .run();

    const createToPortal = await request(adminToken, `/api/v1/forms/${formKey}/placements`, {
      method: "POST",
      body: JSON.stringify({
        contextType: "event",
        contextRef: created.id,
        audience: "attendee",
        active: true,
      }),
    });
    expect(createToPortal.status, await createToPortal.clone().text()).toBe(403);
    expect(await createToPortal.json()).toMatchObject({ error: { code: "PORTAL_EVENT_FORM_MANAGEMENT_REQUIRED" } });

    const placementId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO form_placements
         (id, form_id, owner_group_id, context_type, context_ref, audience, active, opens_at, closes_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'group', ?, 'group_member', 1, NULL, NULL, datetime('now'), datetime('now'))`,
    )
      .bind(placementId, formId, fixture.ownerGroupId)
      .run();
    const retargetToPortal = await request(adminToken, `/api/v1/forms/${formKey}/placements/${placementId}`, {
      method: "PATCH",
      body: JSON.stringify({ contextType: "event", contextRef: created.id, audience: "attendee" }),
    });
    expect(retargetToPortal.status, await retargetToPortal.clone().text()).toBe(403);
    expect(await retargetToPortal.json()).toMatchObject({ error: { code: "PORTAL_EVENT_FORM_MANAGEMENT_REQUIRED" } });
    expect(
      await env.DB.prepare("SELECT context_type, context_ref FROM form_placements WHERE id = ?")
        .bind(placementId)
        .first(),
    ).toEqual({ context_type: "group", context_ref: fixture.ownerGroupId });
  });
});

async function createGroupManagedEventForRace(fixture: Fixture, db: DatabaseLike): Promise<{ eventId: string }> {
  return createGroupManagedEvent(db, fixture.ownerLeader, fixture.ownerGroupId, {
    slug: `group-race-${crypto.randomUUID()}`,
    name: "Profile race",
    timezone: "UTC",
    profileKey: "workshop",
    registrationPolicy: "no_registration",
    inviteLimitAttendee: 5,
  });
}
