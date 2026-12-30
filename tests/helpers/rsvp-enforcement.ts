import { queryAll } from "./context";
import { prepareQueueEmailStatement } from "../../functions/_lib/email/outbox";
import { rsvpOutboxId, rsvpOutboxKey } from "../../functions/_lib/db/calendar-rsvp-policy";
import { env } from "cloudflare:workers";
import type { Env } from "../../functions/_lib/types";
import { nowIso } from "../../functions/_lib/utils/time";
import { recordCalendarRsvpEvent } from "../../functions/_lib/services/calendar-rsvp";

interface SeededRegistration {
  eventId: string;
  userId: string;
  registrationId: string;
  dayOneId: string;
  dayTwoId: string;
  dayOneDate: string;
  dayTwoDate: string;
}

function dateFromNow(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

export function hoursFromNow(hours: number): string {
  return new Date(Date.now() + hours * 3_600_000).toISOString();
}

export function testEnv(overrides: Partial<Env> = {}): Env {
  return { ...(env as unknown as Env), APP_BASE_URL: "https://app.test", ...overrides } as Env;
}

export async function seedTwoDayRegistration(): Promise<SeededRegistration> {
  const eventId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const registrationId = crypto.randomUUID();
  const dayOneId = crypto.randomUUID();
  const dayTwoId = crypto.randomUUID();
  const dayOneDate = dateFromNow(20);
  const dayTwoDate = dateFromNow(21);
  const eventSlug = `rsvp-${eventId}`;
  const userEmail = `alice-${userId}@example.com`;
  const at = nowIso();
  const attendanceOptions = JSON.stringify([
    { value: "in_person", label: "In person", capacity: 10 },
    { value: "on_demand", label: "On demand", capacity: null },
  ]);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO events
           (id, slug, name, timezone, starts_at, ends_at, source_path, capacity_in_person,
            registration_mode, invite_limit_attendee, settings_json, created_at, updated_at)
         VALUES (?, ?, 'RSVP Test', 'UTC', ?, ?, ?,
                 20, 'open', 5, '{}', ?, ?)`,
    ).bind(
      eventId,
      eventSlug,
      hoursFromNow(20 * 24),
      hoursFromNow(22 * 24),
      `content/events/${eventSlug}/_index.md`,
      at,
      at,
    ),
    env.DB.prepare(
      `INSERT INTO users
           (id, email, normalized_email, first_name, active, created_at, updated_at)
         VALUES (?, ?, ?, 'Alice', 1, ?, ?)`,
    ).bind(userId, userEmail, userEmail, at, at),
    env.DB.prepare(
      `INSERT INTO registrations
           (id, event_id, user_id, status, source_type, manage_link_secret, created_at, updated_at)
         VALUES (?, ?, ?, 'registered', 'direct', ?, ?, ?)`,
    ).bind(registrationId, eventId, userId, crypto.randomUUID(), at, at),
    env.DB.prepare(
      `INSERT INTO event_days
           (id, event_id, day_date, label, starts_at, ends_at, in_person_capacity,
            attendance_options_json, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, 'Day one', ?, ?, 10, ?, 1, ?, ?),
                (?, ?, ?, 'Day two', ?, ?, 10, ?, 2, ?, ?)`,
    ).bind(
      dayOneId,
      eventId,
      dayOneDate,
      hoursFromNow(20 * 24),
      hoursFromNow(20 * 24 + 8),
      attendanceOptions,
      at,
      at,
      dayTwoId,
      eventId,
      dayTwoDate,
      hoursFromNow(21 * 24),
      hoursFromNow(21 * 24 + 8),
      attendanceOptions,
      at,
      at,
    ),
    env.DB.prepare(
      `INSERT INTO registration_day_attendance
           (id, registration_id, event_day_id, attendance_type, created_at, updated_at)
         VALUES (?, ?, ?, 'in_person', ?, ?), (?, ?, ?, 'in_person', ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      registrationId,
      dayOneId,
      at,
      at,
      crypto.randomUUID(),
      registrationId,
      dayTwoId,
      at,
      at,
    ),
    env.DB.prepare(
      `INSERT INTO event_day_waitlist_entries
           (id, event_id, event_day_id, registration_id, user_id, priority_lane, status,
            position, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'general', 'accepted', 1, ?, ?)`,
    ).bind(crypto.randomUUID(), eventId, dayOneId, registrationId, userId, at, at),
    env.DB.prepare(
      `INSERT INTO event_participants
           (id, event_id, user_id, role, subrole, status, source_type, source_ref, created_at, updated_at)
         VALUES (?, ?, ?, 'attendee', 'in_person', 'active', 'direct', NULL, ?, ?)`,
    ).bind(crypto.randomUUID(), eventId, userId, at, at),
  ]);
  return { eventId, userId, registrationId, dayOneId, dayTwoId, dayOneDate, dayTwoDate };
}

