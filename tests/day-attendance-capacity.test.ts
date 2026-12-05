import { ADMINISTRATOR_FIXTURE_USER_SQL } from "./helpers/administrator";
import { describe, expect, it, beforeEach } from "vitest";
import { resetDb } from "./helpers/reset-db";
import { env } from "cloudflare:workers";
import { seedEventAndAdmin, queryAll } from "./helpers/context";
import { getEventBySlug } from "../functions/_lib/services/events";
import {
  admitRegistration,
  createRegistration,
  confirmRegistrationByToken,
  updateRegistrationById,
  updateRegistrationByManageToken,
} from "../functions/_lib/services/registrations";
import { updateRegistrationDayAttendance } from "../functions/_lib/services/registrations/day-attendance-management";
import { promoteDayWaitlistIfCapacity } from "../functions/_lib/services/registrations/day-waitlist";
import { buildCreateRegistration } from "../functions/_lib/services/registrations/create";
import { promoteEventWaitlistWithNotifications } from "../functions/_lib/services/registrations/waitlist-promotions";
import { profileD1Flow } from "./helpers/d1-flow-profile";
import { gateNextBatch } from "./helpers/d1-batch-gate";
import { eventDayReadModels } from "../functions/_lib/services/event-read-models";
import {
  activeDayWaitlistExistsSql,
  loadRegistrationDayStates,
} from "../functions/_lib/services/registrations/day-states";
import { listDayWaitlistForRegistration } from "../functions/_lib/services/registrations/day-waitlist-queries";
import { fetchViewerEventState } from "../functions/_lib/services/events/viewer-state";
import { registrationDaySessionAccessSql } from "../functions/_lib/services/event-participation/session-access";
import { projectAttendeeDayState } from "../functions/_lib/services/event-email-campaign/attendance-projection";
import { buildAttendanceEmailData } from "../functions/_lib/utils/attendance";
import type { EventDayRecord } from "../functions/_lib/services/event-days";
import { countRegisteredByEventDay, resolveAttendanceOptions } from "../functions/_lib/services/event-days";
import { fixtureDate } from "./helpers/fixture-calendar";

