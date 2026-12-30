import { getRegistrationById } from "../functions/_lib/services/registrations/queries";
import { buildRegistrationUpdate } from "../functions/_lib/services/registrations/update-plan";
import { sendRsvpWarning } from "../functions/_lib/services/rsvp-enforcement/signals";
import { mutateBeforeMatchingQuery } from "./helpers/database-races";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRsvpEnforcer } from "../functions/_lib/services/rsvp-enforcer";
import { listDueRsvpEnforcementCandidates } from "../functions/_lib/services/rsvp-enforcement/candidates";
import { buildRsvpDayAction, commitRsvpDayAction } from "../functions/_lib/services/rsvp-enforcement/day-action";
import { rsvpOutboxKey } from "../functions/_lib/db/calendar-rsvp-policy";
import { processOutboxById } from "../functions/_lib/email/outbox";
import { activateTemplateVersion, createTemplateVersion } from "../functions/_lib/email/templates";
import { buildCreateIdentityStatement } from "../functions/_lib/services/membership/identities";
import { seedTwoDayRegistration, recordResponse, hoursFromNow, testEnv } from "./helpers/rsvp-enforcement";
import { queryAll } from "./helpers/context";
import { resetDb } from "./helpers/reset-db";
import { seedWorkflowEmailTemplates } from "./helpers/event-workflow";
import { insertOrganization } from "./helpers/membership";

