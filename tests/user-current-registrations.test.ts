import { grantAdministrator } from "./helpers/administrator";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { currentUserRegistrationsListResponseSchema } from "../assets/shared/schemas/current-user-registrations";
import {
  buildCurrentUserRegistrationsPageQuery,
  listCurrentUserRegistrations,
} from "../functions/_lib/services/registrations/current-user-read-model";
import { buildOffsetPageSql } from "../functions/_lib/db/pagination";
import { callApi } from "./helpers/app";
import { createMemberSession } from "./helpers/auth";
import { insertIndividualMember, insertUser } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";
import { fixtureDate } from "./helpers/fixture-calendar";

async function insertEvent(
  overrides: { slug?: string; name?: string; startsAt?: string; endsAt?: string; timezone?: string } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO events (id, slug, name, timezone, starts_at, ends_at, registration_mode, invite_limit_attendee, settings_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'invite_or_open', 5, '{}', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
  )
    .bind(
      id,
      overrides.slug ?? `current-registrations-${crypto.randomUUID()}`,
      overrides.name ?? "A conference",
      overrides.timezone ?? "UTC",
      overrides.startsAt ?? fixtureDate("2027-06-01T08:00:00.000Z"),
      overrides.endsAt ?? fixtureDate("2027-06-03T18:00:00.000Z"),
    )
    .run();
  return id;
}

async function insertRegistration(
  eventId: string,
  userId: string,
  overrides: { status?: string; attendanceType?: string } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO registrations
       (id, event_id, user_id, status, source_type, manage_link_secret, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'self_service', ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
  )
    .bind(id, eventId, userId, overrides.status ?? "registered", crypto.randomUUID())
    .run();
  return id;
}

