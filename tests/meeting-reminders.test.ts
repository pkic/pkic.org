import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processOutboxById } from "../functions/_lib/email/outbox";
import { updateGroupEventSeries } from "../functions/_lib/services/event-series";
import { changeChosenInvitations } from "../functions/_lib/services/event-series/chosen-invitations";
import { answer, at, BASE, deliveryEnv, fixture, GROUP, reminders, run, SETTINGS } from "./helpers/meeting-reminders";
import { resetDb } from "./helpers/reset-db";

beforeEach(() => resetDb());
afterEach(() => vi.unstubAllGlobals());

const audience = async () =>
  (await reminders()).map((row) => (JSON.parse(row.payload_json) as { __bccRecipients: string[] }).__bccRecipients);
const moveTo = (id: string, minutes: number) =>
  env.DB.prepare("UPDATE event_occurrences SET starts_at=?, ends_at=? WHERE id=?")
    .bind(at(minutes), at(minutes + 60), id)
    .run();
const acceptSeries = (seriesId: string, email: string) =>
  env.DB.prepare(`INSERT INTO event_series_rsvps(series_id,attendee_email,response_status,provider,source_message_id,received_at)
    VALUES(?,?,'accepted','test','master',?)`)
    .bind(seriesId, email, at(0))
    .run();

describe("meeting reminders", () => {
  it("sends one BCC with the shared sign-in link to the people who accepted, once", async () => {
    const { people, occurrences } = await fixture({}, 5);
    await answer(occurrences[0].id, people[0].email, "accepted");
    await answer(occurrences[0].id, people[1].email, "accepted");
    await answer(occurrences[0].id, people[2].email, "declined");
    await answer(occurrences[0].id, people[3].email, "tentative");
    expect(await run()).toEqual({ queued: 2 });
    expect(await run()).toEqual({ queued: 0 });
    const [row, ...others] = await reminders();
    expect(others).toEqual([]);
    expect(JSON.parse(row.payload_json).joinUrl).toBe(`${BASE}/meetings/join/?occurrence=${occurrences[0].id}`);

    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 202, headers: { "x-message-id": "reminder-test" } }));
    vi.stubGlobal("fetch", fetch);
    expect(await processOutboxById(env.DB, deliveryEnv, row.id)).toBe(true);
    const sent = JSON.parse(fetch.mock.calls[0][1].body);
    expect(sent.personalizations[0].to).toEqual([{ email: SETTINGS.FROM_EMAIL }]);
    expect(sent.personalizations[0].bcc).toEqual([{ email: people[0].email }, { email: people[1].email }]);
  });

  it("queues a few envelopes, not one per person", async () => {
    const { people, occurrences } = await fixture({}, 60);
    for (const person of people) await answer(occurrences[0].id, person.email, "accepted");
    expect(await run()).toEqual({ queued: 60 });
    const envelopes = await audience();
    expect(envelopes.map((recipients) => recipients.length)).toEqual([49, 11]);
    expect(new Set(envelopes.flat()).size).toBe(60);
  });

  it("applies an acceptance of every date unless the date has its own answer", async () => {
    const { series, people, occurrences } = await fixture();
    await acceptSeries(series.id, people[0].email);
    await acceptSeries(series.id, people[1].email);
    await answer(occurrences[0].id, people[1].email, "declined");
    await run();
    expect(await audience()).toEqual([[people[0].email]]);
  });

  it("follows the meeting's own lead time and switch", async () => {
    const { admin, series, people, occurrences } = await fixture({ minutesBefore: 5 });
    await answer(occurrences[0].id, people[0].email, "accepted");
    expect(await run()).toEqual({ queued: 0 });
    const off = await updateGroupEventSeries(env.DB, admin, GROUP, series.id, {
      expectedUpdatedAt: series.updatedAt,
      reminderPolicy: { enabled: false, minutesBefore: 15 },
    });
    expect(await run()).toEqual({ queued: 0 });
    await updateGroupEventSeries(env.DB, admin, GROUP, series.id, {
      expectedUpdatedAt: off.updatedAt,
      reminderPolicy: { enabled: true, minutesBefore: 15 },
    });
    expect(await run()).toEqual({ queued: 1 });
  });

  it("reminds fifteen minutes before for meetings saved before reminders existed", async () => {
    const { series, people, occurrences } = await fixture();
    await env.DB.prepare(
      "UPDATE events SET settings_json=json_remove(settings_json,'$.meetingReminderPolicy') WHERE id=?",
    )
      .bind(series.eventId)
      .run();
    await answer(occurrences[0].id, people[0].email, "accepted");
    await moveTo(occurrences[0].id, 20);
    expect(await run()).toEqual({ queued: 0 });
    await moveTo(occurrences[0].id, 14);
    expect(await run()).toEqual({ queued: 1 });
  });

  it("reminds again when the meeting moves, and never for one that is not taking place", async () => {
    const { people, occurrences } = await fixture();
    await answer(occurrences[0].id, people[0].email, "accepted");
    await run();
    await moveTo(occurrences[0].id, 12);
    expect(await run()).toEqual({ queued: 1 });
    await moveTo(occurrences[0].id, 8);
    await env.DB.prepare("UPDATE event_occurrences SET status='cancelled' WHERE id=?").bind(occurrences[0].id).run();
    expect(await run()).toEqual({ queued: 0 });
  });

  it("leaves out people who left the group and people whose invitation was withdrawn", async () => {
    const { admin, series, people, occurrences } = await fixture();
    await env.DB.prepare("UPDATE events SET registration_mode='invitation_only' WHERE id=?").bind(series.eventId).run();
    const change = (userIds: string[], action: "invite" | "withdraw") =>
      changeChosenInvitations(
        env.DB,
        admin,
        GROUP,
        series.id,
        occurrences[0].id,
        BASE,
        { userIds, seriesWide: false, action },
        { signingSecret: SETTINGS.INTERNAL_SIGNING_SECRET },
      );
    await change(
      people.map((person) => person.userId),
      "invite",
    );
    for (const person of people) await answer(occurrences[0].id, person.email, "accepted");
    await change([people[0].userId], "withdraw");
    await env.DB.prepare("UPDATE group_memberships SET left_at=? WHERE user_id=?").bind(at(0), people[1].userId).run();
    await run();
    expect(await audience()).toEqual([[people[2].email]]);
  });

  it("drops a reminder that is too late and forgets the recipients a day after the meeting", async () => {
    const { people, occurrences } = await fixture();
    await answer(occurrences[0].id, people[0].email, "accepted");
    await run();
    const rekey = (minutes: number) =>
      env.DB.prepare("UPDATE email_outbox SET idempotency_key=? WHERE template_key='meeting-starting-soon'")
        .bind(`meeting-starting-soon:${at(minutes)}:${occurrences[1].id}:0`)
        .run();
    await env.DB.prepare("UPDATE event_occurrences SET status='completed' WHERE id=?").bind(occurrences[0].id).run();
    await rekey(-5);
    await run();
    expect((await reminders()).map((row) => row.status)).toEqual(["cancelled"]);
    await rekey(-25 * 60);
    await run();
    expect(await reminders()).toEqual([]);
  });
});
