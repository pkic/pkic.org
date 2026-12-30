import { rsvpOutboxKeySql } from "../functions/_lib/db/calendar-rsvp-policy";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { runRsvpEnforcer } from "../functions/_lib/services/rsvp-enforcer";
import { fetchRegistrationWithDetails, toRegistrationDetail } from "../functions/_lib/services/registrations/detail";
import { listEventRegistrations } from "../functions/_lib/services/registrations/event-registrations";
import { listDueRsvpEnforcementCandidates } from "../functions/_lib/services/rsvp-enforcement/candidates";
import { buildRsvpDayAction, commitRsvpDayAction } from "../functions/_lib/services/rsvp-enforcement/day-action";
import {
  RSVP_ENFORCEMENT_D1_SAFETY_MARGIN,
  RSVP_ENFORCEMENT_MAX_ACTION_STATEMENTS,
  RSVP_ENFORCEMENT_SELECTION_STATEMENTS,
} from "../assets/shared/constants/rsvp-enforcement";
import { queryAll } from "./helpers/context";
import { resetDb } from "./helpers/reset-db";
import { profileD1Flow } from "./helpers/d1-flow-profile";

import {
  seedTwoDayRegistration,
  recordResponse,
  makeRegistrationActionsDue,
  makeSourceActionDue,
  hoursFromNow,
  testEnv,
} from "./helpers/rsvp-enforcement";