async function markActiveDayWaitlisted(eventId: string, registrationId: string, userId: string): Promise<void> {
  const dayId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO event_days (id, event_id, day_date, sort_order, attendance_options_json, created_at, updated_at)
     VALUES (?, ?, '${fixtureDate("2027-06-01")}', 0, '[{"value":"moon_base","label":"Moon outpost","accessMode":"physical"}]', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
  )
    .bind(dayId, eventId)
    .run();
  await env.DB.prepare(
    `INSERT INTO registration_day_attendance (id, registration_id, event_day_id, attendance_type, created_at, updated_at)
     VALUES (?, ?, ?, 'moon_base', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
  )
    .bind(crypto.randomUUID(), registrationId, dayId)
    .run();
  await env.DB.prepare(
    `INSERT INTO event_day_waitlist_entries
       (id, event_id, event_day_id, registration_id, user_id, priority_lane, status, position, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'general', 'waiting', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
  )
    .bind(crypto.randomUUID(), eventId, dayId, registrationId, userId)
    .run();
}

function getAs(token: string, path: string): Promise<Response> {
  return callApi(env, path, { headers: { authorization: `Bearer ${token}` } });
}

beforeEach(resetDb);

describe("GET /api/v1/users/current/registrations", () => {
  it("keeps legacy timestamps from breaking the participation list", async () => {
    const email = "legacy-participation@example.test";
    const { userId } = await insertIndividualMember(env.DB, "H6", email);
    const token = await createMemberSession(env.DB, userId, "legacy-participation-token");
    const eventId = await insertEvent({
      startsAt: `${fixtureDate("2027-06-01")} 08:00:00`,
      endsAt: `${fixtureDate("2027-06-01")} 18:00:00`,
    });
    const id = await insertRegistration(eventId, userId);
    await env.DB.prepare("UPDATE registrations SET created_at = '2026-09-01 12:34:56' WHERE id = ?").bind(id).run();
    const earlierEvent = await insertEvent({
      startsAt: fixtureDate("2027-06-01T07:00:00.000Z"),
      endsAt: fixtureDate("2027-06-01T18:00:00.000Z"),
    });
    const earlier = await insertRegistration(earlierEvent, userId);
    const response = await getAs(token, "/api/v1/users/current/registrations");
    expect(response.status, await response.clone().text()).toBe(200);
    const body = currentUserRegistrationsListResponseSchema.parse(await response.json());
    expect(body.registrations.map((registration) => registration.id)).toEqual([earlier, id]);
    expect(body.registrations[1]).toMatchObject({
      id,
      createdAt: "2026-09-01T12:34:56.000Z",
      event: { startsAt: fixtureDate("2027-06-01T08:00:00.000Z"), endsAt: fixtureDate("2027-06-01T18:00:00.000Z") },
    });
    const filteredResponse = await getAs(
      token,
      `/api/v1/users/current/registrations?from=${fixtureDate("2027-06-01")}T07%3A30%3A00.000Z&to=${fixtureDate("2027-06-01")}T08%3A00%3A00.000Z`,
    );
    expect(filteredResponse.status).toBe(200);
    const filtered = currentUserRegistrationsListResponseSchema.parse(await filteredResponse.json());
    expect(filtered.registrations.map((registration) => registration.id)).toEqual([id]);
    expect(filtered.page.total).toBe(1);
  });

  it("rejects an unauthenticated caller", async () => {
    expect((await callApi(env, "/api/v1/users/current/registrations")).status).toBe(401);
  });

  it("allows a staff-only identity with no member capacity to read its own registrations", async () => {
    const staffOnlyUserId = await insertUser(env.DB, `current-registrations-staff-${crypto.randomUUID()}@example.test`);
    await grantAdministrator(env.DB, staffOnlyUserId);
    const eventId = await insertEvent();
    const registrationId = await insertRegistration(eventId, staffOnlyUserId);
    const token = await createMemberSession(
      env.DB,
      staffOnlyUserId,
      `current-registrations-staff-${crypto.randomUUID()}`,
    );

    const response = await getAs(token, "/api/v1/users/current/registrations");
    expect(response.status, await response.clone().text()).toBe(200);
    const page = currentUserRegistrationsListResponseSchema.parse(await response.json());
    expect(page.registrations.map((r) => r.id)).toEqual([registrationId]);
  });

  it("returns only the caller's own registrations, with waitlisted, pagination, and event-start ordering", async () => {
    const { userId } = await insertIndividualMember(
      env.DB,
      "H6",
      `current-registrations-user-${crypto.randomUUID()}@example.test`,
    );
    const otherUserId = await insertUser(env.DB, `current-registrations-other-${crypto.randomUUID()}@example.test`);
    const token = await createMemberSession(env.DB, userId, `current-registrations-${crypto.randomUUID()}`);

    const earlyEvent = await insertEvent({
      startsAt: fixtureDate("2027-01-01T00:00:00.000Z"),
      endsAt: fixtureDate("2027-01-02T00:00:00.000Z"),
    });
    const lateEvent = await insertEvent({
      startsAt: fixtureDate("2027-12-01T00:00:00.000Z"),
      endsAt: fixtureDate("2027-12-02T00:00:00.000Z"),
    });

    const earlyRegistration = await insertRegistration(earlyEvent, userId);
    const lateRegistration = await insertRegistration(lateEvent, userId, { attendanceType: "virtual" });
    await markActiveDayWaitlisted(lateEvent, lateRegistration, userId);
    // Belongs to a different user entirely — must never appear.
    await insertRegistration(earlyEvent, otherUserId);

    const response = await getAs(token, "/api/v1/users/current/registrations?limit=20&offset=0");
    expect(response.status, await response.clone().text()).toBe(200);
    const page = currentUserRegistrationsListResponseSchema.parse(await response.json());
    expect(page.registrations.map((r) => r.id)).toEqual([earlyRegistration, lateRegistration]);
    expect(page.page.total).toBe(2);

    const early = page.registrations.find((r) => r.id === earlyRegistration)!;
    expect(early.waitlisted).toBe(false);
    expect(early.days).toEqual([]);
    expect(early.status).toBe("registered");
    expect(early.event.startsAt).toBe(fixtureDate("2027-01-01T00:00:00.000Z"));

    const late = page.registrations.find((r) => r.id === lateRegistration)!;
    expect(late.waitlisted).toBe(true);
    expect(late.days).toEqual([
      {
        dayDate: fixtureDate("2027-06-01"),
        label: null,
        attendanceType: "moon_base",
        optionLabel: "Moon outpost",
        waitlistStatus: "waiting",
      },
    ]);
    await env.DB.prepare("UPDATE event_day_waitlist_entries SET status='accepted' WHERE registration_id=?")
      .bind(lateRegistration)
      .run();
    const afterAdmission = await listCurrentUserRegistrations(env.DB, userId, { limit: 20, offset: 0 });
    expect(afterAdmission.registrations.find((r) => r.id === lateRegistration)).toMatchObject({
      waitlisted: false,
      days: [{ attendanceType: "moon_base", waitlistStatus: null }],
    });

    // Parity: the route is a thin wrapper over the service, not a second policy.
    const direct = await listCurrentUserRegistrations(env.DB, userId, { limit: 20, offset: 0 });
    expect(new Set(direct.registrations.map((r) => r.id))).toEqual(new Set(page.registrations.map((r) => r.id)));
    expect(direct.total).toBe(page.page.total);

    // Bounded, deterministic pagination.
    const firstPage = currentUserRegistrationsListResponseSchema.parse(
      await (await getAs(token, "/api/v1/users/current/registrations?limit=1&offset=0")).json(),
    );
    expect(firstPage.registrations).toHaveLength(1);
    expect(firstPage.registrations[0]!.id).toBe(earlyRegistration);
    expect(firstPage.page).toMatchObject({ limit: 1, offset: 0, total: 2, hasMore: true });
    const secondPage = currentUserRegistrationsListResponseSchema.parse(
      await (await getAs(token, "/api/v1/users/current/registrations?limit=1&offset=1")).json(),
    );
    expect(secondPage.registrations[0]!.id).toBe(lateRegistration);
    expect(secondPage.page).toMatchObject({ limit: 1, offset: 1, total: 2, hasMore: false });
  });

  it("filters by from/to on the event's start time", async () => {
    const { userId } = await insertIndividualMember(
      env.DB,
      "H6",
      `current-registrations-range-${crypto.randomUUID()}@example.test`,
    );
    const token = await createMemberSession(env.DB, userId, `current-registrations-range-${crypto.randomUUID()}`);

    const early = await insertEvent({ startsAt: fixtureDate("2027-01-01T00:00:00.000Z") });
    const mid = await insertEvent({ startsAt: fixtureDate("2027-06-01T00:00:00.000Z") });
    const late = await insertEvent({ startsAt: fixtureDate("2027-12-01T00:00:00.000Z") });
    await insertRegistration(early, userId);
    const midRegistration = await insertRegistration(mid, userId);
    await insertRegistration(late, userId);

    const response = await getAs(
      token,
      `/api/v1/users/current/registrations?from=${fixtureDate("2027-03-01T00:00:00.000Z")}&to=${fixtureDate("2027-09-01T00:00:00.000Z")}`,
    );
    const page = currentUserRegistrationsListResponseSchema.parse(await response.json());
    expect(page.registrations.map((r) => r.id)).toEqual([midRegistration]);
  });

  it("filters to one event by its slug", async () => {
    const { userId } = await insertIndividualMember(
      env.DB,
      "H7",
      `current-registrations-slug-${crypto.randomUUID()}@example.test`,
    );
    const token = await createMemberSession(env.DB, userId, `current-registrations-slug-${crypto.randomUUID()}`);
    const wanted = await insertEvent({ slug: "slug-filter-wanted" });
    const other = await insertEvent({ slug: "slug-filter-other" });
    const wantedRegistration = await insertRegistration(wanted, userId);
    await insertRegistration(other, userId);

    const response = await getAs(token, "/api/v1/users/current/registrations?eventSlug=slug-filter-wanted&limit=1");
    const page = currentUserRegistrationsListResponseSchema.parse(await response.json());
    expect(page.registrations.map((r) => r.id)).toEqual([wantedRegistration]);
    expect(page.page.total).toBe(1);
  });
});

describe("buildCurrentUserRegistrationsPageQuery D1 query plan", () => {
  beforeEach(resetDb);

  it.each([
    // idx_registrations_user_event_status(user_id, event_id, status) — user_id-first, the closest
    // existing access path for this feed's WHERE r.user_id = ? filter.
    [{}, "idx_registrations_user_event_status"],
    // One event: the unique slug, then the unique (event_id, user_id) registration.
    [{ eventSlug: "pqc-2026" }, "(event_id=? AND user_id=?)"],
  ] as const)("produces an executable EXPLAIN QUERY PLAN for %o", async (filter, access) => {
    const query = buildCurrentUserRegistrationsPageQuery("some-user-id", { limit: 50, offset: 0, ...filter });
    const { pageSql, countSql, bindings, countBindings } = buildOffsetPageSql(query);
    const [pagePlan, countPlan] = await Promise.all([
      env.DB.prepare(`EXPLAIN QUERY PLAN ${pageSql}`)
        .bind(...bindings, query.limit, query.offset)
        .all(),
      env.DB.prepare(`EXPLAIN QUERY PLAN ${countSql}`)
        .bind(...countBindings)
        .all(),
    ]);
    expect(pagePlan.results.length).toBeGreaterThan(0);
    expect(countPlan.results.length).toBeGreaterThan(0);
    expect(JSON.stringify(pagePlan.results)).toContain(access);
  });
});
