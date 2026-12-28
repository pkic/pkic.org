import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { grantAdministrator } from "./helpers/administrator";
import { insertUser } from "./helpers/membership";
import { ensureGroupMembershipCapacity } from "./helpers/group-leadership";
import { resetDb } from "./helpers/reset-db";
import { queryAll } from "./helpers/context";
import { mutateBeforeNextBatch } from "./helpers/database-races";
import { profileD1Flow } from "./helpers/d1-flow-profile";
import {
  createGroupEventSeries,
  updateGroupEventSeries,
  getGroupEventSeries,
  inviteOccurrenceGuest,
} from "../functions/_lib/services/event-series";
import { callApi } from "./helpers/app";
import { createAdminSession } from "./helpers/auth";
import { runAutomaticMeetingInvitations } from "../functions/_lib/services/event-series/automatic-invitations";
import { readAccountDeletion } from "../functions/_lib/services/account-deletion/preview";
import { prepareMeetingReminderAddressErasure } from "../functions/_lib/services/event-series/reminder-erasure";
import { runMeetingReminders } from "../functions/_lib/services/event-series/reminders";
import { recordOccurrenceRsvp } from "../functions/_lib/services/event-series/rsvps";
import { processOutboxById } from "../functions/_lib/email/outbox";
import { activateTemplateVersion, createTemplateVersion } from "../functions/_lib/email/templates";
import {
  DEFAULT_MEETING_REMINDER_POLICY,
  type MeetingReminderPolicy,
} from "../assets/shared/schemas/meeting-reminders";
import type { AuthAdmin } from "../functions/_lib/types";

const GROUP = "20000000-0000-4000-8000-000000000003";
const BASE = "https://app.test";
const SETTINGS = { INTERNAL_SIGNING_SECRET: "meeting-reminders-test-secret", FROM_EMAIL: "noreply@example.test" };
const deliveryEnv = { ...env, ...SETTINGS, APP_BASE_URL: BASE };
const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, ".000Z");
async function fixture(policy: Partial<MeetingReminderPolicy> = {}, participantCount = 3) {
  const adminId = await insertUser(env.DB, "reminder-admin@example.test");
  const grants = await grantAdministrator(env.DB, adminId);
  const admin: AuthAdmin = { identityType: "user", id: adminId, email: "reminder-admin@example.test", grants };
  const people = [];
  for (let i = 0; i < participantCount; i++) {
    const email = `reminder-person-${i}@example.test`;
    const userId = await insertUser(env.DB, email);
    await ensureGroupMembershipCapacity(env.DB, GROUP, userId);
    people.push({ email, userId });
  }
  const series = await createGroupEventSeries(env.DB, admin, GROUP, {
    eventName: "Reminder working session",
    eventSlug: `reminder-${crypto.randomUUID()}`,
    profileKey: "meeting",
    startsAt: at(10),
    recurrenceRule: "FREQ=WEEKLY;COUNT=2",
    timezone: "UTC",
    durationMinutes: 60,
    policy: { registrationPolicy: "automatic", memberEligibility: "owner_group", guestPolicy: "occurrence_invitation" },
    reminderPolicy: { ...DEFAULT_MEETING_REMINDER_POLICY, ...policy },
  });
  await runAutomaticMeetingInvitations(env.DB, BASE, 100, undefined, {
    seriesId: series.id,
    signingSecret: SETTINGS.INTERNAL_SIGNING_SECRET,
  });
  const occurrences = await queryAll<{ id: string; starts_at: string }>(
    env.DB,
    "SELECT id,starts_at FROM event_occurrences WHERE series_id=? ORDER BY starts_at",
    [series.id],
  );
  const template = await createTemplateVersion(env.DB, {
    templateKey: "email_layout",
    content: "{{{body_html}}}",
    createdByUserId: adminId,
  });
  await activateTemplateVersion(env.DB, { templateKey: "email_layout", version: template.version });
  return { admin, series, people, occurrences };
}
async function answer(occurrenceId: string, email: string, responseStatus: "accepted" | "declined" | "tentative") {
  await recordOccurrenceRsvp(env.DB, {
    occurrenceId,
    attendeeEmail: email,
    responseStatus,
    provider: "test",
    sourceMessageId: crypto.randomUUID(),
  });
}
async function reminders() {
  return queryAll<{ id: string; recipient_email: string; payload_json: string; status: string }>(
    env.DB,
    "SELECT id,recipient_email,payload_json,status FROM email_outbox WHERE template_key='meeting-starting-soon' ORDER BY rowid",
  );
}
const run = () => runMeetingReminders(env.DB, SETTINGS, BASE);
beforeEach(() => resetDb());
afterEach(() => vi.unstubAllGlobals());

