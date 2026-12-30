import { env } from "cloudflare:workers";
import { grantAdministrator } from "./administrator";
import { insertUser } from "./membership";
import { ensureGroupMembershipCapacity } from "./group-leadership";
import { queryAll } from "./context";
import { createGroupEventSeries, inviteOccurrenceGuest } from "../../functions/_lib/services/event-series";
import { runAutomaticMeetingInvitations } from "../../functions/_lib/services/event-series/automatic-invitations";
import { runMeetingReminders } from "../../functions/_lib/services/event-series/reminders";
import { recordOccurrenceRsvp } from "../../functions/_lib/services/event-series/rsvps";
import { activateTemplateVersion, createTemplateVersion } from "../../functions/_lib/email/templates";
import {
  DEFAULT_MEETING_REMINDER_POLICY,
  type MeetingReminderPolicy,
} from "../../assets/shared/schemas/meeting-reminders";
import type { AuthAdmin } from "../../functions/_lib/types";

export const GROUP = "20000000-0000-4000-8000-000000000003";
export const BASE = "https://app.test";
export const SETTINGS = {
  INTERNAL_SIGNING_SECRET: "meeting-reminders-test-secret",
  FROM_EMAIL: "noreply@example.test",
};
export const deliveryEnv = { ...env, ...SETTINGS, APP_BASE_URL: BASE };
export const at = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, ".000Z");
export async function fixture(policy: Partial<MeetingReminderPolicy> = {}, participantCount = 3) {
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
export async function answer(
  occurrenceId: string,
  email: string,
  responseStatus: "accepted" | "declined" | "tentative",
) {
  await recordOccurrenceRsvp(env.DB, {
    occurrenceId,
    attendeeEmail: email,
    responseStatus,
    provider: "test",
    sourceMessageId: crypto.randomUUID(),
  });
}
export async function reminders() {
  return queryAll<{ id: string; recipient_email: string; payload_json: string; status: string }>(
    env.DB,
    "SELECT id,recipient_email,payload_json,status FROM email_outbox WHERE template_key='meeting-starting-soon' ORDER BY rowid",
  );
}
export async function acceptedGuest({ admin, series, occurrences }: Awaited<ReturnType<typeof fixture>>) {
  const email = "accepted-guest@example.test";
  const { guest } = await inviteOccurrenceGuest(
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
  return guest;
}
export const run = () => runMeetingReminders(env.DB, SETTINGS, BASE);
