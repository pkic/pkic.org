import { buildEventAudiencePredicate } from "../functions/_lib/services/events/visibility";
import { readEventAudienceAccess } from "../functions/_lib/services/events/scanner-access";
import { grantAdministrator } from "./helpers/administrator";
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import app from "./helpers/app";
import {
  eventAudienceDetailSchema,
  eventDetailResponseSchema,
  eventManagementDetailResponseSchema,
  eventsAudienceListResponseSchema,
  eventsListQuerySchema,
  eventsListResponseSchema,
} from "../assets/shared/schemas/event-management";
import type { EventVisibility } from "../assets/shared/schemas/event-series";
import { buildOffsetPageSql } from "../functions/_lib/db/pagination";
import { buildEventsPageQuery } from "../functions/_lib/services/events/catalog";
import { fetchViewerEventStates } from "../functions/_lib/services/events/viewer-state";
import { createGroup, joinGroup } from "../functions/_lib/services/groups";
import type { DatabaseLike, StatementLike, UserBackedAuthAdmin } from "../functions/_lib/types";
import { createAdminSession, createMemberSession } from "./helpers/auth";
import { insertUser, insertOrgRepresentative } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";
import { fixtureDate } from "./helpers/fixture-calendar";

async function request(path: string, token?: string): Promise<Response> {
  return app.fetch(
    new Request(`https://app.test${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    }),
    env,
    { passThroughOnException: () => {}, waitUntil: () => {} } as any,
  );
}

/** Parses the audience list projection directly so callers get typed `viewer`/`basePath` access. */
async function requestAudienceList(path: string, token?: string) {
  return eventsAudienceListResponseSchema.parse(await (await request(path, token)).json());
}

/** Parses the audience detail projection directly so callers get typed `viewer`/`basePath` access. */
async function requestAudienceDetail(path: string, token?: string) {
  const body = await (await request(path, token)).json();
  return eventAudienceDetailSchema.parse((body as { event: unknown }).event);
}

async function insertEvent(
  slug: string,
  visibility: EventVisibility,
  ownerGroupId: string | null = null,
  basePath: string | null = null,
) {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO events
       (id, slug, name, timezone, starts_at, ends_at, registration_mode, visibility,
        settings_json, links_json, owner_group_id, profile_key, source_mode, base_path, created_at, updated_at)
     VALUES (?, ?, ?, 'UTC', '${fixtureDate("2027-01-01T10:00:00.000Z")}', '${fixtureDate("2027-01-01T12:00:00.000Z")}',
             'optional', ?, ?, ?, ?, 'workshop', ?, ?, datetime('now'), datetime('now'))`,
  )
    .bind(
      id,
      slug,
      `${slug} event`,
      visibility,
      JSON.stringify({
        location: "Published room",
        virtualUrl: "https://secret.example.test/join",
        internal: "secret",
      }),
      JSON.stringify(["https://example.test/event"]),
      ownerGroupId,
      ownerGroupId ? "portal" : "integration",
      basePath,
    )
    .run();
  return id;
}

/** Registers `userId` on `eventId` and returns the new registration id. */
async function registerUserForEvent(
  eventId: string,
  userId: string,
  status: "pending_email_confirmation" | "registered" | "cancelled" = "registered",
) {
  const registrationId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO registrations
       (id, event_id, user_id, status, source_type, manage_link_secret, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'direct', ?, datetime('now'), datetime('now'))`,
  )
    .bind(registrationId, eventId, userId, status, `manage-${crypto.randomUUID()}`)
    .run();
  return registrationId;
}

/** Adds a configured event day and returns its id. */
async function insertEventDay(eventId: string, dayDate: string, sortOrder: number) {
  const dayId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO event_days (id, event_id, day_date, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`,
  )
    .bind(dayId, eventId, dayDate, sortOrder)
    .run();
  return dayId;
}

/** Records that a registration selected a day, at `in_person` attendance. */
async function insertDayAttendance(registrationId: string, eventDayId: string, attendanceType: string = "in_person") {
  await env.DB.prepare(
    `INSERT INTO registration_day_attendance (id, registration_id, event_day_id, attendance_type, created_at, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`,
  )
    .bind(crypto.randomUUID(), registrationId, eventDayId, attendanceType)
    .run();
}