describe("accepted meeting reminders", () => {
  it("queues once for the accepted occurrence, excluding declined, tentative, unanswered, and other meetings", async () => {
    const { people, occurrences } = await fixture({}, 4);
    await answer(occurrences[0].id, people[0].email, "accepted");
    await answer(occurrences[0].id, people[1].email, "declined");
    await answer(occurrences[0].id, people[2].email, "tentative");
    await answer(occurrences[1].id, people[1].email, "accepted");
    const profiled = profileD1Flow(env.DB, { measurePayloadBytes: true });
    expect(await runMeetingReminders(profiled.db, SETTINGS, BASE)).toEqual({ queued: 1 });
    expect(await run()).toEqual({ queued: 0 });
    const rows = await reminders();
    expect(rows).toHaveLength(1);
    expect(rows[0].recipient_email).toBe(people[0].email);
    const payload = JSON.parse(rows[0].payload_json);
    expect(payload.joinUrl).toMatch(/^https:\/\/app\.test\/m\/#token=/);
    expect(payload.__replyTo).toBe(SETTINGS.FROM_EMAIL);
    expect(JSON.stringify(payload)).not.toContain("providerJoinUrl");
    expect(profiled.summary().roundTrips).toBe(3);
    const report = await profiled.report();
    expect(JSON.stringify(report.plans[0]?.plan)).not.toContain("agenda_");
    expect(
      report.plans.some(({ plan }) => JSON.stringify(plan).includes("idx_meeting_participant_invitation_occurrence")),
    ).toBe(true);
  });

  it("uses the new time after rescheduling, cancels obsolete queued work, and never resends a sent occurrence", async () => {
    const { people, occurrences } = await fixture();
    const id = occurrences[0].id;
    await answer(id, people[0].email, "accepted");
    await run();
    await env.DB.prepare("UPDATE event_occurrences SET starts_at=? WHERE id=?").bind(at(30), id).run();
    expect(await run()).toEqual({ queued: 0 });
    expect((await reminders())[0].status).toBe("cancelled");
    await env.DB.prepare("UPDATE event_occurrences SET starts_at=? WHERE id=?").bind(at(8), id).run();
    expect(await run()).toEqual({ queued: 1 });
    const current = (await reminders())[1];
    await env.DB.prepare("UPDATE email_outbox SET status='sent',sent_at=? WHERE id=?").bind(at(0), current.id).run();
    await env.DB.prepare("UPDATE event_occurrences SET starts_at=? WHERE id=?").bind(at(5), id).run();
    expect(await run()).toEqual({ queued: 0 });
  });

  it.each(["cancelled", "completed"])("sends nothing for a %s occurrence or inactive series", async (status) => {
    const { series, people, occurrences } = await fixture();
    await answer(occurrences[0].id, people[0].email, "accepted");
    await run();
    await env.DB.prepare("UPDATE event_occurrences SET status=? WHERE id=?").bind(status, occurrences[0].id).run();
    expect(await run()).toEqual({ queued: 0 });
    expect((await reminders())[0].status).toBe("cancelled");
    await env.DB.prepare("UPDATE event_occurrences SET status='scheduled' WHERE id=?").bind(occurrences[0].id).run();
    await env.DB.prepare("UPDATE event_series SET active=0 WHERE id=?").bind(series.id).run();
    expect(await run()).toEqual({ queued: 0 });
  });

  it("honors recurring acceptance with occurrence overrides and disabled/configured lead time", async () => {
    const { series, admin, people, occurrences } = await fixture({ minutesBefore: 5 });
    await env.DB.prepare(`INSERT INTO event_series_rsvps(series_id,attendee_email,response_status,provider,source_message_id,received_at)
      VALUES(?,?,'accepted','test','master',?)`)
      .bind(series.id, people[0].email, at(0))
      .run();
    expect(await run()).toEqual({ queued: 0 });
    const changed = await updateGroupEventSeries(env.DB, admin, GROUP, series.id, {
      expectedUpdatedAt: series.updatedAt,
      reminderPolicy: DEFAULT_MEETING_REMINDER_POLICY,
    });
    expect(await run()).toEqual({ queued: 1 });
    await answer(occurrences[0].id, people[0].email, "declined");
    await run();
    expect((await reminders())[0].status).toBe("cancelled");
    await updateGroupEventSeries(env.DB, admin, GROUP, series.id, {
      expectedUpdatedAt: changed.updatedAt,
      reminderPolicy: { ...DEFAULT_MEETING_REMINDER_POLICY, enabled: false },
    });
    await answer(occurrences[0].id, people[0].email, "accepted");
    expect(await run()).toEqual({ queued: 0 });
  });

  it("rolls back a stale enqueue snapshot and retries without duplicate obligations", async () => {
    const { people, occurrences } = await fixture();
    await answer(occurrences[0].id, people[0].email, "accepted");
    const db = mutateBeforeNextBatch(env.DB, () => answer(occurrences[0].id, people[0].email, "declined"));
    expect(await runMeetingReminders(db, SETTINGS, BASE)).toEqual({ queued: 0 });
    expect(await reminders()).toEqual([]);
    await answer(occurrences[0].id, people[0].email, "accepted");
    await Promise.all([run(), run()]);
    expect(await reminders()).toHaveLength(1);
  });

  it("rebuilds BCC for remaining accepted recipients, hides addresses, and uses an authenticated portal link", async () => {
    const { people, occurrences } = await fixture({ delivery: "bcc" });
    for (const person of people) await answer(occurrences[0].id, person.email, "accepted");
    expect(await run()).toEqual({ queued: 3 });
    await answer(occurrences[0].id, people[0].email, "declined");
    expect(await run()).toEqual({ queued: 2 });
    const rows = await reminders();
    expect(rows[0].status).toBe("cancelled");
    const payload = JSON.parse(rows[1].payload_json);
    expect(payload.__bccRecipients).toEqual(people.slice(1).map((person) => person.email));
    expect(payload.joinUrl).toBe(`${BASE}/meetings/join/?occurrence=${occurrences[0].id}`);
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 202, headers: { "x-message-id": "reminder-test" } }));
    vi.stubGlobal("fetch", fetch);
    expect(await processOutboxById(env.DB, deliveryEnv, rows[1].id)).toBe(true);
    const sent = JSON.parse(fetch.mock.calls[0][1].body);
    expect(sent.personalizations[0].to).toEqual([{ email: SETTINGS.FROM_EMAIL }]);
    expect(sent.personalizations[0].bcc).toEqual(people.slice(1).map((person) => ({ email: person.email })));
    expect(sent.reply_to).toEqual({ email: SETTINGS.FROM_EMAIL });
    expect(await run()).toEqual({ queued: 0 });
  });

  it("checks acceptance again at delivery and keeps provider retries on the same outbox row", async () => {
    const { people, occurrences } = await fixture();
    await answer(occurrences[0].id, people[0].email, "accepted");
    await run();
    const [row] = await reminders();
    const fetch = vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    await expect(processOutboxById(env.DB, deliveryEnv, row.id)).rejects.toBeDefined();
    expect((await reminders())[0].status).toBe("retrying");
    expect(await run()).toEqual({ queued: 0 });
    await env.DB.prepare("UPDATE email_outbox SET send_after=? WHERE id=?").bind(at(-1), row.id).run();
    await answer(occurrences[0].id, people[0].email, "declined");
    await expect(processOutboxById(env.DB, deliveryEnv, row.id)).rejects.toMatchObject({
      code: "CAPABILITY_RESOURCE_STALE",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await reminders())[0].status).toBe("cancelled");
  });
  it("keeps uncertain provider outcomes owned by the existing outbox and deduplicates after retention", async () => {
    const { people, occurrences } = await fixture();
    await answer(occurrences[0].id, people[0].email, "accepted");
    await run();
    const [row] = await reminders();
    await env.DB.prepare("UPDATE email_outbox SET status='delivery_unknown' WHERE id=?").bind(row.id).run();
    expect(await run()).toEqual({ queued: 0 });
    await env.DB.prepare("DELETE FROM email_outbox WHERE id=?").bind(row.id).run();
    expect(await run()).toEqual({ queued: 0 });
  });

  it.each(["personal", "bcc"] as const)(
    "keeps guests on verified personal entry in %s mode and stops after revocation",
    async (delivery) => {
      const { admin, series, occurrences } = await fixture({ delivery });
      const email = "accepted-guest@example.test";
      const guest = await inviteOccurrenceGuest(
        env.DB,
        admin,
        GROUP,
        series.id,
        occurrences[0].id,
        { email, name: "Reminder Guest", affiliation: null },
        BASE,
        SETTINGS.INTERNAL_SIGNING_SECRET,
      );
      await answer(occurrences[0].id, email, "accepted");
      expect(await run()).toEqual({ queued: 1 });
      const [row] = await reminders();
      expect(JSON.parse(row.payload_json).joinUrl).toContain("/m/#token=g2.");
      await env.DB.prepare("UPDATE event_occurrence_guests SET revoked_at=? WHERE id=?")
        .bind(at(0), guest.guest.id)
        .run();
      expect(await run()).toEqual({ queued: 0 });
      expect((await reminders())[0].status).toBe("cancelled");
    },
  );

  it("invalidates BCC if erasure removed one obligation, and excludes departed participants", async () => {
    const { people, occurrences } = await fixture({ delivery: "bcc" });
    for (const person of people) await answer(occurrences[0].id, person.email, "accepted");
    await run();
    await prepareMeetingReminderAddressErasure(env.DB, people[0].userId, at(0)).run();
    expect(JSON.parse((await reminders())[0].payload_json).__bccRecipients).not.toContain(people[0].email);
    await env.DB.prepare("DELETE FROM meeting_occurrence_reminders WHERE user_id=?").bind(people[0].userId).run();
    await env.DB.prepare("UPDATE group_memberships SET left_at=? WHERE user_id=?").bind(at(0), people[0].userId).run();
    expect(await run()).toEqual({ queued: 2 });
    expect((await reminders())[0].status).toBe("cancelled");
  });

  it("refuses reminder setting changes by a participant and invalid settings through the mounted router", async () => {
    const { people, series } = await fixture();
    const path = `/api/v1/groups/${GROUP}/meetings/series/${series.id}`;
    const token = await createAdminSession(env.DB, people[0].userId, "reminder-permission-test");
    const body = {
      expectedUpdatedAt: series.updatedAt,
      reminderPolicy: { ...DEFAULT_MEETING_REMINDER_POLICY, minutesBefore: 30 },
    };
    const request = (payload: unknown, authorization?: string) =>
      callApi(env, path, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          ...(authorization ? { authorization: `Bearer ${authorization}` } : {}),
        },
        body: JSON.stringify(payload),
      });
    expect((await request(body)).status).toBe(401);
    expect((await request(body, token)).status).toBe(403);
    expect(
      (await request({ ...body, reminderPolicy: { ...body.reminderPolicy, minutesBefore: 0 } }, token)).status,
    ).toBe(400);
  });
  it("processes simultaneous occurrences in one bounded pass and shares a newly initialized user secret", async () => {
    const { people, occurrences } = await fixture();
    await env.DB.prepare("UPDATE event_occurrences SET starts_at=? WHERE id=?").bind(at(11), occurrences[1].id).run();
    await env.DB.prepare("UPDATE users SET link_secret=NULL WHERE id=?").bind(people[0].userId).run();
    for (const occurrence of occurrences) await answer(occurrence.id, people[0].email, "accepted");
    expect(await run()).toEqual({ queued: 2 });
    expect(await reminders()).toHaveLength(2);
    expect(await run()).toEqual({ queued: 0 });
  });
  it("uses the canonical defaults for meetings saved before reminder settings existed", async () => {
    const { series, people, occurrences } = await fixture();
    await env.DB.prepare(
      "UPDATE events SET settings_json=json_remove(settings_json,'$.meetingReminderPolicy') WHERE id=?",
    )
      .bind(series.eventId)
      .run();
    expect((await getGroupEventSeries(env.DB, GROUP, series.id)).reminderPolicy).toEqual(
      DEFAULT_MEETING_REMINDER_POLICY,
    );
    await answer(occurrences[0].id, people[0].email, "accepted");
    expect(await run()).toEqual({ queued: 1 });
    const [receipt] = await queryAll<{ reminder_minutes: number; delivery: string }>(
      env.DB,
      "SELECT reminder_minutes,delivery FROM meeting_occurrence_reminders",
    );
    expect(receipt).toEqual({
      reminder_minutes: DEFAULT_MEETING_REMINDER_POLICY.minutesBefore,
      delivery: DEFAULT_MEETING_REMINDER_POLICY.delivery,
    });
  });
  it("defers account erasure while a shared reminder is being submitted and redacts sent BCC receipts", async () => {
    const { people, occurrences } = await fixture({ delivery: "bcc" });
    for (const person of people) await answer(occurrences[0].id, person.email, "accepted");
    await run();
    const [row] = await reminders();
    const blocked = async () =>
      (await readAccountDeletion(env.DB, people[0].userId)).preview.blockers.some(
        (blocker) => blocker.kind === "event_participation",
      );
    expect(await blocked()).toBe(false);
    await env.DB.prepare("UPDATE email_outbox SET status='sending' WHERE id=?").bind(row.id).run();
    expect(await blocked()).toBe(true);
    await env.DB.prepare("UPDATE email_outbox SET status='sent',sent_at=? WHERE id=?").bind(at(0), row.id).run();
    expect(await blocked()).toBe(false);
    await prepareMeetingReminderAddressErasure(env.DB, people[0].userId, at(0)).run();
    const [redacted] = await reminders();
    expect(redacted.status).toBe("sent");
    expect(JSON.parse(redacted.payload_json).__bccRecipients).toEqual(people.slice(1).map((person) => person.email));
  });
});
