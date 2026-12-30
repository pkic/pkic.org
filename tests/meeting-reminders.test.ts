import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb } from "./helpers/reset-db";
import { queryAll } from "./helpers/context";
import { mutateBeforeNextBatch } from "./helpers/database-races";
import { profileD1Flow } from "./helpers/d1-flow-profile";
import {
  updateGroupEventSeries,
  getGroupEventSeries,
  inviteOccurrenceGuest,
} from "../functions/_lib/services/event-series";
import { callApi } from "./helpers/app";
import { createAdminSession } from "./helpers/auth";
import { readAccountDeletion } from "../functions/_lib/services/account-deletion/preview";
import { anonymizeUser } from "../functions/_lib/services/user-anonymization";
import { prepareMeetingReminderAddressErasure } from "../functions/_lib/services/event-series/reminder-erasure";
import { runMeetingReminders } from "../functions/_lib/services/event-series/reminders";
import { requirePersonalMeetingLink } from "../functions/_lib/services/event-series/personal-entry-links";
import { processOutboxById } from "../functions/_lib/email/outbox";
import { DEFAULT_MEETING_REMINDER_POLICY } from "../assets/shared/schemas/meeting-reminders";

import {
  GROUP,
  BASE,
  SETTINGS,
  deliveryEnv,
  at,
  fixture,
  answer,
  reminders,
  acceptedGuest,
  run,
} from "./helpers/meeting-reminders";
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
    expect(JSON.stringify(report.plans)).not.toContain("AUTOMATIC PARTIAL COVERING INDEX (active=?)");
    expect(JSON.stringify(report.plans)).toContain("SEARCH active_user USING INDEX sqlite_autoindex_users_1 (id=?)");
    expect(report.plans.some(({ plan }) => JSON.stringify(plan).includes("meeting_invitations_person_scope"))).toBe(
      true,
    );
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

  it.each(["guest policy", "owner group"])(
    "stops queued guest reminders when the %s withdraws access",
    async (change) => {
      const context = await fixture();
      const guest = await acceptedGuest(context);
      await run();
      const [row] = await reminders();
      if (change === "guest policy") {
        await env.DB.prepare(
          "UPDATE events SET settings_json=json_set(settings_json,'$.guestPolicy','none') WHERE id=?",
        )
          .bind(context.series.eventId)
          .run();
      } else {
        await env.DB.prepare("UPDATE groups SET active=0 WHERE id=?").bind(GROUP).run();
      }
      try {
        expect(
          await queryAll(env.DB, "SELECT 1 FROM current_event_occurrence_subject_eligibility WHERE guest_id=?", [
            guest.id,
          ]),
        ).toEqual([]);
        const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
        vi.stubGlobal("fetch", fetch);
        await expect(processOutboxById(env.DB, deliveryEnv, row.id)).rejects.toMatchObject({
          code: "CAPABILITY_RESOURCE_STALE",
        });
        expect(fetch).not.toHaveBeenCalled();
        expect(await run()).toEqual({ queued: 0 });
        expect((await reminders())[0].status).toBe("cancelled");
      } finally {
        // Groups are shared reference fixtures that resetDb deliberately preserves.
        if (change === "owner group") await env.DB.prepare("UPDATE groups SET active=1 WHERE id=?").bind(GROUP).run();
      }
    },
  );

  it("rebuilds a queued guest reminder after reissuing the invitation and sends a current personal link", async () => {
    const context = await fixture();
    const guest = await acceptedGuest(context);
    await run();
    const [old] = await reminders();
    await inviteOccurrenceGuest(
      env.DB,
      context.admin,
      GROUP,
      context.series.id,
      context.occurrences[0].id,
      { email: guest.email, name: "Reminder Guest", affiliation: null },
      BASE,
      SETTINGS.INTERNAL_SIGNING_SECRET,
    );
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    await expect(processOutboxById(env.DB, deliveryEnv, old.id)).rejects.toMatchObject({
      code: "CAPABILITY_RESOURCE_STALE",
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(await run()).toEqual({ queued: 1 });
    const current = (await reminders())[1];
    const url = JSON.parse(current.payload_json).joinUrl;
    expect(url).not.toBe(JSON.parse(old.payload_json).joinUrl);
    const token = new URLSearchParams(new URL(url).hash.slice(1)).get("token")!;
    expect((await requirePersonalMeetingLink(env.DB, token, SETTINGS.INTERNAL_SIGNING_SECRET)).guest_id).toBe(guest.id);
    expect(await processOutboxById(env.DB, deliveryEnv, current.id)).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(await run()).toEqual({ queued: 0 });
  });

  it("rolls back an enqueue when a guest invitation changes after the recipient read", async () => {
    const context = await fixture();
    const guest = await acceptedGuest(context);
    const db = mutateBeforeNextBatch(env.DB, () =>
      inviteOccurrenceGuest(
        env.DB,
        context.admin,
        GROUP,
        context.series.id,
        context.occurrences[0].id,
        { email: guest.email, name: "Reminder Guest", affiliation: null },
        BASE,
        SETTINGS.INTERNAL_SIGNING_SECRET,
      ),
    );
    expect(await runMeetingReminders(db, SETTINGS, BASE)).toEqual({ queued: 0 });
    expect(await reminders()).toEqual([]);
    expect(await queryAll(env.DB, "SELECT 1 FROM meeting_occurrence_reminders")).toEqual([]);
    expect(await run()).toEqual({ queued: 1 });
  });

  it("binds the version to the selected invitation when a guest has both occurrence and series invitations", async () => {
    const context = await fixture();
    const guest = await acceptedGuest(context);
    const invite = (seriesWide: boolean) =>
      inviteOccurrenceGuest(
        env.DB,
        context.admin,
        GROUP,
        context.series.id,
        context.occurrences[0].id,
        { email: guest.email, name: "Reminder Guest", affiliation: null, seriesWide },
        BASE,
        SETTINGS.INTERNAL_SIGNING_SECRET,
      );
    await invite(true);
    const [selected] = await queryAll<{ id: string; occurrence_id: string | null }>(
      env.DB,
      "SELECT id,occurrence_id FROM event_occurrence_guests WHERE normalized_email=? ORDER BY id",
      [guest.email],
    );
    await invite(selected.occurrence_id === null);
    expect(await run()).toEqual({ queued: 1 });
    const [receipt] = await queryAll<{ guest_id: string; guest_invitation_version: number }>(
      env.DB,
      "SELECT guest_id,guest_invitation_version FROM meeting_occurrence_reminders",
    );
    expect(receipt).toEqual({ guest_id: selected.id, guest_invitation_version: 2 });
    await invite(selected.occurrence_id === null);
    const [old] = await reminders();
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    await expect(processOutboxById(env.DB, deliveryEnv, old.id)).rejects.toMatchObject({
      code: "CAPABILITY_RESOURCE_STALE",
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(await run()).toEqual({ queued: 1 });
  });

  it.each(["personal", "bcc"] as const)(
    "erases historical BCC addresses after rebuilding with %s delivery",
    async (delivery) => {
      const { people, occurrences, series } = await fixture({ delivery: "bcc" });
      for (const person of people) await answer(occurrences[0].id, person.email, "accepted");
      await run();
      const [old] = await reminders();
      await env.DB.prepare(
        "UPDATE events SET settings_json=json_set(settings_json,'$.meetingReminderPolicy.delivery',?,'$.meetingReminderPolicy.minutesBefore',20) WHERE id=?",
      )
        .bind(delivery, series.eventId)
        .run();
      expect(await run()).toEqual({ queued: people.length });
      expect((await reminders())[0].status).toBe("cancelled");
      // All receipts now point to replacements, so the historical envelope has no current ownership link.
      expect(await queryAll(env.DB, "SELECT 1 FROM meeting_occurrence_reminders WHERE outbox_id=?", [old.id])).toEqual(
        [],
      );
      await prepareMeetingReminderAddressErasure(env.DB, people[0].userId, at(0)).run();
      const rows = await reminders();
      expect(JSON.parse(rows[0].payload_json).__bccRecipients).toEqual(people.slice(1).map((person) => person.email));
      for (const row of rows) {
        const bcc = JSON.parse(row.payload_json).__bccRecipients;
        if (bcc) expect(bcc).not.toContain(people[0].email);
      }
    },
  );

  it("erases reminder history and receipts through account anonymization", async () => {
    const { admin, people, occurrences, series } = await fixture({ delivery: "bcc" });
    for (const person of people) await answer(occurrences[0].id, person.email, "accepted");
    await run();
    await env.DB.prepare(
      "UPDATE events SET settings_json=json_set(settings_json,'$.meetingReminderPolicy.delivery','personal') WHERE id=?",
    )
      .bind(series.eventId)
      .run();
    await run();
    const token = await createAdminSession(env.DB, admin.id, "reminder-anonymization-test");
    const response = await callApi(env, `/api/v1/users/${people[0].userId}/anonymize`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    expect(JSON.stringify(await reminders())).not.toContain(people[0].email);
    expect(
      await queryAll(env.DB, "SELECT 1 FROM meeting_occurrence_reminders WHERE user_id=?", [people[0].userId]),
    ).toEqual([]);
    expect(await run()).toEqual({ queued: 0 });
  });

  it("rolls back anonymization when a reminder is claimed during the commit race", async () => {
    const { admin, people, occurrences } = await fixture({ delivery: "bcc" });
    await answer(occurrences[0].id, people[0].email, "accepted");
    await run();
    const [row] = await reminders();
    const profiled = profileD1Flow(env.DB);
    const db = mutateBeforeNextBatch(profiled.db, () =>
      env.DB.prepare("UPDATE email_outbox SET status='sending' WHERE id=?").bind(row.id).run(),
    );
    await expect(anonymizeUser(db, admin, people[0].userId)).rejects.toMatchObject({ code: "ANONYMIZATION_CONFLICT" });
    expect(profiled.summary().roundTrips).toBe(2);
    expect((await reminders())[0].payload_json).toBe(row.payload_json);
    const [person] = await queryAll<{ active: number; pii_redacted_at: string | null }>(
      env.DB,
      "SELECT active,pii_redacted_at FROM users WHERE id=?",
      [people[0].userId],
    );
    expect(person).toEqual({ active: 1, pii_redacted_at: null });
    expect(await queryAll(env.DB, "SELECT 1 FROM audit_log WHERE action='user_anonymized'")).toEqual([]);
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