describe("day-scoped RSVP enforcement", () => {
  beforeEach(resetDb);

  it("warns and later downgrades only the declined day atomically", async () => {
    const seeded = await seedTwoDayRegistration();
    await env.DB.prepare("UPDATE events SET settings_json = ? WHERE id = ?")
      .bind(JSON.stringify({ badgeTemplate: { background: "x".repeat(350_000) } }), seeded.eventId)
      .run();
    await recordResponse(seeded, "declined", seeded.dayOneDate, hoursFromNow(-2));

    const profile = profileD1Flow(env.DB, { measurePayloadBytes: true });
    await expect(runRsvpEnforcer(profile.db, testEnv())).resolves.toMatchObject({ warningsSent: 1 });
    for (const query of profile.summary().queries) {
      expect(query.requestBytes).toBeLessThan(100_000);
      expect(query.resultBytes).toBeLessThan(100_000);
    }
    const [warning] = await queryAll<{ warning_sent_at: string; action_due_at: string }>(
      env.DB,
      "SELECT warning_sent_at, action_due_at FROM calendar_rsvp_events WHERE registration_id = ?",
      seeded.registrationId,
    );
    expect(Date.parse(warning.action_due_at)).toBeGreaterThan(Date.parse(warning.warning_sent_at));
    await makeRegistrationActionsDue(seeded.registrationId);
    await expect(runRsvpEnforcer(env.DB, testEnv())).resolves.toMatchObject({ downgradesProcessed: 1 });

    await expect(
      queryAll<{ event_day_id: string; attendance_type: string }>(
        env.DB,
        `SELECT event_day_id, attendance_type FROM registration_day_attendance
         WHERE registration_id = ? ORDER BY event_day_id`,
        seeded.registrationId,
      ),
    ).resolves.toEqual(
      expect.arrayContaining([
        { event_day_id: seeded.dayOneId, attendance_type: "on_demand" },
        { event_day_id: seeded.dayTwoId, attendance_type: "in_person" },
      ]),
    );
    await expect(
      queryAll<{ status: string }>(
        env.DB,
        "SELECT status FROM event_day_waitlist_entries WHERE registration_id = ? AND event_day_id = ?",
        seeded.registrationId,
        seeded.dayOneId,
      ),
    ).resolves.toEqual([{ status: "removed" }]);
    await expect(
      queryAll<{ status: string }>(env.DB, "SELECT status FROM registrations WHERE id = ?", seeded.registrationId),
    ).resolves.toEqual([{ status: "registered" }]);
    await expect(
      queryAll<{ event_day_id: string; to_type: string }>(
        env.DB,
        "SELECT event_day_id, to_type FROM registration_attendance_history WHERE registration_id = ?",
        seeded.registrationId,
      ),
    ).resolves.toEqual([{ event_day_id: seeded.dayOneId, to_type: "on_demand" }]);
    await expect(
      queryAll<{ template_key: string }>(
        env.DB,
        "SELECT template_key FROM email_outbox WHERE recipient_user_id = ? ORDER BY created_at",
        seeded.userId,
      ),
    ).resolves.toEqual([{ template_key: "rsvp_warning" }, { template_key: "rsvp_downgraded" }]);
  });

  it("does not let an acceptance on another day suppress a decline", async () => {
    const seeded = await seedTwoDayRegistration();
    await recordResponse(seeded, "declined", seeded.dayOneDate, hoursFromNow(-3), "decline-day-one");
    await recordResponse(seeded, "accepted", seeded.dayTwoDate, hoursFromNow(-2), "accept-day-two");
    await expect(runRsvpEnforcer(env.DB, testEnv())).resolves.toMatchObject({ warningsSent: 1, ignored: 0 });
  });

  it("supersedes a decline only with a newer acceptance for the same day", async () => {
    const seeded = await seedTwoDayRegistration();
    await recordResponse(seeded, "declined", seeded.dayOneDate, hoursFromNow(-3), "decline-day-one");
    await recordResponse(seeded, "accepted", seeded.dayOneDate, hoursFromNow(-2), "accept-day-one");
    await expect(runRsvpEnforcer(env.DB, testEnv())).resolves.toMatchObject({ warningsSent: 0, ignored: 1 });
    await expect(
      queryAll<{ action_taken: string }>(
        env.DB,
        "SELECT action_taken FROM calendar_rsvp_events WHERE source_message_id = 'decline-day-one'",
      ),
    ).resolves.toEqual([{ action_taken: "ignored_newer_accept" }]);
  });

  it("resets warning and action state when a deduplicated provider message changes status", async () => {
    const seeded = await seedTwoDayRegistration();
    const sourceMessageId = "provider-status-correction";
    await recordResponse(seeded, "declined", seeded.dayOneDate, hoursFromNow(-3), sourceMessageId);
    await makeSourceActionDue(sourceMessageId);

    await recordResponse(seeded, "accepted", seeded.dayOneDate, hoursFromNow(-2), sourceMessageId);

    await expect(
      queryAll<{
        response_status: string;
        warning_sent_at: string | null;
        action_due_at: string | null;
        action_executed_at: string | null;
        action_taken: string | null;
      }>(
        env.DB,
        `SELECT response_status, warning_sent_at, action_due_at, action_executed_at, action_taken
         FROM calendar_rsvp_events WHERE source_message_id = ?`,
        sourceMessageId,
      ),
    ).resolves.toEqual([
      {
        response_status: "accepted",
        warning_sent_at: null,
        action_due_at: null,
        action_executed_at: null,
        action_taken: null,
      },
    ]);
  });

  it("fails closed when a legacy event-level UID is ambiguous", async () => {
    const seeded = await seedTwoDayRegistration();
    await recordResponse(seeded, "declined", null, hoursFromNow(-2));
    await expect(runRsvpEnforcer(env.DB, testEnv())).resolves.toMatchObject({ warningsSent: 0, ignored: 1 });
    await expect(
      queryAll<{ event_day_id: string | null; action_taken: string }>(
        env.DB,
        "SELECT event_day_id, action_taken FROM calendar_rsvp_events",
      ),
    ).resolves.toEqual([{ event_day_id: null, action_taken: "ignored_unresolved_day" }]);
    await expect(
      queryAll<{ action: string }>(
        env.DB,
        "SELECT action FROM audit_log WHERE entity_type = 'calendar_rsvp_event' AND entity_id = (SELECT id FROM calendar_rsvp_events)",
      ),
    ).resolves.toEqual([{ action: "rsvp_candidate_ignored" }]);
  });

  it("records heuristic delivery bounces without releasing a seat", async () => {
    const seeded = await seedTwoDayRegistration();
    await recordResponse(seeded, "bounced", seeded.dayOneDate, hoursFromNow(-1));
    await expect(runRsvpEnforcer(env.DB, testEnv())).resolves.toMatchObject({ bouncesProcessed: 1 });
    await expect(
      queryAll<{ attendance_type: string }>(
        env.DB,
        "SELECT attendance_type FROM registration_day_attendance WHERE registration_id = ? AND event_day_id = ?",
        seeded.registrationId,
        seeded.dayOneId,
      ),
    ).resolves.toEqual([{ attendance_type: "in_person" }]);
  });

  it("removes only the declined day when no fallback is configured", async () => {
    const seeded = await seedTwoDayRegistration();
    await env.DB.prepare("UPDATE event_days SET attendance_options_json = ? WHERE id = ?")
      .bind(JSON.stringify([{ value: "in_person", label: "In person", capacity: 10 }]), seeded.dayOneId)
      .run();
    await recordResponse(seeded, "declined", seeded.dayOneDate, hoursFromNow(-3));
    await makeRegistrationActionsDue(seeded.registrationId);
    await expect(runRsvpEnforcer(env.DB, testEnv())).resolves.toMatchObject({ downgradesProcessed: 1 });
    await expect(
      queryAll<{ event_day_id: string }>(
        env.DB,
        "SELECT event_day_id FROM registration_day_attendance WHERE registration_id = ?",
        seeded.registrationId,
      ),
    ).resolves.toEqual([{ event_day_id: seeded.dayTwoId }]);
    await expect(
      queryAll<{ status: string }>(env.DB, "SELECT status FROM registrations WHERE id = ?", seeded.registrationId),
    ).resolves.toEqual([{ status: "registered" }]);
  });

  it("releases a custom physical option without allocating a capacity-limited fallback", async () => {
    const seeded = await seedTwoDayRegistration();
    await env.DB.prepare("UPDATE event_days SET attendance_options_json=? WHERE id=?")
      .bind(
        JSON.stringify([
          { value: "moon_base", label: "Moon base", accessMode: "physical", capacity: 10 },
          { value: "lunar_stream", label: "Lunar stream", accessMode: "remote", capacity: 1 },
        ]),
        seeded.dayOneId,
      )
      .run();
    await env.DB.prepare(
      "UPDATE registration_day_attendance SET attendance_type='moon_base' WHERE registration_id=? AND event_day_id=?",
    )
      .bind(seeded.registrationId, seeded.dayOneId)
      .run();
    await recordResponse(seeded, "declined", seeded.dayOneDate, hoursFromNow(-3));
    await makeRegistrationActionsDue(seeded.registrationId);
    expect(await runRsvpEnforcer(env.DB, testEnv())).toMatchObject({ downgradesProcessed: 1 });
    expect(
      await queryAll(
        env.DB,
        "SELECT attendance_type FROM registration_day_attendance WHERE registration_id=? AND event_day_id=?",
        seeded.registrationId,
        seeded.dayOneId,
      ),
    ).toEqual([]);
    expect(
      await queryAll(
        env.DB,
        "SELECT from_type,to_type FROM registration_attendance_history WHERE registration_id=? AND event_day_id=?",
        seeded.registrationId,
        seeded.dayOneId,
      ),
    ).toEqual([{ from_type: "moon_base", to_type: "not_attending" }]);
  });

  it("removes the final declined day without canceling the registration", async () => {
    const seeded = await seedTwoDayRegistration();
    await env.DB.prepare("DELETE FROM registration_day_attendance WHERE registration_id = ? AND event_day_id = ?")
      .bind(seeded.registrationId, seeded.dayTwoId)
      .run();
    await env.DB.prepare("UPDATE event_days SET attendance_options_json = ? WHERE id = ?")
      .bind(JSON.stringify([{ value: "in_person", label: "In person", capacity: 10 }]), seeded.dayOneId)
      .run();
    await recordResponse(seeded, "declined", seeded.dayOneDate, hoursFromNow(-3));
    await makeRegistrationActionsDue(seeded.registrationId);

    await expect(runRsvpEnforcer(env.DB, testEnv())).resolves.toMatchObject({ downgradesProcessed: 1 });
    await expect(
      queryAll<{ status: string; cancellation_reason_code: string | null }>(
        env.DB,
        "SELECT status, cancellation_reason_code FROM registrations WHERE id = ?",
        seeded.registrationId,
      ),
    ).resolves.toEqual([{ status: "registered", cancellation_reason_code: null }]);
    await expect(
      queryAll<{ event_day_id: string }>(
        env.DB,
        "SELECT event_day_id FROM registration_day_attendance WHERE registration_id = ?",
        seeded.registrationId,
      ),
    ).resolves.toEqual([]);
  });

  it("does not apply a prepared action after the RSVP row changes to accepted", async () => {
    const seeded = await seedTwoDayRegistration();
    await recordResponse(seeded, "declined", seeded.dayOneDate, hoursFromNow(-3));
    await makeRegistrationActionsDue(seeded.registrationId);

    const candidate = (await listDueRsvpEnforcementCandidates(env.DB, 10)).find(
      (row) => row.response_status === "declined" && row.event_day_id === seeded.dayOneId,
    );
    expect(candidate).toBeDefined();
    const action = await buildRsvpDayAction(env.DB, candidate!);
    await env.DB.prepare("UPDATE calendar_rsvp_events SET response_status = 'accepted' WHERE id = ?")
      .bind(candidate!.id)
      .run();

    await expect(commitRsvpDayAction(env.DB, action.statements)).resolves.toBe(false);
    await expect(
      queryAll<{ attendance_type: string }>(
        env.DB,
        "SELECT attendance_type FROM registration_day_attendance WHERE registration_id = ? AND event_day_id = ?",
        seeded.registrationId,
        seeded.dayOneId,
      ),
    ).resolves.toEqual([{ attendance_type: "in_person" }]);
  });

  it("exposes latest RSVP state independently for each event day in admin detail", async () => {
    const seeded = await seedTwoDayRegistration();
    await recordResponse(seeded, "declined", seeded.dayOneDate, hoursFromNow(-4), "detail-day-one");
    await recordResponse(seeded, "accepted", seeded.dayTwoDate, hoursFromNow(-3), "detail-day-two");
    const row = await fetchRegistrationWithDetails(env.DB, seeded.eventId, seeded.registrationId);
    expect(row).not.toBeNull();
    const detail = toRegistrationDetail(row!);
    expect(detail.rsvpByDay).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event_day_id: seeded.dayOneId, status: "declined" }),
        expect.objectContaining({ event_day_id: seeded.dayTwoId, status: "accepted" }),
      ]),
    );
  });

  it("groups admin registration RSVP summaries by canonical event day", async () => {
    const seeded = await seedTwoDayRegistration();
    await recordResponse(seeded, "declined", seeded.dayOneDate, hoursFromNow(-4), "list-day-one");
    await recordResponse(seeded, "accepted", seeded.dayTwoDate, hoursFromNow(-3), "list-day-two");
    const listed = await listEventRegistrations(env.DB, seeded.eventId, { limit: 10, offset: 0 });
    const registration = listed.registrations.find((item) => item.id === seeded.registrationId);
    expect(registration).toBeDefined();
    const rsvpByDay = JSON.parse(registration!.rsvp_events_json ?? "[]") as Array<{
      event_day_id: string;
      status: string;
    }>;
    expect(rsvpByDay).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event_day_id: seeded.dayOneId, status: "declined" }),
        expect.objectContaining({ event_day_id: seeded.dayTwoId, status: "accepted" }),
      ]),
    );
  });

  it("does not start an RSVP pass when the remaining D1 budget cannot fit its safety margin", async () => {
    const seeded = await seedTwoDayRegistration();
    await recordResponse(seeded, "declined", seeded.dayOneDate, hoursFromNow(-3));
    const insufficientBudget =
      RSVP_ENFORCEMENT_D1_SAFETY_MARGIN +
      RSVP_ENFORCEMENT_SELECTION_STATEMENTS +
      RSVP_ENFORCEMENT_MAX_ACTION_STATEMENTS -
      1;
    await expect(
      runRsvpEnforcer(env.DB, testEnv({ SCHEDULED_D1_QUERY_BUDGET: String(insufficientBudget) })),
    ).resolves.toMatchObject({ examined: 0, limitReached: false });
    await expect(
      queryAll(
        env.DB,
        "SELECT warning_sent_at FROM calendar_rsvp_events WHERE registration_id = ?",
        seeded.registrationId,
      ),
    ).resolves.toEqual([{ warning_sent_at: null }]);
  });

  it("fails closed when the target day has no canonical start time", async () => {
    const seeded = await seedTwoDayRegistration();
    await env.DB.prepare("UPDATE event_days SET starts_at = NULL WHERE id = ?").bind(seeded.dayOneId).run();
    await recordResponse(seeded, "declined", seeded.dayOneDate, hoursFromNow(-3));
    await makeRegistrationActionsDue(seeded.registrationId);
    await expect(runRsvpEnforcer(env.DB, testEnv())).resolves.toMatchObject({
      downgradesProcessed: 0,
      ignored: 1,
    });
    await expect(
      queryAll<{ attendance_type: string }>(
        env.DB,
        "SELECT attendance_type FROM registration_day_attendance WHERE registration_id = ? AND event_day_id = ?",
        seeded.registrationId,
        seeded.dayOneId,
      ),
    ).resolves.toEqual([{ attendance_type: "in_person" }]);
  });

  it("bounds each pass and drains concurrent retries exactly once", async () => {
    const first = await seedTwoDayRegistration();
    const second = await seedTwoDayRegistration();
    await recordResponse(first, "declined", first.dayOneDate, hoursFromNow(-3), "bounded-first");
    await recordResponse(second, "declined", second.dayOneDate, hoursFromNow(-2), "bounded-second");
    const limited = testEnv({ SCHEDULED_RSVP_ENFORCEMENT_LIMIT: "1" });
    await expect(runRsvpEnforcer(env.DB, limited)).resolves.toMatchObject({ examined: 1, limitReached: true });
    await expect(runRsvpEnforcer(env.DB, limited)).resolves.toMatchObject({ examined: 1 });

    await makeSourceActionDue("bounded-first");
    const outcomes = await Promise.all([runRsvpEnforcer(env.DB, limited), runRsvpEnforcer(env.DB, limited)]);
    expect(outcomes.reduce((total, result) => total + result.downgradesProcessed, 0)).toBe(1);
    await expect(
      queryAll<{ total: number }>(
        env.DB,
        `SELECT COUNT(*) AS total FROM email_outbox WHERE idempotency_key IN (SELECT ${rsvpOutboxKeySql("action", "id", "warning_sent_at")} FROM calendar_rsvp_events WHERE source_message_id = 'bounded-first')`,
      ),
    ).resolves.toEqual([{ total: 1 }]);
  });
});