describe("day attendance capacity", () => {
  beforeEach(async () => {
    await resetDb();
  });
  it("retains the legacy default for an empty configuration while honoring an explicitly disabled definition", () => {
    const legacy = resolveAttendanceOptions({ attendance_options_json: "[]", in_person_capacity: 25 });
    expect(legacy.map((option) => option.value)).toEqual(["in_person", "virtual", "on_demand"]);
    expect(legacy[0].capacity).toBe(25);
    expect(
      resolveAttendanceOptions({
        attendance_options_json: JSON.stringify([{ value: "virtual", label: "Virtual", enabled: false }]),
        in_person_capacity: null,
      }),
    ).toEqual([]);
  });
  it.each([
    [999, 1],
    [1000, 0],
    [1001, 0],
  ])("keeps a remaining place distinguishable from full at %s reservations", (registered, percent) => {
    const day: EventDayRecord = {
      id: "tiny-remainder-day",
      event_id: "synthetic-event",
      day_date: fixtureDate("2027-09-01"),
      label: "Day one",
      starts_at: null,
      ends_at: null,
      in_person_capacity: 1000,
      sort_order: 0,
      capacity_revision: 0,
      attendance_options_json: JSON.stringify([{ value: "in_person", label: "In person", capacity: 1000 }]),
    };
    const days = eventDayReadModels([day], new Map([[day.id, new Map([["in_person", registered]])]]));
    expect(days[0].attendanceOptions[0].spotsRemainingPercent).toBe(percent);
  });
  it("enforces capacity separately for every configured attendance option", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const date = fixtureDate("2026-12-01");
    const options = [
      { value: "moon_base", label: "Moon base", accessMode: "physical", capacity: 1 },
      { value: "satellite_hub", label: "Satellite hub", accessMode: "physical", capacity: 1 },
      { value: "interactive_stream", label: "Interactive stream", accessMode: "remote", capacity: 1 },
    ];
    await env.DB.prepare(`INSERT INTO event_days (id, event_id, day_date, attendance_options_json, sort_order, created_at, updated_at)
      VALUES ('custom-capacity-day', ?, ?, ?, 1, datetime('now'), datetime('now'))`)
      .bind(eventId, date, JSON.stringify(options))
      .run();
    const event = await getEventBySlug(env.DB, "pqc-2026");
    const missingDayUser = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO users (id, email, normalized_email, active) VALUES (?, ?, ?, 1)")
      .bind(missingDayUser, "no-day@example.test", "no-day@example.test")
      .run();
    await expect(
      createRegistration(env.DB, {
        event,
        userId: missingDayUser,
        sourceType: "direct",
        signingSecret: "test-signing-secret",
      }),
    ).rejects.toMatchObject({ code: "DAY_ATTENDANCE_REQUIRED" });
    const create = async (value: string, index: number) => {
      const userId = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO users (id, email, normalized_email, active) VALUES (?, ?, ?, 1)")
        .bind(userId, `capacity-option-${index}@example.test`, `capacity-option-${index}@example.test`)
        .run();
      return createRegistration(env.DB, {
        event,
        userId,
        dayAttendance: [{ dayDate: date, attendanceType: value }],
        sourceType: "direct",
        signingSecret: "test-signing-secret",
      });
    };
    const moonFirst = await create("moon_base", 1);
    const moonWaiting = await create("moon_base", 2);
    const hubFirst = await create("satellite_hub", 3);
    const streamFirst = await create("interactive_stream", 4);
    const streamWaiting = await create("interactive_stream", 5);
    const sessionAccess = async (registrationId: string) =>
      env.DB.prepare(
        `SELECT ${registrationDaySessionAccessSql("r", "?")} AS access FROM registrations r WHERE r.id = ?`,
      )
        .bind(date, registrationId)
        .first<{ access: string }>();
    const noDayRegistration = crypto.randomUUID();
    await env.DB.prepare(`INSERT INTO registrations
      (id,event_id,user_id,status,source_type,manage_link_secret,created_at,updated_at)
      VALUES (?,?,?,'registered','direct',?,datetime('now'),datetime('now'))`)
      .bind(noDayRegistration, eventId, missingDayUser, crypto.randomUUID())
      .run();
    expect(await sessionAccess(noDayRegistration)).toEqual({ access: "none" });
    expect(
      await env.DB.prepare(
        `SELECT ${registrationDaySessionAccessSql("r", "?")} AS access FROM registrations r WHERE r.id = ?`,
      )
        .bind(fixtureDate("2030-01-01"), noDayRegistration)
        .first(),
    ).toEqual({ access: "none" });
    expect(await sessionAccess(moonFirst.registration.id)).toEqual({ access: "in_person" });
    expect(await sessionAccess(moonWaiting.registration.id)).toEqual({ access: "none" });
    expect(await sessionAccess(streamWaiting.registration.id)).toEqual({ access: "none" });
    const waiting = await queryAll<{ registration_id: string }>(
      env.DB,
      "SELECT registration_id FROM event_day_waitlist_entries WHERE status = 'waiting' ORDER BY registration_id",
    );
    expect(waiting.map((row) => row.registration_id).sort()).toEqual(
      [moonWaiting.registration.id, streamWaiting.registration.id].sort(),
    );
    expect(waiting.map((row) => row.registration_id)).not.toContain(moonFirst.registration.id);
    expect(waiting.map((row) => row.registration_id)).not.toContain(hubFirst.registration.id);
    expect(waiting.map((row) => row.registration_id)).not.toContain(streamFirst.registration.id);
    const counts = async () => (await countRegisteredByEventDay(env.DB, eventId)).get("custom-capacity-day");
    expect(Object.fromEntries((await counts()) ?? [])).toEqual({
      moon_base: 1,
      satellite_hub: 1,
      interactive_stream: 1,
    });

    await updateRegistrationByManageToken(env.DB, {
      manageToken: moonFirst.manageToken,
      action: "cancel",
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    const offer = await promoteDayWaitlistIfCapacity(env.DB, {
      eventId,
      eventDayId: "custom-capacity-day",
      claimWindowHours: 24,
    });
    expect(offer).toMatchObject({ registration_id: moonWaiting.registration.id, status: "offered" });
    expect(await sessionAccess(moonWaiting.registration.id)).toEqual({ access: "none" });
    expect((await counts())?.get("moon_base")).toBe(1);
    await env.DB.prepare(
      "UPDATE event_day_waitlist_entries SET offer_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
    )
      .bind(offer!.id)
      .run();
    expect((await counts())?.get("moon_base") ?? 0).toBe(0);
    await env.DB.prepare("UPDATE event_day_waitlist_entries SET offer_expires_at = ? WHERE id = ?")
      .bind(offer!.offer_expires_at, offer!.id)
      .run();
    const other = await env.DB.prepare("SELECT status FROM event_day_waitlist_entries WHERE registration_id = ?")
      .bind(streamWaiting.registration.id)
      .first<{ status: string }>();
    expect(other?.status).toBe("waiting");
    const confirmed = await confirmRegistrationByToken(env.DB, {
      token: moonWaiting.confirmationToken!,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    await expect(
      updateRegistrationByManageToken(env.DB, {
        manageToken: confirmed.manageToken,
        action: "update",
        dayAttendance: [{ dayDate: date, attendanceType: "satellite_hub" }],
        claimDayWaitlistOffers: [date],
        waitlistClaimWindowHours: 24,
        signingSecret: "test-signing-secret",
      }),
    ).rejects.toMatchObject({ code: "DAY_WAITLIST_OFFER_UNAVAILABLE" });
    expect(
      await env.DB.prepare("SELECT attendance_type FROM registration_day_attendance WHERE registration_id = ?")
        .bind(moonWaiting.registration.id)
        .first(),
    ).toEqual({ attendance_type: "moon_base" });
    await updateRegistrationByManageToken(env.DB, {
      manageToken: confirmed.manageToken,
      action: "update",
      dayAttendance: [{ dayDate: date, attendanceType: "moon_base" }],
      claimDayWaitlistOffers: [date],
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    expect(
      await env.DB.prepare("SELECT status FROM event_day_waitlist_entries WHERE registration_id = ?")
        .bind(moonWaiting.registration.id)
        .first(),
    ).toEqual({ status: "accepted" });
    expect(await sessionAccess(moonWaiting.registration.id)).toEqual({ access: "in_person" });

    const updatedOptions = options.map((option) =>
      option.value === "interactive_stream" ? { ...option, capacity: null } : option,
    );
    await env.DB.prepare("UPDATE event_days SET attendance_options_json = ? WHERE id = 'custom-capacity-day'")
      .bind(JSON.stringify(updatedOptions))
      .run();
    const unlimitedOffer = await promoteDayWaitlistIfCapacity(env.DB, {
      eventId,
      eventDayId: "custom-capacity-day",
      claimWindowHours: 24,
    });
    expect(unlimitedOffer).toMatchObject({ registration_id: streamWaiting.registration.id, status: "offered" });
    expect(await sessionAccess(streamWaiting.registration.id)).toEqual({ access: "none" });
    const confirmedStream = await confirmRegistrationByToken(env.DB, {
      token: streamWaiting.confirmationToken!,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    await updateRegistrationByManageToken(env.DB, {
      manageToken: confirmedStream.manageToken,
      action: "update",
      dayAttendance: [{ dayDate: date, attendanceType: "interactive_stream" }],
      claimDayWaitlistOffers: [date],
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    expect(
      await env.DB.prepare("SELECT status FROM event_day_waitlist_entries WHERE registration_id = ?")
        .bind(streamWaiting.registration.id)
        .first(),
    ).toEqual({ status: "accepted" });
  });

  it("does not offer a place after the waiter's selected option changes", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const firstUser = crypto.randomUUID();
    const secondUser = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO event_days (id,event_id,day_date,attendance_options_json,sort_order,created_at,updated_at)
        VALUES ('custom-offer-race',?,'${fixtureDate("2026-12-01")}',?,1,datetime('now'),datetime('now'))`).bind(
        eventId,
        JSON.stringify([
          { value: "moon", label: "Moon", capacity: 1 },
          { value: "mars", label: "Mars", capacity: 1 },
        ]),
      ),
      ...[firstUser, secondUser].map((id) =>
        env.DB.prepare("INSERT INTO users(id,email,normalized_email,active) VALUES(?,?,?,1)").bind(
          id,
          `${id}@example.test`,
          `${id}@example.test`,
        ),
      ),
    ]);
    const event = await getEventBySlug(env.DB, "pqc-2026");
    const common = {
      event,
      attendanceType: "moon",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "moon" }],
      sourceType: "direct",
      signingSecret: "test-signing-secret",
    };
    const first = await createRegistration(env.DB, { ...common, userId: firstUser });
    const second = await createRegistration(env.DB, { ...common, userId: secondUser });
    await updateRegistrationByManageToken(env.DB, {
      manageToken: first.manageToken,
      action: "cancel",
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    const gate = gateNextBatch(env.DB);
    const promotion = promoteDayWaitlistIfCapacity(gate.db, {
      eventId,
      eventDayId: "custom-offer-race",
      claimWindowHours: 24,
    });
    await gate.reached;
    await env.DB.prepare("UPDATE registration_day_attendance SET attendance_type = 'mars' WHERE registration_id = ?")
      .bind(second.registration.id)
      .run();
    gate.release();
    expect(await promotion).toBeNull();
    expect(
      await env.DB.prepare("SELECT status FROM event_day_waitlist_entries WHERE registration_id = ?")
        .bind(second.registration.id)
        .first(),
    ).toEqual({ status: "waiting" });
  });

  it("rejects a stale final-place plan for an arbitrary configured option", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const firstUser = crypto.randomUUID();
    const secondUser = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO event_days (id,event_id,day_date,attendance_options_json,sort_order,created_at,updated_at)
        VALUES ('custom-race-day',?,'${fixtureDate("2026-12-01")}',?,1,datetime('now'),datetime('now'))`).bind(
        eventId,
        JSON.stringify([{ value: "moon_base", label: "Moon base", accessMode: "remote", capacity: 1 }]),
      ),
      ...[firstUser, secondUser].map((id) =>
        env.DB.prepare("INSERT INTO users(id,email,normalized_email,active) VALUES(?,?,?,1)").bind(
          id,
          `${id}@example.test`,
          `${id}@example.test`,
        ),
      ),
    ]);
    const event = await getEventBySlug(env.DB, "pqc-2026");
    const common = {
      event,
      attendanceType: "moon_base",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "moon_base" }],
      sourceType: "direct",
      signingSecret: "test-signing-secret",
    };
    const [firstPlan, stalePlan] = await Promise.all([
      buildCreateRegistration(env.DB, { ...common, userId: firstUser }),
      buildCreateRegistration(env.DB, { ...common, userId: secondUser }),
    ]);
    await env.DB.batch(firstPlan.statements);
    await expect(env.DB.batch(stalePlan.statements)).rejects.toThrow(/EVENT_DAY_CAPACITY_CHANGED/);
    const second = await createRegistration(env.DB, { ...common, userId: secondUser });
    expect(
      await env.DB.prepare("SELECT status FROM event_day_waitlist_entries WHERE registration_id = ?")
        .bind(second.registration.id)
        .first(),
    ).toEqual({ status: "waiting" });
  });

  it("retries independent options without consuming each other's final places", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    const firstUser = crypto.randomUUID();
    const secondUser = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO event_days(id,event_id,day_date,attendance_options_json,sort_order,created_at,updated_at)
        VALUES('independent-options-day',?,'${fixtureDate("2026-12-01")}',?,1,datetime('now'),datetime('now'))`).bind(
        eventId,
        JSON.stringify([
          { value: "moon", label: "Moon", capacity: 1 },
          { value: "mars", label: "Mars", capacity: 1 },
        ]),
      ),
      ...[firstUser, secondUser].map((id) =>
        env.DB.prepare("INSERT INTO users(id,email,normalized_email,active) VALUES(?,?,?,1)").bind(
          id,
          `${id}@example.test`,
          `${id}@example.test`,
        ),
      ),
    ]);
    const event = await getEventBySlug(env.DB, "pqc-2026");
    const input = (userId: string, value: string) => ({
      event,
      userId,
      attendanceType: value,
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: value }],
      sourceType: "direct",
      signingSecret: "test-signing-secret",
    });
    const [moon, staleMars] = await Promise.all([
      buildCreateRegistration(env.DB, input(firstUser, "moon")),
      buildCreateRegistration(env.DB, input(secondUser, "mars")),
    ]);
    await env.DB.batch(moon.statements);
    await expect(env.DB.batch(staleMars.statements)).rejects.toThrow(/EVENT_DAY_CAPACITY_CHANGED/);
    const mars = await createRegistration(env.DB, input(secondUser, "mars"));
    expect(
      await env.DB.prepare("SELECT status FROM event_day_waitlist_entries WHERE registration_id = ?")
        .bind(mars.registration.id)
        .first(),
    ).toBeNull();
  });

  it("waitlists only the full day instead of rejecting registration", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
        VALUES ('${crypto.randomUUID()}', '${eventId}', '${fixtureDate("2026-12-01")}', 'Day 1', 1, 10, datetime('now'), datetime('now'))
      `),
      env.DB.prepare(`
        INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
        VALUES
          ('${crypto.randomUUID()}', 'attendee-one@example.test', 'attendee-one@example.test', 'Attendee', 'One', datetime('now'), datetime('now')),
          ('${crypto.randomUUID()}', 'attendee-two@example.test', 'attendee-two@example.test', 'Attendee', 'Two', datetime('now'), datetime('now'))
      `),
    ]);

    const event = await getEventBySlug(env.DB, "pqc-2026");

    const firstUser = (
      await queryAll<{ id: string }>(env.DB, "SELECT id FROM users WHERE email = 'attendee-one@example.test'")
    )[0];
    const secondUser = (
      await queryAll<{ id: string }>(env.DB, "SELECT id FROM users WHERE email = 'attendee-two@example.test'")
    )[0];

    await createRegistration(env.DB, {
      event,
      userId: firstUser.id,
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });

    const second = await createRegistration(env.DB, {
      event,
      userId: secondUser.id,
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });

    expect(second.registration.status).toBe("pending_email_confirmation");
    const waitlist = await queryAll<{ status: string; priority_lane: string }>(
      env.DB,
      "SELECT status, priority_lane FROM event_day_waitlist_entries WHERE registration_id = ?",
      [second.registration.id],
    );
    expect(waitlist).toHaveLength(1);
    expect(waitlist[0].status).toBe("waiting");
    expect(waitlist[0].priority_lane).toBe("general");
  });

  it("removes a pending day waitlist when confirmation becomes role-capacity-exempt", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
         VALUES ('role-exempt-day', ?, '${fixtureDate("2026-12-01")}', 'Day 1', 1, 0, datetime('now'), datetime('now'))`,
      ).bind(eventId),
      env.DB.prepare(
        `INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
         VALUES
           ('role-exempt-holder', 'role-exempt-holder@example.test', 'role-exempt-holder@example.test', 'Seat', 'Holder', datetime('now'), datetime('now')),
           ('role-exempt-pending', 'role-exempt-pending@example.test', 'role-exempt-pending@example.test', 'Role', 'Exempt', datetime('now'), datetime('now'))`,
      ),
    ]);

    const event = await getEventBySlug(env.DB, "pqc-2026");
    const holder = await createRegistration(env.DB, {
      event,
      userId: "role-exempt-holder",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    await confirmRegistrationByToken(env.DB, {
      token: holder.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    const pending = await createRegistration(env.DB, {
      event,
      userId: "role-exempt-pending",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    await expect(
      queryAll<{ status: string }>(env.DB, "SELECT status FROM event_day_waitlist_entries WHERE registration_id = ?", [
        pending.registration.id,
      ]),
    ).resolves.toEqual([{ status: "waiting" }]);

    await env.DB.prepare(
      `INSERT INTO event_participants (
         id, event_id, user_id, role, subrole, status, source_type, source_ref, created_at, updated_at
       ) VALUES ('role-exempt-participant', ?, 'role-exempt-pending', 'speaker', NULL, 'active', 'test', 'role-exempt', datetime('now'), datetime('now'))`,
    )
      .bind(eventId)
      .run();

    const confirmed = await confirmRegistrationByToken(env.DB, {
      token: pending.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    expect(confirmed.registration).not.toHaveProperty("capacity_exempt_in_person");

    await expect(
      queryAll<{ status: string; reason_code: string }>(
        env.DB,
        "SELECT status, reason_code FROM event_day_waitlist_entries WHERE registration_id = ?",
        [pending.registration.id],
      ),
    ).resolves.toEqual([{ status: "removed", reason_code: "capacity_exempt" }]);
    const [decisionAudit] = await queryAll<{ details_json: string }>(
      env.DB,
      `SELECT details_json FROM audit_log
       WHERE entity_id = ? AND action = 'registration_capacity_decision'
       ORDER BY rowid DESC LIMIT 1`,
      [pending.registration.id],
    );
    expect(JSON.parse(decisionAudit.details_json)).toMatchObject({
      decisions: {
        to: [
          {
            dayDate: fixtureDate("2026-12-01"),
            outcome: "admitted",
            reason: "capacity_exempt",
            roleReason: "role:speaker",
            seatsReservedBeforeDecision: 1,
            limit: 1,
          },
        ],
      },
    });

    // Defense in depth for legacy stale rows: an exempt registration must
    // never be selected by promotion even if an old row survives cleanup.
    await env.DB.prepare(
      `UPDATE event_day_waitlist_entries SET status = 'waiting', reason_code = NULL, updated_at = datetime('now')
       WHERE registration_id = ?`,
    )
      .bind(pending.registration.id)
      .run();
    await env.DB.prepare("UPDATE event_days SET in_person_capacity = 2 WHERE id = 'role-exempt-day'").run();

    const promoted = await promoteDayWaitlistIfCapacity(env.DB, {
      eventId,
      eventDayId: "role-exempt-day",
      claimWindowHours: 24,
    });
    expect(promoted).toBeNull();
    await expect(
      queryAll<{ status: string }>(env.DB, "SELECT status FROM event_day_waitlist_entries WHERE registration_id = ?", [
        pending.registration.id,
      ]),
    ).resolves.toEqual([{ status: "waiting" }]);
  });

  it("rejects a stale final-seat plan and rebuilds the losing registration as waitlisted", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
        VALUES ('day-final-seat', '${eventId}', '${fixtureDate("2026-12-01")}', 'Day 1', 1, 10, datetime('now'), datetime('now'))
      `),
      env.DB.prepare(`
        INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
        VALUES
          ('user-final-seat-a', 'final-seat-a@example.test', 'final-seat-a@example.test', 'Final', 'A', datetime('now'), datetime('now')),
          ('user-final-seat-b', 'final-seat-b@example.test', 'final-seat-b@example.test', 'Final', 'B', datetime('now'), datetime('now'))
      `),
    ]);
    await env.DB.prepare(`INSERT INTO referral_codes
      (code, event_id, owner_type, owner_id, created_by_user_id, clicks, conversions, created_at)
      VALUES ('SeatRef123', ?, 'registration', 'referrer-registration', NULL, 0, 0, datetime('now'))`)
      .bind(eventId)
      .run();
    const event = await getEventBySlug(env.DB, "pqc-2026");
    const common = {
      event,
      attendanceType: "in_person" as const,
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      referredByCode: "SeatRef123",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    };

    // Both plans intentionally read the same capacity revision, as two
    // concurrent requests can do before either batch acquires D1's writer.
    const profiles = [profileD1Flow(env.DB), profileD1Flow(env.DB)];
    const [firstPlan, stalePlan] = await Promise.all([
      buildCreateRegistration(profiles[0].db, { ...common, userId: "user-final-seat-a" }),
      buildCreateRegistration(profiles[1].db, { ...common, userId: "user-final-seat-b" }),
    ]);
    for (const profile of profiles) expect(profile.summary().roundTrips).toBe(1);
    await profiles[0].db.batch(firstPlan.statements);
    await expect(profiles[1].db.batch(stalePlan.statements)).rejects.toThrow(/EVENT_DAY_CAPACITY_CHANGED/);

    const rebuilt = await createRegistration(env.DB, { ...common, userId: "user-final-seat-b" });
    expect(
      await queryAll<{ conversions: number }>(env.DB, "SELECT conversions FROM referral_codes WHERE code = ?", [
        "SeatRef123",
      ]),
    ).toEqual([{ conversions: 2 }]);
    const rows = await queryAll<{ registration_id: string; status: string }>(
      env.DB,
      `SELECT registration_id, status
       FROM event_day_waitlist_entries
       WHERE event_day_id = 'day-final-seat' AND status IN ('waiting', 'offered')`,
    );
    expect(rows).toEqual([{ registration_id: rebuilt.registration.id, status: "waiting" }]);

    const confirmedSeats = await queryAll<{ total: number }>(
      env.DB,
      `SELECT COUNT(*) AS total
       FROM registration_day_attendance rda
       LEFT JOIN event_day_waitlist_entries w
         ON w.event_day_id = rda.event_day_id AND w.registration_id = rda.registration_id
        AND w.status IN ('waiting', 'offered')
       WHERE rda.event_day_id = 'day-final-seat'
         AND rda.attendance_type = 'in_person'
         AND w.id IS NULL`,
    );
    expect(Number(confirmedSeats[0].total)).toBe(1);
  });

  it("lets an attendee cancel the whole registration when a selected day is still pending", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
        VALUES ('day-1', '${eventId}', '${fixtureDate("2026-12-01")}', 'Day 1', 1, 10, datetime('now'), datetime('now'))
      `),
      env.DB.prepare(`
        INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
        VALUES
          ('user-1', 'cancel-one@example.test', 'cancel-one@example.test', 'Cancel', 'One', datetime('now'), datetime('now')),
          ('user-2', 'cancel-two@example.test', 'cancel-two@example.test', 'Cancel', 'Two', datetime('now'), datetime('now'))
      `),
    ]);

    const event = await getEventBySlug(env.DB, "pqc-2026");

    const first = await createRegistration(env.DB, {
      event,
      userId: "user-1",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    await confirmRegistrationByToken(env.DB, {
      token: first.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    const second = await createRegistration(env.DB, {
      event,
      userId: "user-2",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    const confirmedSecond = await confirmRegistrationByToken(env.DB, {
      token: second.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    const cancelled = await updateRegistrationByManageToken(env.DB, {
      manageToken: confirmedSecond.manageToken,
      action: "cancel",
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    expect(cancelled.status).toBe("cancelled");

    const waitlist = await queryAll<{ status: string }>(
      env.DB,
      "SELECT status FROM event_day_waitlist_entries WHERE registration_id = ?",
      [second.registration.id],
    );
    expect(waitlist[0].status).toBe("removed");
  });

  it("requires an explicit claim before accepting an offered day", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
        VALUES ('day-1', '${eventId}', '${fixtureDate("2026-12-01")}', 'Day 1', 1, 10, datetime('now'), datetime('now'))
      `),
      env.DB.prepare(`
        INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
        VALUES
          ('user-1', 'capacity-up-one@example.test', 'capacity-up-one@example.test', 'Capacity', 'One', datetime('now'), datetime('now')),
          ('user-2', 'capacity-up-two@example.test', 'capacity-up-two@example.test', 'Capacity', 'Two', datetime('now'), datetime('now'))
      `),
    ]);

    const event = await getEventBySlug(env.DB, "pqc-2026");

    const first = await createRegistration(env.DB, {
      event,
      userId: "user-1",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    await confirmRegistrationByToken(env.DB, {
      token: first.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    const second = await createRegistration(env.DB, {
      event,
      userId: "user-2",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    const confirmedSecond = await confirmRegistrationByToken(env.DB, {
      token: second.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    await env.DB.prepare(
      "UPDATE event_days SET in_person_capacity = 2, updated_at = datetime('now') WHERE id = 'day-1'",
    ).run();

    const promoted = await promoteDayWaitlistIfCapacity(env.DB, {
      eventId,
      eventDayId: "day-1",
      claimWindowHours: 24,
    });

    expect(promoted?.registration_id).toBe(second.registration.id);
    expect(promoted?.status).toBe("offered");

    const beforeClaim = await queryAll<{ status: string }>(
      env.DB,
      "SELECT status FROM event_day_waitlist_entries WHERE registration_id = ?",
      [second.registration.id],
    );
    expect(beforeClaim[0].status).toBe("offered");

    await updateRegistrationByManageToken(env.DB, {
      manageToken: confirmedSecond.manageToken,
      action: "update",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    const afterUnrelatedUpdate = await queryAll<{ status: string }>(
      env.DB,
      "SELECT status FROM event_day_waitlist_entries WHERE registration_id = ?",
      [second.registration.id],
    );
    expect(afterUnrelatedUpdate[0].status).toBe("offered");

    await updateRegistrationByManageToken(env.DB, {
      manageToken: confirmedSecond.manageToken,
      action: "update",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      claimDayWaitlistOffers: [fixtureDate("2026-12-01")],
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    const afterExplicitClaim = await queryAll<{ status: string }>(
      env.DB,
      "SELECT status FROM event_day_waitlist_entries WHERE registration_id = ?",
      [second.registration.id],
    );
    expect(afterExplicitClaim[0].status).toBe("accepted");
  });

  it("lets an admin return an admitted day to the capacity-managed waitlist", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
        VALUES ('day-admin-return', '${eventId}', '${fixtureDate("2026-12-01")}', 'Day 1', 1, 10, datetime('now'), datetime('now'))
      `),
      env.DB.prepare(`
        INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
        VALUES
          ('user-admin-holder', 'admin-holder@example.test', 'admin-holder@example.test', 'Seat', 'Holder', datetime('now'), datetime('now')),
          ('user-admin-return', 'admin-return@example.test', 'admin-return@example.test', 'Admin', 'Return', datetime('now'), datetime('now'))
      `),
    ]);
    const event = await getEventBySlug(env.DB, "pqc-2026");
    const holder = await createRegistration(env.DB, {
      event,
      userId: "user-admin-holder",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    await confirmRegistrationByToken(env.DB, {
      token: holder.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    const attendee = await createRegistration(env.DB, {
      event,
      userId: "user-admin-return",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "virtual" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    await confirmRegistrationByToken(env.DB, {
      token: attendee.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    const admin = (await queryAll<{ id: string; email: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL))[0];
    await updateRegistrationDayAttendance(env.DB, {
      event,
      registrationId: attendee.registration.id,
      change: { action: "in_person", dayDates: [fixtureDate("2026-12-01")] },
      appBaseUrl: "https://example.test",
      actorUserId: admin.id,
    });
    const beforeOverride = await queryAll<{ status: string }>(
      env.DB,
      "SELECT status FROM event_day_waitlist_entries WHERE registration_id = ? AND event_day_id = 'day-admin-return'",
      [attendee.registration.id],
    );
    expect(beforeOverride).toEqual([{ status: "waiting" }]);
    await admitRegistration(env.DB, {
      registrationId: attendee.registration.id,
      event,
      dayDates: [fixtureDate("2026-12-01")],
      mode: "capacity_exempt",
      reason: "Approved exception",
      actorUserId: admin.id,
      appBaseUrl: "https://example.test",
    });

    await updateRegistrationDayAttendance(env.DB, {
      event,
      registrationId: attendee.registration.id,
      change: { action: "waitlist", dayDates: [fixtureDate("2026-12-01")] },
      appBaseUrl: "https://example.test",
      actorUserId: admin.id,
    });

    const waitlist = await queryAll<{ status: string }>(
      env.DB,
      "SELECT status FROM event_day_waitlist_entries WHERE registration_id = ? AND event_day_id = 'day-admin-return'",
      [attendee.registration.id],
    );
    expect(waitlist).toEqual([{ status: "waiting" }]);
  });

  it("scopes an admin capacity override to the admitted day", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
        VALUES
          ('day-admin-a', '${eventId}', '${fixtureDate("2026-12-01")}', 'Day A', 1, 10, datetime('now'), datetime('now')),
          ('day-admin-b', '${eventId}', '${fixtureDate("2026-12-02")}', 'Day B', 1, 20, datetime('now'), datetime('now'))
      `),
      env.DB.prepare(`
        INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
        VALUES
          ('user-holder-a', 'holder-a@example.test', 'holder-a@example.test', 'Holder', 'A', datetime('now'), datetime('now')),
          ('user-holder-b', 'holder-b@example.test', 'holder-b@example.test', 'Holder', 'B', datetime('now'), datetime('now')),
          ('user-day-scoped', 'day-scoped@example.test', 'day-scoped@example.test', 'Day', 'Scoped', datetime('now'), datetime('now'))
      `),
    ]);
    const event = await getEventBySlug(env.DB, "pqc-2026");
    for (const [userId, dayDate] of [
      ["user-holder-a", fixtureDate("2026-12-01")],
      ["user-holder-b", fixtureDate("2026-12-02")],
    ] as const) {
      const holder = await createRegistration(env.DB, {
        event,
        userId,
        dayAttendance: [{ dayDate, attendanceType: "in_person" }],
        sourceType: "direct",
        confirmationTtlHours: 48,
        signingSecret: "test-signing-secret",
      });
      await confirmRegistrationByToken(env.DB, {
        token: holder.confirmationToken as string,
        waitlistClaimWindowHours: 24,
        signingSecret: "test-signing-secret",
      });
    }
    const attendee = await createRegistration(env.DB, {
      event,
      userId: "user-day-scoped",
      dayAttendance: [
        { dayDate: fixtureDate("2026-12-01"), attendanceType: "virtual" },
        { dayDate: fixtureDate("2026-12-02"), attendanceType: "virtual" },
      ],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    const confirmed = await confirmRegistrationByToken(env.DB, {
      token: attendee.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    await updateRegistrationByManageToken(env.DB, {
      manageToken: confirmed.manageToken,
      action: "update",
      dayAttendance: [
        { dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" },
        { dayDate: fixtureDate("2026-12-02"), attendanceType: "virtual" },
      ],
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    const [admin] = await queryAll<{ id: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    await admitRegistration(env.DB, {
      registrationId: attendee.registration.id,
      event,
      dayDates: [fixtureDate("2026-12-01")],
      mode: "capacity_exempt",
      reason: "Day A only",
      actorUserId: admin.id,
      appBaseUrl: "https://example.test",
    });

    await updateRegistrationByManageToken(env.DB, {
      manageToken: confirmed.manageToken,
      action: "update",
      dayAttendance: [
        { dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" },
        { dayDate: fixtureDate("2026-12-02"), attendanceType: "in_person" },
      ],
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    const rows = await queryAll<{ day_date: string; status: string; reason_code: string | null }>(
      env.DB,
      `SELECT ed.day_date, w.status, w.reason_code
       FROM event_day_waitlist_entries w
       JOIN event_days ed ON ed.id = w.event_day_id
       WHERE w.registration_id = ?
       ORDER BY ed.day_date`,
      [attendee.registration.id],
    );
    expect(rows).toEqual([
      { day_date: fixtureDate("2026-12-01"), status: "accepted", reason_code: "admin_capacity_exempt" },
      { day_date: fixtureDate("2026-12-02"), status: "waiting", reason_code: null },
    ]);
  });

  it("re-applies day capacity when an admin restores a cancelled registration", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
        VALUES ('day-force-restore', '${eventId}', '${fixtureDate("2026-12-01")}', 'Day 1', 1, 10, datetime('now'), datetime('now'))
      `),
      env.DB.prepare(`
        INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
        VALUES
          ('user-force-target', 'force-target@example.test', 'force-target@example.test', 'Force', 'Target', datetime('now'), datetime('now')),
          ('user-force-holder', 'force-holder@example.test', 'force-holder@example.test', 'Force', 'Holder', datetime('now'), datetime('now'))
      `),
    ]);
    const event = await getEventBySlug(env.DB, "pqc-2026");
    const target = await createRegistration(env.DB, {
      event,
      userId: "user-force-target",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    const confirmedTarget = await confirmRegistrationByToken(env.DB, {
      token: target.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    await updateRegistrationByManageToken(env.DB, {
      manageToken: confirmedTarget.manageToken,
      action: "cancel",
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    const holder = await createRegistration(env.DB, {
      event,
      userId: "user-force-holder",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    await confirmRegistrationByToken(env.DB, {
      token: holder.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    await updateRegistrationById(
      env.DB,
      {
        registrationId: target.registration.id,
        eventId,
        action: "update",
        dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
        waitlistClaimWindowHours: 24,
      },
      "admin:test",
    );

    const rows = await queryAll<{ status: string }>(
      env.DB,
      "SELECT status FROM event_day_waitlist_entries WHERE registration_id = ? AND event_day_id = 'day-force-restore'",
      [target.registration.id],
    );
    expect(rows).toEqual([{ status: "waiting" }]);
  });

  it("keeps existing confirmed days when claiming another day's waitlist offer", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
        VALUES
          ('day-tue', '${eventId}', '${fixtureDate("2026-12-01")}', 'Tuesday', 1, 10, datetime('now'), datetime('now')),
          ('day-wed', '${eventId}', '${fixtureDate("2026-12-02")}', 'Wednesday', 1, 20, datetime('now'), datetime('now')),
          ('day-thu', '${eventId}', '${fixtureDate("2026-12-03")}', 'Thursday', 1, 30, datetime('now'), datetime('now'))
      `),
      env.DB.prepare(`
        INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
        VALUES
          ('user-tue-holder', 'tue-holder@example.test', 'tue-holder@example.test', 'Tuesday', 'Holder', datetime('now'), datetime('now')),
          ('user-attendee', 'attendee@example.test', 'attendee@example.test', 'Main', 'Attendee', datetime('now'), datetime('now')),
          ('user-thu-other', 'thu-other@example.test', 'thu-other@example.test', 'Thursday', 'Other', datetime('now'), datetime('now'))
      `),
    ]);

    const event = await getEventBySlug(env.DB, "pqc-2026");

    const tueHolder = await createRegistration(env.DB, {
      event,
      userId: "user-tue-holder",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    await confirmRegistrationByToken(env.DB, {
      token: tueHolder.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    const attendee = await createRegistration(env.DB, {
      event,
      userId: "user-attendee",
      dayAttendance: [
        { dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" },
        { dayDate: fixtureDate("2026-12-02"), attendanceType: "in_person" },
        { dayDate: fixtureDate("2026-12-03"), attendanceType: "in_person" },
      ],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    const confirmedAttendee = await confirmRegistrationByToken(env.DB, {
      token: attendee.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    await env.DB.prepare(
      "UPDATE event_days SET in_person_capacity = 2, updated_at = datetime('now') WHERE id = 'day-thu'",
    ).run();
    const thursdayOther = await createRegistration(env.DB, {
      event,
      userId: "user-thu-other",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-03"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    await confirmRegistrationByToken(env.DB, {
      token: thursdayOther.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });
    await env.DB.prepare(
      "UPDATE event_days SET in_person_capacity = 1, updated_at = datetime('now') WHERE id = 'day-thu'",
    ).run();

    await updateRegistrationById(
      env.DB,
      {
        eventId,
        registrationId: tueHolder.registration.id,
        action: "cancel",
        waitlistClaimWindowHours: 24,
      },
      "test",
    );

    await promoteDayWaitlistIfCapacity(env.DB, {
      eventId,
      eventDayId: "day-tue",
      claimWindowHours: 24,
    });

    await updateRegistrationByManageToken(env.DB, {
      manageToken: confirmedAttendee.manageToken,
      action: "update",
      dayAttendance: [
        { dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" },
        { dayDate: fixtureDate("2026-12-02"), attendanceType: "in_person" },
        { dayDate: fixtureDate("2026-12-03"), attendanceType: "in_person" },
      ],
      claimDayWaitlistOffers: [fixtureDate("2026-12-01")],
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    const waitlistRows = await queryAll<{ day_date: string; status: string }>(
      env.DB,
      `SELECT ed.day_date, w.status
       FROM event_day_waitlist_entries w
       JOIN event_days ed ON ed.id = w.event_day_id
       WHERE w.registration_id = ?
       ORDER BY ed.day_date ASC`,
      [attendee.registration.id],
    );

    expect(waitlistRows.find((row) => row.day_date === fixtureDate("2026-12-01"))?.status).toBe("accepted");
    expect(waitlistRows.find((row) => row.day_date === fixtureDate("2026-12-03"))?.status).toBeUndefined();
  });

  it("does not offer the same opened seat to multiple waitlisted attendees", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
        VALUES ('day-1', '${eventId}', '${fixtureDate("2026-12-01")}', 'Day 1', 1, 10, datetime('now'), datetime('now'))
      `),
      env.DB.prepare(`
        INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
        VALUES
          ('user-1', 'reserve-one@example.test', 'reserve-one@example.test', 'Reserve', 'One', datetime('now'), datetime('now')),
          ('user-2', 'reserve-two@example.test', 'reserve-two@example.test', 'Reserve', 'Two', datetime('now'), datetime('now')),
          ('user-3', 'reserve-three@example.test', 'reserve-three@example.test', 'Reserve', 'Three', datetime('now'), datetime('now'))
      `),
    ]);

    const event = await getEventBySlug(env.DB, "pqc-2026");

    for (const userId of ["user-1", "user-2", "user-3"]) {
      const registration = await createRegistration(env.DB, {
        event,
        userId,
        dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
        sourceType: "direct",
        confirmationTtlHours: 48,
        signingSecret: "test-signing-secret",
      });
      await confirmRegistrationByToken(env.DB, {
        token: registration.confirmationToken as string,
        waitlistClaimWindowHours: 24,
        signingSecret: "test-signing-secret",
      });
    }

    await env.DB.prepare(
      "UPDATE event_days SET in_person_capacity = 2, updated_at = datetime('now') WHERE id = 'day-1'",
    ).run();

    const result = await promoteEventWaitlistWithNotifications(env.DB, {
      event,
      appBaseUrl: "https://app.test",
      claimWindowHours: 24,
      source: {
        actorType: "system",
        actorId: null,
        auditAction: "system_waitlist_promoted",
        source: "test",
      },
    });

    expect(result.dayRegistrationOffers).toBe(1);

    const statuses = await queryAll<{ status: string; total: number }>(
      env.DB,
      "SELECT status, COUNT(*) AS total FROM event_day_waitlist_entries WHERE event_day_id = 'day-1' GROUP BY status",
    );
    expect(Number(statuses.find((row) => row.status === "offered")?.total ?? 0)).toBe(1);
    expect(Number(statuses.find((row) => row.status === "waiting")?.total ?? 0)).toBe(1);
  });

  it("keeps a holder whose offer lapsed waiting behind the people who were already waiting", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
        VALUES ('day-1', '${eventId}', '${fixtureDate("2026-12-01")}', 'Day 1', 1, 10, datetime('now'), datetime('now'))
      `),
      env.DB.prepare(`
        INSERT INTO users (id, email, normalized_email, first_name, last_name, created_at, updated_at)
        VALUES
          ('user-1', 'expired-holder@example.test', 'expired-holder@example.test', 'Expired', 'Holder', datetime('now'), datetime('now')),
          ('user-2', 'expired-waiting@example.test', 'expired-waiting@example.test', 'Expired', 'Waiting', datetime('now'), datetime('now')),
          ('user-3', 'expired-backup@example.test', 'expired-backup@example.test', 'Expired', 'Backup', datetime('now'), datetime('now'))
      `),
    ]);

    const event = await getEventBySlug(env.DB, "pqc-2026");

    const holder = await createRegistration(env.DB, {
      event,
      userId: "user-1",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    await confirmRegistrationByToken(env.DB, {
      token: holder.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    const waiting = await createRegistration(env.DB, {
      event,
      userId: "user-2",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    const confirmedWaiting = await confirmRegistrationByToken(env.DB, {
      token: waiting.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    const backup = await createRegistration(env.DB, {
      event,
      userId: "user-3",
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    await confirmRegistrationByToken(env.DB, {
      token: backup.confirmationToken as string,
      waitlistClaimWindowHours: 24,
      signingSecret: "test-signing-secret",
    });

    await updateRegistrationById(
      env.DB,
      {
        eventId: event.id,
        registrationId: holder.registration.id,
        action: "cancel",
        waitlistClaimWindowHours: 24,
      },
      "test",
    );

    await env.DB.prepare(
      `UPDATE event_day_waitlist_entries
       SET status = 'offered', offer_expires_at = datetime('now', '-1 day'), updated_at = datetime('now')
       WHERE registration_id = ?`,
    )
      .bind(waiting.registration.id)
      .run();

    const emailProjection = await projectAttendeeDayState(env.DB, [waiting.registration.id]);
    const emailDays = emailProjection.attendanceByRegistration.get(waiting.registration.id)!;
    const emailWaitlist = emailProjection.waitlistByRegistration.get(waiting.registration.id)!;
    expect(emailWaitlist).toMatchObject([{ status: "expired" }]);
    expect(
      await env.DB.prepare(`SELECT ${activeDayWaitlistExistsSql("r")} AS active FROM registrations r WHERE r.id = ?`)
        .bind(waiting.registration.id)
        .first(),
    ).toEqual({ active: 0 });
    expect(buildAttendanceEmailData(emailDays, emailWaitlist).dayAttendance).toMatchObject([
      { statusLabel: "Offer expired" },
    ]);

    const nextOffer = await promoteDayWaitlistIfCapacity(env.DB, {
      eventId,
      eventDayId: "day-1",
      claimWindowHours: 24,
    });
    expect(nextOffer).toMatchObject({ registration_id: backup.registration.id, status: "offered" });
    expect(
      (await loadRegistrationDayStates(env.DB, [waiting.registration.id])).get(waiting.registration.id),
    ).toMatchObject([{ waitlistStatus: "waiting" }]);
    expect(await listDayWaitlistForRegistration(env.DB, waiting.registration.id)).toMatchObject([
      { status: "waiting" },
    ]);
    expect(await fetchViewerEventState(env.DB, "user-2", eventId)).toMatchObject({
      waitlisted: true,
      days: [{ state: "waitlisted" }],
    });

    await updateRegistrationById(
      env.DB,
      {
        eventId: event.id,
        registrationId: confirmedWaiting.registration.id,
        action: "update",
        dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
        waitlistClaimWindowHours: 24,
      },
      "test",
    );

    const rows = await queryAll<{ registration_id: string; status: string; position: number }>(
      env.DB,
      "SELECT registration_id, status, position FROM event_day_waitlist_entries WHERE event_day_id = 'day-1' ORDER BY position ASC",
    );

    // A lapsed offer releases its seat to the queue: the holder waits again, behind the backup.
    expect(rows.map((row) => row.registration_id)).toEqual([backup.registration.id, waiting.registration.id]);
    expect(rows.find((row) => row.registration_id === waiting.registration.id)?.status).toBe("waiting");
    expect(rows.find((row) => row.registration_id === waiting.registration.id)?.position).toBe(3);
    expect(rows.find((row) => row.registration_id === backup.registration.id)?.position).toBe(2);

    await env.DB.prepare("UPDATE event_day_waitlist_entries SET status = 'expired' WHERE registration_id = ?")
      .bind(waiting.registration.id)
      .run();
    await updateRegistrationById(
      env.DB,
      {
        eventId: event.id,
        registrationId: waiting.registration.id,
        action: "update",
        dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "virtual" }],
        waitlistClaimWindowHours: 24,
      },
      "test",
    );
    expect(await listDayWaitlistForRegistration(env.DB, waiting.registration.id)).toEqual([]);
    expect(
      (await loadRegistrationDayStates(env.DB, [waiting.registration.id])).get(waiting.registration.id),
    ).toMatchObject([{ attendanceType: "virtual", waitlistStatus: null }]);
  });

  it("rejects a stale admin day patch instead of losing another admin's day change", async () => {
    const { eventId } = await seedEventAndAdmin(env.DB);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO event_days
           (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
         VALUES
           ('concurrent-day-a', ?, '${fixtureDate("2026-12-01")}', 'Day A', NULL, 10, datetime('now'), datetime('now')),
           ('concurrent-day-b', ?, '${fixtureDate("2026-12-02")}', 'Day B', NULL, 20, datetime('now'), datetime('now'))`,
      ).bind(eventId, eventId),
      env.DB.prepare(
        `INSERT INTO users
           (id, email, normalized_email, first_name, last_name, created_at, updated_at)
         VALUES ('concurrent-day-user', 'concurrent-days@example.test', 'concurrent-days@example.test',
                 'Concurrent', 'Days', datetime('now'), datetime('now'))`,
      ),
    ]);
    const event = await getEventBySlug(env.DB, "pqc-2026");
    const created = await createRegistration(env.DB, {
      event,
      userId: "concurrent-day-user",
      dayAttendance: [
        { dayDate: fixtureDate("2026-12-01"), attendanceType: "virtual" },
        { dayDate: fixtureDate("2026-12-02"), attendanceType: "virtual" },
      ],
      sourceType: "direct",
      confirmationTtlHours: 48,
      signingSecret: "test-signing-secret",
    });
    const [admin] = await queryAll<{ id: string; email: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL);
    const gate = gateNextBatch(env.DB);
    const stale = updateRegistrationDayAttendance(gate.db, {
      event,
      registrationId: created.registration.id,
      change: { action: "in_person", dayDates: [fixtureDate("2026-12-01")] },
      appBaseUrl: "https://example.test",
      actorUserId: admin.id,
    });
    await gate.reached;

    await updateRegistrationDayAttendance(env.DB, {
      event,
      registrationId: created.registration.id,
      change: { action: "in_person", dayDates: [fixtureDate("2026-12-02")] },
      appBaseUrl: "https://example.test",
      actorUserId: admin.id,
    });
    gate.release();

    await expect(stale).rejects.toMatchObject({ code: "REGISTRATION_CHANGED" });
    expect(
      await queryAll<{ day_date: string; attendance_type: string }>(
        env.DB,
        `SELECT ed.day_date, rda.attendance_type
           FROM registration_day_attendance rda
           JOIN event_days ed ON ed.id = rda.event_day_id
          WHERE rda.registration_id = ?
          ORDER BY ed.day_date`,
        [created.registration.id],
      ),
    ).toEqual([
      { day_date: fixtureDate("2026-12-01"), attendance_type: "virtual" },
      { day_date: fixtureDate("2026-12-02"), attendance_type: "in_person" },
    ]);
  });
});