beforeEach(resetDb);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function fixture() {
  const f = await seedTwoDayRegistration();
  await seedWorkflowEmailTemplates(env.DB, f.userId);
  const template = await createTemplateVersion(env.DB, {
    templateKey: "rsvp_warning",
    content: "Review your registration: {{{manageUrl}}}.",
    subjectTemplate: "Check your plans",
    createdByUserId: f.userId,
  });
  await activateTemplateVersion(env.DB, { templateKey: "rsvp_warning", version: template.version });
  await recordResponse(f, "declined", f.dayOneDate, hoursFromNow(-3), "warning-cycle");
  const provider = vi.fn(async () => new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", provider);
  return { ...f, provider };
}

async function warning(registrationId: string) {
  const rows = await queryAll<{ id: string; recipient_email: string; status: string; idempotency_key: string }>(
    env.DB,
    "SELECT id,recipient_email,status,idempotency_key FROM email_outbox WHERE template_key='rsvp_warning' AND recipient_user_id=(SELECT user_id FROM registrations WHERE id=?) ORDER BY created_at DESC",
    registrationId,
  );
  return rows[0]!;
}

async function makeDue(registrationId: string, status = "sent", sentAt = hoursFromNow(-49)) {
  const [rsvp] = await queryAll<{ id: string }>(
    env.DB,
    "SELECT id FROM calendar_rsvp_events WHERE registration_id=?",
    registrationId,
  );
  const queued = await warning(registrationId);
  const at = hoursFromNow(-49);
  await env.DB.batch([
    env.DB.prepare("UPDATE calendar_rsvp_events SET warning_sent_at=?,action_due_at=? WHERE id=?").bind(
      at,
      hoursFromNow(-1),
      rsvp.id,
    ),
    env.DB.prepare("UPDATE email_outbox SET status=?,created_at=?,sent_at=?,idempotency_key=? WHERE id=?").bind(
      status,
      at,
      sentAt,
      queued.idempotency_key === rsvpOutboxKey("warning", rsvp.id)
        ? queued.idempotency_key
        : rsvpOutboxKey("warning", rsvp.id, at),
      queued.id,
    ),
  ]);
  return queued;
}

async function leavePhysicalAttendance(f: Awaited<ReturnType<typeof fixture>>, change: "cancel" | "leave-day") {
  const registration = await getRegistrationById(env.DB, f.registrationId);
  const update = await buildRegistrationUpdate(
    env.DB,
    registration,
    change === "cancel"
      ? { action: "cancel" }
      : {
          action: "update",
          dayAttendance: [
            { dayDate: f.dayOneDate, attendanceType: "on_demand" },
            { dayDate: f.dayTwoDate, attendanceType: "in_person" },
          ],
        },
  );
  await env.DB.batch(update.statements);
}

async function makeHistoricalWarning(registrationId: string, outboxId: string) {
  const [row] = await queryAll<{ id: string }>(
    env.DB,
    "SELECT id FROM calendar_rsvp_events WHERE registration_id=?",
    registrationId,
  );
  await env.DB.prepare(
    "UPDATE email_outbox SET payload_json=json_remove(payload_json,'$.__rsvpWarning','$.__currentRecipient'),idempotency_key=? WHERE id=?",
  )
    .bind(rsvpOutboxKey("warning", row.id), outboxId)
    .run();
}

async function attendance(registrationId: string, dayId: string) {
  return queryAll(
    env.DB,
    "SELECT attendance_type FROM registration_day_attendance WHERE registration_id=? AND event_day_id=?",
    registrationId,
    dayId,
  );
}

describe("RSVP warnings before attendance enforcement", () => {
  it.each([false, true])(
    "restores a registration without reviving terminal warning work: %s",
    async (processedWhileCanceled) => {
      const f = await fixture();
      await env.DB.prepare("UPDATE registrations SET confirmed_at=? WHERE id=?")
        .bind(hoursFromNow(-4), f.registrationId)
        .run();
      await runRsvpEnforcer(env.DB, testEnv());
      const queued = await warning(f.registrationId);
      await leavePhysicalAttendance(f, "cancel");
      if (processedWhileCanceled) {
        await expect(processOutboxById(env.DB, testEnv(), queued.id)).rejects.toMatchObject({
          code: "CAPABILITY_RESOURCE_STALE",
        });
      }
      const registration = await getRegistrationById(env.DB, f.registrationId);
      const restore = await buildRegistrationUpdate(env.DB, registration, { action: "update" });
      await env.DB.batch(restore.statements);
      expect(await processOutboxById(env.DB, testEnv(), queued.id)).toBe(!processedWhileCanceled);
      expect(f.provider).toHaveBeenCalledTimes(processedWhileCanceled ? 0 : 1);
      await makeDue(f.registrationId, processedWhileCanceled ? "cancelled" : "sent", hoursFromNow(-1));
      expect(await runRsvpEnforcer(env.DB, testEnv())).toMatchObject({ downgradesProcessed: 0 });
      expect(await attendance(f.registrationId, f.dayOneId)).toEqual([{ attendance_type: "in_person" }]);
    },
  );

  for (const change of ["cancel", "leave-day"] as const) {
    it.each([
      { phase: "queued", historical: false },
      { phase: "rendering", historical: false },
      { phase: "queued", historical: true },
      { phase: "rendering", historical: true },
    ])(`suppresses ${change} warnings at $phase with historical context $historical`, async ({ phase, historical }) => {
      const f = await fixture();
      await runRsvpEnforcer(env.DB, testEnv());
      const queued = await warning(f.registrationId);
      if (historical) await makeHistoricalWarning(f.registrationId, queued.id);
      if (phase === "queued") await leavePhysicalAttendance(f, change);
      const db =
        phase === "rendering"
          ? mutateBeforeMatchingQuery(
              env.DB,
              (sql) => sql.includes("FROM email_template_versions etv"),
              () => leavePhysicalAttendance(f, change),
            )
          : env.DB;
      await expect(processOutboxById(db, testEnv(), queued.id)).rejects.toMatchObject({
        code: "CAPABILITY_RESOURCE_STALE",
      });
      expect(f.provider).not.toHaveBeenCalled();
      expect(await processOutboxById(env.DB, testEnv(), queued.id)).toBe(false);
    });

    it(`refuses warning enqueue after a selected registration changes through ${change}`, async () => {
      const f = await fixture();
      const [candidate] = await listDueRsvpEnforcementCandidates(env.DB, 1);
      await leavePhysicalAttendance(f, change);
      expect(await sendRsvpWarning(env.DB, testEnv(), candidate!)).toBe(false);
      expect(await queryAll(env.DB, "SELECT id FROM email_outbox WHERE template_key='rsvp_warning'")).toEqual([]);
    });

    it(`refuses a selected attendance action after ${change}`, async () => {
      const f = await fixture();
      await runRsvpEnforcer(env.DB, testEnv());
      await makeDue(f.registrationId);
      const [candidate] = await listDueRsvpEnforcementCandidates(env.DB, 1);
      await leavePhysicalAttendance(f, change);
      const before = await attendance(f.registrationId, f.dayOneId);
      const history = await queryAll(
        env.DB,
        "SELECT id FROM registration_attendance_history WHERE registration_id=? ORDER BY id",
        f.registrationId,
      );
      const action = await buildRsvpDayAction(env.DB, candidate!);
      expect(await commitRsvpDayAction(env.DB, action.statements)).toBe(false);
      expect(await attendance(f.registrationId, f.dayOneId)).toEqual(before);
      expect(
        await queryAll(
          env.DB,
          "SELECT id FROM registration_attendance_history WHERE registration_id=? ORDER BY id",
          f.registrationId,
        ),
      ).toEqual(history);
    });

    it(`finishes invalidated due work after ${change} without changing attendance`, async () => {
      const f = await fixture();
      await runRsvpEnforcer(env.DB, testEnv());
      await makeDue(f.registrationId);
      await leavePhysicalAttendance(f, change);
      const before = await attendance(f.registrationId, f.dayOneId);
      await expect(runRsvpEnforcer(env.DB, testEnv())).resolves.toMatchObject({
        ignored: 1,
        downgradesProcessed: 0,
      });
      expect(await attendance(f.registrationId, f.dayOneId)).toEqual(before);
      await expect(runRsvpEnforcer(env.DB, testEnv())).resolves.toMatchObject({ examined: 0 });
    });
  }

  it("uses the selected verified address after the primary work representation ends", async () => {
    const f = await fixture();
    const emailId = crypto.randomUUID();
    const email = `${f.userId}@gmail.com`;
    await env.DB.prepare(
      "INSERT INTO user_emails(id,user_id,email,normalized_email,verified_at,created_at) VALUES(?,?,?,?,?,?)",
    )
      .bind(emailId, f.userId, email, email, hoursFromNow(-2), hoursFromNow(-2))
      .run();
    const personal = await buildCreateIdentityStatement(env.DB, {
      userId: f.userId,
      organizationId: null,
      source: "account",
      emailId,
      startImmediately: true,
    });
    await env.DB.batch([personal.statement, ...personal.emailOwnership]);
    const work = await buildCreateIdentityStatement(env.DB, {
      userId: f.userId,
      organizationId: await insertOrganization(env.DB),
      source: "verified_email",
      now: hoursFromNow(-2),
      verifiedEmailDomain: "example.com",
      startImmediately: true,
    });
    await env.DB.batch([work.statement]);
    await env.DB.prepare("UPDATE identities SET ended_at=? WHERE id=?").bind(hoursFromNow(-1), work.identityId).run();
    await env.DB.prepare("UPDATE registrations SET registration_identity_id=? WHERE id=?")
      .bind(personal.identityId, f.registrationId)
      .run();
    await runRsvpEnforcer(env.DB, testEnv());
    const queued = await warning(f.registrationId);
    expect(queued.recipient_email).toBe(email);
    await expect(processOutboxById(env.DB, testEnv(), queued.id)).resolves.toBe(true);
    expect(f.provider).toHaveBeenCalledOnce();
  });

  it("keeps attendance after the warning is canceled by mailbox replacement", async () => {
    const f = await fixture();
    await runRsvpEnforcer(env.DB, testEnv());
    const queued = await warning(f.registrationId);
    await env.DB.prepare(
      "UPDATE users SET email='replacement@gmail.com',normalized_email='replacement@gmail.com' WHERE id=?",
    )
      .bind(f.userId)
      .run();
    await expect(processOutboxById(env.DB, testEnv(), queued.id)).rejects.toMatchObject({
      code: "CAPABILITY_RESOURCE_STALE",
    });
    await env.DB.prepare("UPDATE calendar_rsvp_events SET action_due_at=? WHERE registration_id=?")
      .bind(hoursFromNow(-1), f.registrationId)
      .run();
    expect(await runRsvpEnforcer(env.DB, testEnv())).toMatchObject({ downgradesProcessed: 0 });
    expect(await attendance(f.registrationId, f.dayOneId)).toEqual([{ attendance_type: "in_person" }]);
  });

  it.each(["queued", "failed", "cancelled", "missing"])("does not enforce a %s warning", async (status) => {
    const f = await fixture();
    await runRsvpEnforcer(env.DB, testEnv());
    const queued = await makeDue(f.registrationId, status === "missing" ? "queued" : status);
    if (status === "missing") await env.DB.prepare("DELETE FROM email_outbox WHERE id=?").bind(queued.id).run();
    expect(await runRsvpEnforcer(env.DB, testEnv())).toMatchObject({ downgradesProcessed: 0, examined: 0 });
    expect(await attendance(f.registrationId, f.dayOneId)).toEqual([{ attendance_type: "in_person" }]);
  });

  it("rechecks warning cancellation in the atomic command after selection", async () => {
    const f = await fixture();
    await runRsvpEnforcer(env.DB, testEnv());
    const queued = await makeDue(f.registrationId);
    const [candidate] = await listDueRsvpEnforcementCandidates(env.DB, 1);
    const action = await buildRsvpDayAction(env.DB, candidate!);
    await env.DB.prepare("UPDATE email_outbox SET status='cancelled' WHERE id=?").bind(queued.id).run();
    expect(await commitRsvpDayAction(env.DB, action.statements)).toBe(false);
    expect(await attendance(f.registrationId, f.dayOneId)).toEqual([{ attendance_type: "in_person" }]);
    expect(
      await queryAll(
        env.DB,
        "SELECT id FROM registration_attendance_history WHERE registration_id=?",
        f.registrationId,
      ),
    ).toEqual([]);
  });

  it("allows the full response window after late provider acceptance", async () => {
    const f = await fixture();
    await runRsvpEnforcer(env.DB, testEnv());
    await makeDue(f.registrationId, "delivered", hoursFromNow(-1));
    expect(await runRsvpEnforcer(env.DB, testEnv())).toMatchObject({ downgradesProcessed: 0, examined: 0 });
    await makeDue(f.registrationId, "delivered", hoursFromNow(-49));
    expect(await runRsvpEnforcer(env.DB, testEnv())).toMatchObject({ downgradesProcessed: 1 });
  });

  it("queues a fresh warning after the same provider message is accepted then declined again", async () => {
    const f = await fixture();
    await runRsvpEnforcer(env.DB, testEnv());
    const old = await makeDue(f.registrationId);
    await recordResponse(f, "accepted", f.dayOneDate, hoursFromNow(-2), "warning-cycle");
    await recordResponse(f, "declined", f.dayOneDate, hoursFromNow(-1.5), "warning-cycle");
    expect(await runRsvpEnforcer(env.DB, testEnv())).toMatchObject({ warningsSent: 1 });
    const fresh = await warning(f.registrationId);
    expect(fresh.id).not.toBe(old.id);
    expect(fresh.status).toBe("queued");
    await env.DB.prepare("UPDATE calendar_rsvp_events SET action_due_at=? WHERE registration_id=?")
      .bind(hoursFromNow(-1), f.registrationId)
      .run();
    expect(await runRsvpEnforcer(env.DB, testEnv())).toMatchObject({ downgradesProcessed: 0 });
  });
  it.each([false, true])("rejects a replaced queued warning with historical metadata: %s", async (historical) => {
    const frozen = Date.now();
    vi.setSystemTime(new Date(frozen));
    const f = await fixture();
    await runRsvpEnforcer(env.DB, testEnv());
    const old = await warning(f.registrationId);
    if (historical) {
      await makeHistoricalWarning(f.registrationId, old.id);
    }
    await recordResponse(f, "accepted", f.dayOneDate, hoursFromNow(-2), "warning-cycle");
    await recordResponse(f, "declined", f.dayOneDate, hoursFromNow(-1.5), "warning-cycle");
    await runRsvpEnforcer(env.DB, testEnv());
    const fresh = await warning(f.registrationId);
    expect(fresh.id).not.toBe(old.id);
    vi.setSystemTime(new Date(frozen + 10));
    await expect(processOutboxById(env.DB, testEnv(), old.id)).rejects.toMatchObject({
      code: "CAPABILITY_RESOURCE_STALE",
    });
    expect(f.provider).not.toHaveBeenCalled();
    await expect(processOutboxById(env.DB, testEnv(), old.id)).resolves.toBe(false);
    await expect(processOutboxById(env.DB, testEnv(), fresh.id)).resolves.toBe(true);
    expect(f.provider).toHaveBeenCalledOnce();
  });

  it("hydrates an unchanged historical queued warning from its owned operation", async () => {
    const f = await fixture();
    await runRsvpEnforcer(env.DB, testEnv());
    const old = await warning(f.registrationId);
    await makeHistoricalWarning(f.registrationId, old.id);
    await expect(processOutboxById(env.DB, testEnv(), old.id)).resolves.toBe(true);
    expect(f.provider).toHaveBeenCalledOnce();
    await makeDue(f.registrationId, "delivered");
    expect(await runRsvpEnforcer(env.DB, testEnv())).toMatchObject({ downgradesProcessed: 1 });
  });

  it("does not let canceled oldest work starve an eligible bounded action", async () => {
    const first = await fixture();
    await runRsvpEnforcer(env.DB, testEnv());
    await makeDue(first.registrationId, "cancelled");
    const second = await fixture();
    await runRsvpEnforcer(env.DB, testEnv());
    await makeDue(second.registrationId);
    expect(await runRsvpEnforcer(env.DB, testEnv({ SCHEDULED_RSVP_ENFORCEMENT_LIMIT: "1" }))).toMatchObject({
      examined: 1,
      downgradesProcessed: 1,
    });
    expect(await attendance(first.registrationId, first.dayOneId)).toEqual([{ attendance_type: "in_person" }]);
    expect(await attendance(second.registrationId, second.dayOneId)).toEqual([{ attendance_type: "on_demand" }]);
  });
  it("does not queue a warning after its selected RSVP changes", async () => {
    const f = await fixture();
    const [candidate] = await listDueRsvpEnforcementCandidates(env.DB, 1);
    await recordResponse(f, "accepted", f.dayOneDate, hoursFromNow(-2), "warning-cycle");
    expect(await sendRsvpWarning(env.DB, testEnv(), candidate!)).toBe(false);
    expect(await queryAll(env.DB, "SELECT id FROM email_outbox WHERE template_key='rsvp_warning'")).toEqual([]);
  });

  it.each([false, true])("rechecks acceptance during rendering for historical warning: %s", async (historical) => {
    const f = await fixture();
    await runRsvpEnforcer(env.DB, testEnv());
    const queued = await warning(f.registrationId);
    if (historical) {
      await makeHistoricalWarning(f.registrationId, queued.id);
    }
    const db = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("FROM email_template_versions etv"),
      () => recordResponse(f, "accepted", f.dayOneDate, hoursFromNow(-2), "warning-cycle"),
    );
    await expect(processOutboxById(db, testEnv(), queued.id)).rejects.toMatchObject({
      code: "CAPABILITY_RESOURCE_STALE",
    });
    expect(f.provider).not.toHaveBeenCalled();
    expect(await processOutboxById(env.DB, testEnv(), queued.id)).toBe(false);
  });
});