export async function recordResponse(
  seeded: SeededRegistration,
  status: "accepted" | "declined" | "tentative" | "bounced",
  dayDate: string | null,
  receivedAt: string,
  sourceMessageId: string = crypto.randomUUID(),
): Promise<void> {
  await recordCalendarRsvpEvent(env.DB, {
    registrationId: seeded.registrationId,
    eventDayDate: dayDate,
    icsUid: dayDate ? `${seeded.registrationId}-${dayDate}@pkic.org` : `${seeded.registrationId}@pkic.org`,
    attendeeEmail: "alice@example.com",
    responseStatus: status,
    provider: "test-provider",
    sourceMessageId,
    receivedAt,
  });
}

export async function makeRegistrationActionsDue(registrationId: string): Promise<void> {
  const at = hoursFromNow(-49);
  await recordDueWarningReceipt("rsvp.registration_id = ?", registrationId, at);
  await env.DB.prepare(
    "UPDATE calendar_rsvp_events SET warning_sent_at = ?, action_due_at = ? WHERE registration_id = ?",
  )
    .bind(at, hoursFromNow(-1), registrationId)
    .run();
}

export async function makeSourceActionDue(sourceMessageId: string): Promise<void> {
  const at = hoursFromNow(-49);
  await recordDueWarningReceipt("rsvp.source_message_id = ?", sourceMessageId, at);
  await env.DB.prepare(
    "UPDATE calendar_rsvp_events SET warning_sent_at = ?, action_due_at = ? WHERE source_message_id = ?",
  )
    .bind(at, hoursFromNow(-1), sourceMessageId)
    .run();
}

/** Existing action tests begin after a warning has already been submitted successfully. */
async function recordDueWarningReceipt(predicate: string, value: string, at: string): Promise<void> {
  const rows = await queryAll<{ id: string; event_id: string; user_id: string; email: string }>(
    env.DB,
    `SELECT rsvp.id,r.event_id,r.user_id,u.email FROM calendar_rsvp_events rsvp JOIN registrations r ON r.id=rsvp.registration_id JOIN users u ON u.id=r.user_id WHERE ${predicate}`,
    value,
  );
  for (const row of rows) {
    const key = rsvpOutboxKey("warning", row.id);
    const [existing] = await queryAll<{ id: string }>(
      env.DB,
      "SELECT id FROM email_outbox WHERE idempotency_key >= ? AND idempotency_key < ? ORDER BY created_at DESC LIMIT 1",
      key,
      `${key};`,
    );
    const id = existing?.id ?? (await rsvpOutboxId("warning", row.id, at));
    if (!existing)
      await env.DB.batch([
        prepareQueueEmailStatement(
          env.DB,
          {
            outboxId: id,
            idempotencyKey: rsvpOutboxKey("warning", row.id, at),
            eventId: row.event_id,
            templateKey: "rsvp_warning",
            recipientUserId: row.user_id,
            recipientEmail: row.email,
            data: {},
            messageType: "transactional",
          },
          at,
        ).statement,
      ]);
    await env.DB.prepare("UPDATE email_outbox SET status='sent',sent_at=?,created_at=?,idempotency_key=? WHERE id=?")
      .bind(at, at, rsvpOutboxKey("warning", row.id, at), id)
      .run();
  }
}