/** Creates an active day-waitlist row (`waiting` unless given) for the registration on the given day. */
async function insertActiveDayWaitlistEntry(
  eventId: string,
  eventDayId: string,
  registrationId: string,
  userId: string,
  status: "waiting" | "offered" | "accepted" = "waiting",
) {
  await env.DB.prepare(
    `INSERT INTO event_day_waitlist_entries
       (id, event_id, event_day_id, registration_id, user_id, priority_lane, status, position, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'general', ?, 1, datetime('now'), datetime('now'))`,
  )
    .bind(crypto.randomUUID(), eventId, eventDayId, registrationId, userId, status)
    .run();
}

describe("event audience visibility", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("does not infer delegated event access from an authenticated user's registration", async () => {
    const userId = await insertUser(env.DB);
    const eventId = await insertEvent("registered-private", "invitation_only");
    await registerUserForEvent(eventId, userId);
    for (const delegated of [false, true]) {
      const audience = buildEventAudiencePredicate("event", {
        userId,
        ...(delegated
          ? {
              admin: {
                identityType: "user" as const,
                id: userId,
                email: "",
                scopes: ["users:read"],
                scopeRestricted: true,
              },
            }
          : {}),
      });
      const row = await env.DB.prepare(`SELECT 1 AS visible FROM events event WHERE event.id=? AND ${audience.sql}`)
        .bind(eventId, ...audience.bindings)
        .first<{ visible: number }>();
      expect(row?.visible ?? 0).toBe(delegated ? 0 : 1);
    }
  });

  it("filters rows in D1 and projects fields according to the caller's live audience", async () => {
    const adminUserId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO users (id, email, normalized_email, active, created_at, updated_at)
       VALUES (?, 'event-visibility-admin@example.test', 'event-visibility-admin@example.test', 1,
               datetime('now'), datetime('now'))`,
    )
      .bind(adminUserId)
      .run();
    const admin: UserBackedAuthAdmin = {
      identityType: "user",
      id: adminUserId,
      email: "event-visibility-admin@example.test",
      grants: await grantAdministrator(env.DB, adminUserId),
    };
    const group = await createGroup(env.DB, admin, {
      typeKey: "working_group",
      name: `Visibility group ${crypto.randomUUID()}`,
      visibility: "participants",
      eligibilityMode: "open",
    });
    const member = await insertOrgRepresentative(env.DB, {
      category: "A",
      email: `event-visibility-member-${crypto.randomUUID()}@example.test`,
    });
    const memberToken = await createMemberSession(env.DB, member.userId, `event-visibility-${crypto.randomUUID()}`);
    const publicEventId = await insertEvent("public-event", "public");
    await insertEvent("all-member-event", "all_members");
    await insertEvent("group-event", "group_members", group.id);
    const invitationEventId = await insertEvent("invitation-event", "invitation_only");

    const anonymousList = eventsListResponseSchema.parse(await (await request("/api/v1/events")).json());
    expect(anonymousList.events.map((event) => event.slug)).toEqual(["public-event"]);
    expect(anonymousList.page.total).toBe(1);

    const publicDetailResponse = await request("/api/v1/events/public-event");
    expect(publicDetailResponse.status).toBe(200);
    const publicDetail = eventDetailResponseSchema.parse(await publicDetailResponse.json()).event;
    expect(publicDetail).toMatchObject({ slug: "public-event", accessLevel: "public", visibility: "public" });
    expect(publicDetail).not.toHaveProperty("settings");
    expect(publicDetail).not.toHaveProperty("virtualUrl");
    expect(publicDetail).not.toHaveProperty("inviteLimitAttendee");
    expect(publicDetail).not.toHaveProperty("updatedAt");
    expect((await request("/api/v1/events/invitation-event")).status).toBe(404);

    const memberListBeforeJoin = eventsListResponseSchema.parse(
      await (await request("/api/v1/events", memberToken)).json(),
    );
    expect(memberListBeforeJoin.events.map((event) => event.slug).sort()).toEqual(["all-member-event", "public-event"]);

    await joinGroup(env.DB, group.id, {
      actorUserId: member.userId,
      targetUserId: member.userId,
      selection: { mode: "all_eligible", confirmed: true },
      source: "self_service",
      allowManaged: false,
    });
    const memberListAfterJoin = eventsListResponseSchema.parse(
      await (await request("/api/v1/events", memberToken)).json(),
    );
    expect(memberListAfterJoin.events.map((event) => event.slug).sort()).toEqual([
      "all-member-event",
      "group-event",
      "public-event",
    ]);

    await env.DB.prepare(
      `INSERT INTO invites
         (id, event_id, invitee_email, invite_type, link_secret, status, expires_at, created_at)
       SELECT ?, ?, normalized_email, 'attendee', ?, 'sent', '${fixtureDate("2027-01-01T10:00:00.000Z")}', datetime('now')
         FROM users WHERE id = ?`,
    )
      .bind(crypto.randomUUID(), invitationEventId, crypto.randomUUID(), member.userId)
      .run();
    const invitedList = eventsListResponseSchema.parse(await (await request("/api/v1/events", memberToken)).json());
    expect(invitedList.events.map((event) => event.slug).sort()).toEqual([
      "all-member-event",
      "group-event",
      "invitation-event",
      "public-event",
    ]);
    expect(invitedList.page.total).toBe(4);

    const adminToken = await createAdminSession(env.DB, adminUserId, `event-visibility-admin-${crypto.randomUUID()}`);
    const management = eventManagementDetailResponseSchema.parse(
      await (await request("/api/v1/events/public-event", adminToken)).json(),
    ).event;
    expect(management.id).toBe(publicEventId);
    expect(management.settings).toMatchObject({ internal: "secret" });
    expect(management.virtualUrl).toBe("https://secret.example.test/join");

    const visibilityUpdate = await app.fetch(
      new Request("https://app.test/api/v1/events/public-event/settings", {
        method: "PATCH",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ expectedUpdatedAt: management.updatedAt, visibility: "invitation_only" }),
      }),
      env,
      { passThroughOnException: () => {}, waitUntil: () => {} } as any,
    );
    expect(visibilityUpdate.status, await visibilityUpdate.clone().text()).toBe(200);
    expect(eventManagementDetailResponseSchema.parse(await visibilityUpdate.json()).event.visibility).toBe(
      "invitation_only",
    );
    expect((await request("/api/v1/events/public-event")).status).toBe(404);
    expect(
      eventsListResponseSchema.parse(await (await request("/api/v1/events")).json()).events.map((event) => event.slug),
    ).not.toContain("public-event");
  });

  it("does not downgrade an invalid credential to anonymous public access", async () => {
    await insertEvent("public-event", "public");
    const response = await request("/api/v1/events/public-event", "not-a-user-session");
    expect(response.status).toBe(401);
  });

  it("filters meeting series before paging standalone events", async () => {
    const meetingId = await insertEvent("member-meeting", "public");
    await env.DB.prepare("UPDATE events SET profile_key = 'meeting' WHERE id = ?").bind(meetingId).run();
    await env.DB.prepare(
      `INSERT INTO event_series
         (id, event_id, starts_at, recurrence_rule, timezone, duration_minutes, active, created_at, updated_at)
       VALUES (?, ?, '${fixtureDate("2027-01-01T10:00:00.000Z")}', 'FREQ=MONTHLY', 'UTC', 60, 1, datetime('now'), datetime('now'))`,
    )
      .bind(crypto.randomUUID(), meetingId)
      .run();
    await insertEvent("standalone-workshop", "public");

    const standalone = await requestAudienceList("/api/v1/events?kind=standalone&limit=1");
    expect(standalone.events.map((event) => event.slug)).toEqual(["standalone-workshop"]);
    expect(standalone.page.total).toBe(1);
    const series = await requestAudienceList("/api/v1/events?kind=series&limit=1");
    expect(series.events.map((event) => event.slug)).toEqual(["member-meeting"]);
    expect(series.page.total).toBe(1);
  });

  it("keeps undated events out of the upcoming scope but in the unscoped list", async () => {
    await insertEvent("dated-upcoming", "public");
    await insertEvent("end-dated-only", "public");
    await insertEvent("undated", "public");
    // An end date without a start is not a schedule the upcoming scope can place.
    await env.DB.prepare("UPDATE events SET starts_at = NULL WHERE slug = 'end-dated-only'").run();
    await env.DB.prepare("UPDATE events SET starts_at = NULL, ends_at = NULL WHERE slug = 'undated'").run();

    const upcoming = await requestAudienceList("/api/v1/events?from=2026-06-01T00:00:00.000Z");
    expect(upcoming.events.map((event) => event.slug)).toEqual(["dated-upcoming"]);
    expect(upcoming.page.total).toBe(1);

    const unscoped = await requestAudienceList("/api/v1/events");
    expect(unscoped.events.map((event) => event.slug).sort()).toEqual(["dated-upcoming", "end-dated-only", "undated"]);
    expect(unscoped.page.total).toBe(3);
  });

  it("uses the visibility schedule index for anonymous page and count queries", async () => {
    const query = buildEventsPageQuery({ userId: null }, eventsListQuerySchema.parse({ limit: 25, offset: 0 }));
    const { pageSql, countSql, bindings, countBindings } = buildOffsetPageSql(query);
    const [pagePlan, countPlan] = await Promise.all([
      env.DB.prepare(`EXPLAIN QUERY PLAN ${pageSql}`)
        .bind(...bindings, query.limit, query.offset)
        .all<{ detail: string }>(),
      env.DB.prepare(`EXPLAIN QUERY PLAN ${countSql}`)
        .bind(...countBindings)
        .all<{ detail: string }>(),
    ]);
    for (const plan of [pagePlan, countPlan]) {
      const details = plan.results.map((row) => row.detail).join("\n");
      expect(details).toContain("idx_events_visibility_schedule");
      expect(details).not.toContain("SCAN event");
    }
  });
});

describe("event audience viewer state", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("is null for an anonymous caller and does not run the enrichment query", async () => {
    await insertEvent("public-event", "public", null, "/events/public-event/");

    const list = await requestAudienceList("/api/v1/events");
    expect(list.events).toHaveLength(1);
    expect(list.events[0]).toMatchObject({ slug: "public-event", basePath: "/events/public-event/", viewer: null });

    const detail = await requestAudienceDetail("/api/v1/events/public-event");
    expect(detail).toMatchObject({
      basePath: "/events/public-event/",
      viewer: null,
      registrationPath: "/events/public-event/register/",
    });

    let prepareCalls = 0;
    const underlyingDb = env.DB as unknown as DatabaseLike;
    const countingDb: DatabaseLike = {
      prepare(query: string): StatementLike {
        prepareCalls += 1;
        return underlyingDb.prepare(query);
      },
      batch: (statements) => underlyingDb.batch(statements),
    };
    const states = await fetchViewerEventStates(countingDb, null, ["some-event-id"]);
    expect(states.size).toBe(0);
    expect(prepareCalls).toBe(0);
  });

  it("is null for a signed-in caller with no registration on the event", async () => {
    const member = await insertOrgRepresentative(env.DB, { category: "A" });
    const memberToken = await createMemberSession(env.DB, member.userId, `viewer-none-${crypto.randomUUID()}`);
    await insertEvent("public-event", "public");

    const list = await requestAudienceList("/api/v1/events", memberToken);
    expect(list.events[0]).toMatchObject({ slug: "public-event", viewer: null });
  });

  it("links a public page only for a public event, though another event has a base path", async () => {
    const member = await insertOrgRepresentative(env.DB, { category: "A" });
    const memberToken = await createMemberSession(env.DB, member.userId, `viewer-page-${crypto.randomUUID()}`);
    const eventId = await insertEvent("invited-event", "invitation_only", null, "/events/invited-event/");
    await registerUserForEvent(eventId, member.userId);

    const detail = await requestAudienceDetail("/api/v1/events/invited-event", memberToken);
    expect(detail).toMatchObject({ slug: "invited-event", basePath: null });
  });

  it("reports the caller's own registration status, attendance type, and waitlist state", async () => {
    const member = await insertOrgRepresentative(env.DB, { category: "A" });
    const memberToken = await createMemberSession(env.DB, member.userId, `viewer-registered-${crypto.randomUUID()}`);
    const eventId = await insertEvent("registered-event", "invitation_only");
    await registerUserForEvent(eventId, member.userId, "registered");

    const list = await requestAudienceList("/api/v1/events", memberToken);
    const listEvent = list.events.find((event) => event.slug === "registered-event");
    expect(listEvent?.viewer).toEqual({
      registrationStatus: "registered",
      waitlisted: false,
      days: [],
      paymentDue: false,
      paymentProcessing: false,
      paymentUnderReview: false,
      holdsWorkAddress: true,
    });

    const detail = await requestAudienceDetail("/api/v1/events/registered-event", memberToken);
    expect(detail.viewer).toEqual({
      registrationStatus: "registered",
      waitlisted: false,
      days: [],
      paymentDue: false,
      paymentProcessing: false,
      paymentUnderReview: false,
      holdsWorkAddress: true,
    });
  });

  it("tells the viewer whether any verified address is a work address", async () => {
    const member = await insertOrgRepresentative(env.DB, { category: "A", email: "viewer.person@gmail.com" });
    const memberToken = await createMemberSession(env.DB, member.userId, `viewer-work-${crypto.randomUUID()}`);
    const eventId = await insertEvent("personal-event", "invitation_only");
    await registerUserForEvent(eventId, member.userId, "registered");
    const secondary = (verifiedAt: string | null) =>
      env.DB.prepare(
        "INSERT INTO user_emails(id,user_id,email,normalized_email,verified_at,created_at) VALUES(?,?,'viewer.person@organization.example','viewer.person@organization.example',?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
      )
        .bind(crypto.randomUUID(), member.userId, verifiedAt)
        .run();
    const holds = async () =>
      (await requestAudienceDetail("/api/v1/events/personal-event", memberToken)).viewer?.holdsWorkAddress;
    expect(await holds()).toBe(false);
    await secondary(null);
    expect(await holds()).toBe(false);
    await env.DB.prepare("UPDATE user_emails SET verified_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id=?")
      .bind(member.userId)
      .run();
    expect(await holds()).toBe(true);
  });

  it("serializes each day's attendance and whether it holds a seat", async () => {
    const member = await insertOrgRepresentative(env.DB, { category: "A" });
    const memberToken = await createMemberSession(env.DB, member.userId, `viewer-days-${crypto.randomUUID()}`);
    const eventId = await insertEvent("day-event", "invitation_only");
    const registrationId = await registerUserForEvent(eventId, member.userId, "registered");

    const dayOne = await insertEventDay(eventId, fixtureDate("2027-03-01"), 0);
    const dayTwo = await insertEventDay(eventId, fixtureDate("2027-03-02"), 1);
    const dayThree = await insertEventDay(eventId, fixtureDate("2027-03-03"), 2);
    await insertDayAttendance(registrationId, dayOne);
    await insertDayAttendance(registrationId, dayTwo);
    await env.DB.prepare("UPDATE event_days SET attendance_options_json=? WHERE id=?")
      .bind(JSON.stringify([{ value: "moon_lounge", label: "Moon lounge", accessMode: "remote" }]), dayThree)
      .run();
    await insertDayAttendance(registrationId, dayThree, "moon_lounge");
    // An accepted offer holds its seat; a waiting entry does not.
    await insertActiveDayWaitlistEntry(eventId, dayOne, registrationId, member.userId, "accepted");
    await insertActiveDayWaitlistEntry(eventId, dayTwo, registrationId, member.userId);

    const days = [
      { date: fixtureDate("2027-03-01"), attendanceType: "in_person", accessMode: "physical", state: "registered" },
      { date: fixtureDate("2027-03-02"), attendanceType: "in_person", accessMode: "physical", state: "waitlisted" },
      { date: fixtureDate("2027-03-03"), attendanceType: "moon_lounge", accessMode: "remote", state: "registered" },
    ];
    const detail = await requestAudienceDetail("/api/v1/events/day-event", memberToken);
    expect(detail.viewer).toEqual({
      registrationStatus: "registered",
      waitlisted: true,
      days,
      paymentDue: false,
      paymentProcessing: false,
      paymentUnderReview: false,
      holdsWorkAddress: true,
    });

    const list = await requestAudienceList("/api/v1/events", memberToken);
    const listEvent = list.events.find((event) => event.slug === "day-event");
    expect(listEvent?.viewer?.days).toEqual(days);
    expect(listEvent?.viewer?.waitlisted).toBe(true);
  });

  it("treats a cancelled registration as no standing on the event", async () => {
    const member = await insertOrgRepresentative(env.DB, { category: "A" });
    const memberToken = await createMemberSession(env.DB, member.userId, `viewer-cancelled-${crypto.randomUUID()}`);
    const eventId = await insertEvent("cancelled-event", "public");
    await registerUserForEvent(eventId, member.userId, "cancelled");

    const list = await requestAudienceList("/api/v1/events", memberToken);
    const listEvent = list.events.find((event) => event.slug === "cancelled-event");
    expect(listEvent?.viewer).toBeNull();

    const detail = await requestAudienceDetail("/api/v1/events/cancelled-event", memberToken);
    expect(detail.viewer).toBeNull();
  });
});

describe("scoped scanner event discovery", () => {
  beforeEach(async () => {
    await resetDb();
  });
  async function grant(userId: string, permission: string, type: string, id: string) {
    const grantId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO permission_grants(id,user_id,permission,context_type,context_id,created_at) VALUES(?,?,?,?,?,?)",
    )
      .bind(grantId, userId, permission, type, id, new Date().toISOString())
      .run();
    return grantId;
  }
  it.each(["agenda:scan", "agenda:check", "agenda:admit", "agenda:attendance_record", "agenda:badge_print"])(
    "shows only the private event for %s, exposes no roster and removes access after revocation",
    async (permission) => {
      const userId = await insertUser(env.DB);
      const token = await createAdminSession(env.DB, userId, "regular-scanner-discovery");
      const own = await insertEvent("scanner-private", "invitation_only");
      await insertEvent("other-private", "invitation_only");
      const id = await grant(userId, permission, "event", own);
      const list = await requestAudienceList("/api/v1/events", token);
      expect(list.events.map((event) => event.slug)).toEqual(["scanner-private"]);
      const scannerAccess = permission === "agenda:badge_print" ? undefined : { canScan: true, sponsors: [] };
      expect(list.events[0].scannerAccess).toEqual(scannerAccess);
      const detail = await requestAudienceDetail("/api/v1/events/scanner-private", token);
      expect(detail.scannerAccess).toEqual(scannerAccess);
      const raw = JSON.stringify(detail);
      expect(raw).not.toContain("secret.example.test");
      expect(raw).not.toContain("@example.test");
      expect(raw).not.toContain("settings");
      expect((await request("/api/v1/events/other-private", token)).status).toBe(404);
      await env.DB.prepare("UPDATE permission_grants SET revoked_at=? WHERE id=?")
        .bind(new Date().toISOString(), id)
        .run();
      expect((await requestAudienceList("/api/v1/events", token)).events).toEqual([]);
      expect((await request("/api/v1/events/scanner-private", token)).status).toBe(404);
    },
  );
  it("discovers only its canonical active sponsor target and hides it when sponsorship lapses", async () => {
    const userId = await insertUser(env.DB);
    const token = await createAdminSession(env.DB, userId, "regular-lead-discovery");
    const own = await insertEvent("sponsor-private", "invitation_only");
    await insertEvent("other-sponsor-private", "invitation_only");
    const sponsorId = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO sponsorships(id,sponsor_type,event_id,non_member_name,contact_email,pipeline_stage,created_at,updated_at) VALUES(?,'event',?,'Sponsor name','private-contact@example.test','active',?,?)",
    )
      .bind(sponsorId, own, now, now)
      .run();
    const id = await grant(userId, "agenda:leads_capture", "event_sponsor", sponsorId);
    const list = await requestAudienceList("/api/v1/events", token);
    expect(list.events.map((event) => event.slug)).toEqual(["sponsor-private"]);
    expect(list.events[0].scannerAccess).toEqual({
      canScan: false,
      sponsors: [{ id: sponsorId, name: "Sponsor name" }],
    });
    const detail = await requestAudienceDetail("/api/v1/events/sponsor-private", token);
    expect(detail.scannerAccess).toEqual(list.events[0].scannerAccess);
    expect(detail.sponsorLeadAccess).toBe(true);
    expect(JSON.stringify(detail)).not.toContain("private-contact");
    await env.DB.prepare("UPDATE sponsorships SET pipeline_stage='lapsed' WHERE id=?").bind(sponsorId).run();
    expect((await requestAudienceList("/api/v1/events", token)).events).toHaveLength(0);
    await env.DB.prepare("UPDATE sponsorships SET pipeline_stage='active' WHERE id=?").bind(sponsorId).run();
    await env.DB.prepare("UPDATE permission_grants SET revoked_at=? WHERE id=?").bind(now, id).run();
    expect((await requestAudienceList("/api/v1/events", token)).events).toEqual([]);
  });
  it("lets a verified sponsor mailbox contact discover only its invitation-only event", async () => {
    const userId = await insertUser(env.DB, "contact@synthetic.test");
    const token = await createAdminSession(env.DB, userId, "sponsor-mailbox-discovery");
    const own = await insertEvent("mailbox-private", "invitation_only");
    await insertEvent("other-mailbox-private", "invitation_only");
    const sponsorId = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO sponsorships(id,sponsor_type,event_id,non_member_name,contact_email,pipeline_stage,created_at,updated_at) VALUES(?,'event',?,'Mailbox sponsor','contact@synthetic.test','active',?,?)",
    )
      .bind(sponsorId, own, now, now)
      .run();
    expect((await requestAudienceList("/api/v1/events", token)).events).toEqual([]);
    await env.DB.prepare("UPDATE users SET email_verified_at=? WHERE id=?").bind(now, userId).run();
    const list = await requestAudienceList("/api/v1/events", token);
    expect(list.events.map((event) => event.slug)).toEqual(["mailbox-private"]);
    expect(list.events[0]?.sponsorLeadAccess).toBe(true);
    const access = await readEventAudienceAccess(
      env.DB,
      { userId, scannerGrants: [], admin: { identityType: "user", id: userId, email: "contact@synthetic.test" } },
      [own],
    );
    expect(access.get(own)?.sponsorLeadAccess).toBe(true);
    expect(access.get(own)?.scannerAccess?.sponsors ?? []).toEqual([]);
    expect((await request("/api/v1/events/other-mailbox-private", token)).status).toBe(404);
  });
  it.each(["agenda:leads_view", "agenda:leads_export", "agenda:leads_capture"])(
    "discovers contacts only for an exact active view/export scope, independent of %s capture access",
    async (permission) => {
      const userId = await insertUser(env.DB);
      const token = await createAdminSession(env.DB, userId, "regular-contacts-discovery");
      const own = await insertEvent("contacts-private", "invitation_only");
      const other = await insertEvent("contacts-other", "public");
      await insertEvent("contacts-unavailable", "invitation_only");
      // Keep the session eligible after revoking its sponsor grant, so false is
      // a real fresh metadata projection rather than an authentication failure.
      await grant(userId, "agenda:scan", "event", other);
      const sponsorId = crypto.randomUUID();
      const now = new Date().toISOString();
      await env.DB.prepare(
        "INSERT INTO sponsorships(id,sponsor_type,event_id,non_member_name,contact_email,pipeline_stage,created_at,updated_at) VALUES(?,'event',?,'Contacts sponsor','private-contact@example.test','active',?,?)",
      )
        .bind(sponsorId, own, now, now)
        .run();
      const grantId = await grant(userId, permission, "event_sponsor", sponsorId);
      const list = await requestAudienceList("/api/v1/events", token);
      const ownRow = list.events.find((event) => event.id === own);
      expect(ownRow?.sponsorLeadAccess).toBe(true);
      expect(list.events.find((event) => event.id === other)?.sponsorLeadAccess).toBe(false);
      const detail = await requestAudienceDetail("/api/v1/events/contacts-private", token);
      expect(detail.sponsorLeadAccess).toBe(ownRow?.sponsorLeadAccess);
      expect(detail.scannerAccess).toEqual(
        permission === "agenda:leads_capture"
          ? { canScan: false, sponsors: [{ id: sponsorId, name: "Contacts sponsor" }] }
          : undefined,
      );
      expect(JSON.stringify(detail)).not.toMatch(/private-contact|secret\.example|settings/);
      expect((await request("/api/v1/events/contacts-unavailable", token)).status).toBe(404);
      expect((await request("/api/v1/events/contacts-private")).status).toBe(404);

      // Public metadata remains readable after sponsorship termination, but
      // neither the contacts nor the scanner discovery capability survives.
      await env.DB.prepare("UPDATE events SET visibility='public' WHERE id=?").bind(own).run();
      await env.DB.prepare("UPDATE sponsorships SET pipeline_stage='lapsed' WHERE id=?").bind(sponsorId).run();
      const ended = await requestAudienceDetail("/api/v1/events/contacts-private", token);
      expect(ended.sponsorLeadAccess).toBe(false);
      expect(ended.scannerAccess).toBeUndefined();
      await env.DB.prepare("UPDATE sponsorships SET pipeline_stage='active' WHERE id=?").bind(sponsorId).run();
      await env.DB.prepare("UPDATE permission_grants SET revoked_at=? WHERE id=?").bind(now, grantId).run();
      const revoked = await requestAudienceDetail("/api/v1/events/contacts-private", token);
      expect(revoked.sponsorLeadAccess).toBe(false);
      expect(revoked.scannerAccess).toBeUndefined();
      const revokedList = await requestAudienceList("/api/v1/events", token);
      expect(revokedList.events.every((event) => !event.sponsorLeadAccess)).toBe(true);
    },
  );
});
