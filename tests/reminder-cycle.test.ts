/**
 * reminder-cycle.test.ts
 *
 * Covers runReminderCycle in functions/_lib/services/reminders.ts:
 *  - Attendee invite reminders (token refreshed, inviters fetched, email queued, state updated)
 *  - Attendee invite filtered out when event has already started
 *  - Co-speaker invite reminders (manage token refreshed, email queued, state updated)
 *  - Presentation upload reminders
 *  - Registration confirmation reminders (new token issued, state updated)
 *  - Dry-run: preview populated, no DB writes performed
 *  - Limit budget respected across sections
 */

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { resetDb } from "./helpers/reset-db";
import { env } from "cloudflare:workers";
import { seedEventAndAdmin, queryAll } from "./helpers/context";
import { gateNextBatch } from "./helpers/d1-batch-gate";
import { profileD1Flow } from "./helpers/d1-flow-profile";
import { runReminderCycle } from "../functions/_lib/services/reminders";
import { runInviteReminders } from "../functions/_lib/services/reminders/invite-reminders";
import type { Env } from "../functions/_lib/types";
import { renderEmail, renderSubject } from "../functions/_lib/email/render";
import { activateTemplateVersion, createTemplateVersion } from "../functions/_lib/email/templates";
import { attendeeInvitationReminderIntervalDays } from "../assets/shared/event-invitation-reminders";

const db = (env as unknown as Env).DB;

const BASE_URL = "https://app.test";
const BASE_PAYLOAD = {
  appBaseUrl: BASE_URL,
  reminderIntervalDays: 0, // cutoff = now → any past communication is eligible
  pendingConfirmationReminderIntervalDays: 1,
  confirmationLinkTtlHours: 48,
  maxInviteReminders: 3,
  maxPendingConfirmationReminders: 3,
  maxPresentationReminders: 3,
  presentationReminderLeadDays: 3650, // effectively "no lead-time gate" for existing fixtures
  limit: 100,
};

// ── DB helpers ─────────────────────────────────────────────────────────────────

async function insertUser(id: string, email: string, firstName = "Test", lastName = "User"): Promise<void> {
  await db
    .prepare(
      `INSERT INTO users (id, email, normalized_email, first_name, last_name, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))`,
    )
    .bind(id, email, email.toLowerCase(), firstName, lastName)
    .run();
}

async function insertAttendeeInvite(
  id: string,
  eventId: string,
  email: string,
  opts: { reminderCount?: number; expiresAt?: string } = {},
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO invites
         (id, event_id, invitee_email, invitee_first_name, invitee_last_name, invite_type, link_secret,
          status, reminder_count, last_communication_at, expires_at, source_type, max_uses, used_count, created_at)
       VALUES (?, ?, ?, 'Alice', 'Attendee', 'attendee', ?, 'sent', ?, datetime('now', '-100 days'), ?, 'direct', 1, 0, datetime('now', '-100 days'))`,
    )
    .bind(id, eventId, email, `initial-hash-${id}`, opts.reminderCount ?? 0, opts.expiresAt ?? null)
    .run();
}

async function insertProposalAndSpeaker(opts: {
  proposalId: string;
  speakerId: string;
  userId: string;
  eventId: string;
  proposalStatus?: string;
  speakerStatus?: string;
  speakerRole?: string;
  reminderCount?: number;
  presentationDeadline?: string | null;
  proposalType?: string;
}): Promise<void> {
  const proposerId = opts.userId;
  const proposalStatus = opts.proposalStatus ?? "submitted";

  await db
    .prepare(
      `INSERT INTO session_proposals
         (id, event_id, proposer_user_id, status, proposal_type, title, abstract,
          manage_link_secret, submitted_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'Test Proposal', 'Abstract text.',
               ?, datetime('now', '-3 days'), datetime('now', '-3 days'))`,
    )
    .bind(
      opts.proposalId,
      opts.eventId,
      proposerId,
      proposalStatus,
      opts.proposalType ?? "talk",
      `proposal-manage-hash-${opts.proposalId}`,
    )
    .run();

  await db
    .prepare(
      `INSERT INTO proposal_speakers
         (id, proposal_id, user_id, role, status, manage_link_secret,
          speaker_invite_reminder_count, presentation_reminder_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now', '-2 days'))`,
    )
    .bind(
      opts.speakerId,
      opts.proposalId,
      opts.userId,
      opts.speakerRole ?? "co_speaker",
      opts.speakerStatus ?? "invited",
      `speaker-manage-secret-${opts.speakerId}`,
      opts.reminderCount ?? 0,
      opts.reminderCount ?? 0,
    )
    .run();

  if (opts.presentationDeadline !== undefined) {
    await db
      .prepare(`UPDATE session_proposals SET presentation_deadline = ? WHERE id = ?`)
      .bind(opts.presentationDeadline, opts.proposalId)
      .run();
  }
}

async function insertPendingRegistration(opts: {
  regId: string;
  eventId: string;
  userId: string;
  deadlineAt?: string;
  reminderSentAt?: string | null;
}): Promise<void> {
  const hash = `conf-hash-${opts.regId}`;
  const manageHash = `manage-hash-${opts.regId}`;
  const deadlineAt = opts.deadlineAt ?? new Date(Date.now() + 12 * 24 * 3_600_000).toISOString();
  await db
    .prepare(
      `INSERT INTO registrations
         (id, event_id, user_id, status, source_type,
          confirmation_link_secret, pending_confirmation_deadline_at,
          confirmation_reminder_sent_at, manage_link_secret,
          created_at, updated_at)
       VALUES (?, ?, ?, 'pending_email_confirmation', 'open',
               ?, ?, ?, ?, datetime('now', '-2 days'), datetime('now'))`,
    )
    .bind(opts.regId, opts.eventId, opts.userId, hash, deadlineAt, opts.reminderSentAt ?? null, manageHash)
    .run();
}

async function reservePendingEmail(
  userId: string,
  registrationId: string,
  email: string,
  expiresAt: string | null = null,
): Promise<void> {
  await db
    .prepare(
      `UPDATE users
          SET pending_email = ?, pending_email_expires_at = ?, pending_email_change_registration_id = ?
        WHERE id = ?`,
    )
    .bind(email, expiresAt, registrationId, userId)
    .run();
}

async function insertRegistrationEmailOutbox(opts: {
  eventId: string;
  userId: string;
  recipientEmail: string;
  templateKey: "registration_confirm_email" | "registration_confirmation_reminder";
  confirmationUrl?: string;
  createdAt?: string;
}): Promise<void> {
  const createdAt = opts.createdAt ?? new Date(Date.now() - 2 * 86_400_000).toISOString();
  await db
    .prepare(
      `INSERT INTO email_outbox (
        id, event_id, template_key, recipient_user_id, recipient_email, payload_json,
        message_type, provider, status, send_after, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'transactional', 'sendgrid', 'sent', ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      opts.eventId,
      opts.templateKey,
      opts.userId,
      opts.recipientEmail,
      JSON.stringify({ confirmationUrl: opts.confirmationUrl ?? `${BASE_URL}/confirm?token=original-token` }),
      createdAt,
      createdAt,
      createdAt,
    )
    .run();
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe("runReminderCycle", () => {
  let eventId: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await resetDb();
    ({ eventId } = await seedEventAndAdmin(db));
    // The seeded event starts at 2026-12-01 — well in the future.
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202, headers: { "x-message-id": "msg-1" } }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // ── Section 1: Attendee invites ──────────────────────────────────────────────

  it("queues a full reminder pass without repeating the event's large badge template", async () => {
    await db
      // A public event keeps its configured public routes; any other event registers in the portal.
      .prepare("UPDATE events SET settings_json = ?, visibility = 'public' WHERE id = ?")
      .bind(
        JSON.stringify({
          badgeTemplate: { background: "x".repeat(350_000) },
          sponsorsImageUrl: null,
          frontend: { routes: { registration: "/custom/register/", inviteDecline: "/custom/decline/" } },
        }),
        eventId,
      )
      .run();
    const ids = Array.from({ length: 120 }, () => crypto.randomUUID());
    await db
      .prepare(`INSERT INTO invites
      (id,event_id,invitee_email,invitee_first_name,invite_type,link_secret,status,reminder_count,last_communication_at,source_type,max_uses,used_count,created_at)
      SELECT value,?,value||'@example.test','Alice','attendee','secret-'||value,'sent',0,
        '2026-01-01T00:00:00.000Z','direct',1,0,'2026-01-01T00:00:00.000Z'
      FROM json_each(?)`)
      .bind(eventId, JSON.stringify(ids))
      .run();

    const profile = profileD1Flow(db, { measurePayloadBytes: true });
    const result = await runReminderCycle(profile.db, { ...BASE_PAYLOAD, limit: 120 });

    // Keep ample headroom below production's RPC boundary, on both sides of every call.
    for (const query of profile.summary().queries) {
      expect(query.requestBytes).toBeLessThan(1_000_000);
      expect(query.resultBytes).toBeLessThan(1_000_000);
    }

    expect(result.inviteRemindersQueued).toBe(120);
    const emails = await queryAll<{ payload_json: string }>(
      db,
      "SELECT payload_json FROM email_outbox WHERE template_key = 'attendee_invite'",
    );
    expect(emails).toHaveLength(120);
    for (const email of emails) {
      const payload = JSON.parse(email.payload_json);
      expect(payload.registrationUrl).toContain("/custom/register/");
      expect(payload.declineUrl).toContain("/custom/decline/");
      expect(payload.sponsorsImageUrl).toBeNull();
    }
    expect(await queryAll(db, "SELECT id FROM invites WHERE reminder_count <> 1")).toEqual([]);
  });

  it("queues an email and updates state for an eligible attendee invite", async () => {
    const userId = crypto.randomUUID();
    const inviteId = crypto.randomUUID();
    await insertUser(userId, "alice@example.test", "Alice", "Attendee");
    await insertAttendeeInvite(inviteId, eventId, "alice@example.test");

    const result = await runReminderCycle(db, BASE_PAYLOAD);

    expect(result.inviteRemindersQueued).toBe(1);
    expect(result.preview.attendeeInvites).toHaveLength(1);
    expect(result.preview.attendeeInvites[0].recipientEmail).toBe("alice@example.test");

    // The stable revocation secret must not rotate when a reminder is sent.
    const invite = (
      await queryAll<{ link_secret: string; reminder_count: number; last_communication_at: string }>(
        db,
        "SELECT link_secret, reminder_count, last_communication_at FROM invites WHERE id = ?",
        inviteId,
      )
    )[0];
    expect(invite.link_secret).toBe(`initial-hash-${inviteId}`);
    expect(invite.reminder_count).toBe(1);
    expect(invite.last_communication_at).not.toBeNull();

    // Email queued in outbox
    const outbox = await queryAll<{ template_key: string; recipient_email: string }>(
      db,
      "SELECT template_key, recipient_email FROM email_outbox",
    );
    expect(outbox).toHaveLength(1);
    expect(outbox[0].template_key).toBe("attendee_invite");
    expect(outbox[0].recipient_email).toBe("alice@example.test");
  });

  it("uses the event's attendee reminder interval and maximum", async () => {
    await insertAttendeeInvite(crypto.randomUUID(), eventId, "schedule@example.test");
    await db
      .prepare("UPDATE invites SET last_communication_at = datetime('now', '-2 days') WHERE invitee_email = ?")
      .bind("schedule@example.test")
      .run();
    await db
      .prepare("UPDATE events SET settings_json = ? WHERE id = ?")
      .bind(JSON.stringify({ invitationReminders: { intervalDays: 28, maxReminders: 12 } }), eventId)
      .run();
    expect((await runReminderCycle(db, { ...BASE_PAYLOAD, dryRun: true })).preview.attendeeInvites).toHaveLength(0);

    await db
      .prepare("UPDATE events SET settings_json = ? WHERE id = ?")
      .bind(JSON.stringify({ invitationReminders: { intervalDays: 1, maxReminders: 0 } }), eventId)
      .run();
    expect((await runReminderCycle(db, { ...BASE_PAYLOAD, dryRun: true })).preview.attendeeInvites).toHaveLength(0);

    await db
      .prepare("UPDATE events SET settings_json = ? WHERE id = ?")
      .bind(JSON.stringify({ invitationReminders: { intervalDays: 1, maxReminders: 12 } }), eventId)
      .run();
    expect((await runReminderCycle(db, { ...BASE_PAYLOAD, dryRun: true })).preview.attendeeInvites).toHaveLength(1);
  });

  it("spaces the automatic attendee cadence by time and reminders left", async () => {
    const inviteId = crypto.randomUUID();
    await insertAttendeeInvite(inviteId, eventId, "adaptive@example.test");
    const now = new Date();
    const startsAt = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString();
    const setWindow = (days: number) =>
      db
        .prepare("UPDATE events SET starts_at=?,ends_at=? WHERE id=?")
        .bind(startsAt(days), startsAt(days + 1), eventId)
        .run();

    await setWindow(730);
    await db
      .prepare("UPDATE invites SET last_communication_at=datetime('now','-40 days') WHERE id=?")
      .bind(inviteId)
      .run();
    expect(attendeeInvitationReminderIntervalDays(startsAt(730), now.toISOString(), 12)).toBe(61);
    expect(
      (await runReminderCycle(db, { ...BASE_PAYLOAD, maxInviteReminders: 12, dryRun: true })).preview.attendeeInvites,
    ).toHaveLength(0);

    await db
      .prepare("UPDATE invites SET last_communication_at=datetime('now','-8 days') WHERE id=?")
      .bind(inviteId)
      .run();

    await setWindow(120);
    expect(attendeeInvitationReminderIntervalDays(startsAt(120), now.toISOString(), 12)).toBe(10);
    expect(
      (await runReminderCycle(db, { ...BASE_PAYLOAD, maxInviteReminders: 12, dryRun: true })).preview.attendeeInvites,
    ).toHaveLength(0);

    await setWindow(84);
    expect(attendeeInvitationReminderIntervalDays(startsAt(84), now.toISOString(), 12)).toBe(7);
    expect(
      (await runReminderCycle(db, { ...BASE_PAYLOAD, maxInviteReminders: 12, dryRun: true })).preview.attendeeInvites,
    ).toHaveLength(1);

    await db
      .prepare("UPDATE invites SET reminder_count=1,last_communication_at=datetime('now','-7 days') WHERE id=?")
      .bind(inviteId)
      .run();
    expect(attendeeInvitationReminderIntervalDays(startsAt(84), now.toISOString(), 12, 1)).toBe(8);
    expect(
      (await runReminderCycle(db, { ...BASE_PAYLOAD, maxInviteReminders: 12, dryRun: true })).preview.attendeeInvites,
    ).toHaveLength(0);
  });

  it("queues the attendee reminder subject shown by the active template", async () => {
    const version = await createTemplateVersion(db, {
      templateKey: "attendee_invite",
      content: "Register for {{eventName}}.",
      subjectTemplate: "Your {{eventName}} reminder {{reminderCount}}",
      createdByUserId: null,
    });
    await activateTemplateVersion(db, { templateKey: "attendee_invite", version: version.version });
    await insertAttendeeInvite(crypto.randomUUID(), eventId, "subject@example.test");
    const result = await runReminderCycle(db, BASE_PAYLOAD);
    const [queued] = await queryAll<{ subject: string; payload_json: string }>(
      db,
      "SELECT subject, payload_json FROM email_outbox WHERE recipient_email = 'subject@example.test'",
    );
    expect(result.preview.attendeeInvites[0].subject).toBe("Your PQC Conference 2026 reminder 1");
    expect(queued.subject).toBe(result.preview.attendeeInvites[0].subject);
    expect(JSON.parse(queued.payload_json).__resolvedSubject).toBe(queued.subject);
  });

  it("skips only an attendee whose subject exceeds the render limit", async () => {
    const version = await createTemplateVersion(db, {
      templateKey: "attendee_invite",
      content: "Register for {{eventName}}.",
      subjectTemplate: "{{firstName}}",
      createdByUserId: null,
    });
    await activateTemplateVersion(db, { templateKey: "attendee_invite", version: version.version });
    const invalidId = crypto.randomUUID();
    const validId = crypto.randomUUID();
    await insertAttendeeInvite(invalidId, eventId, "invalid-subject@example.test");
    await insertAttendeeInvite(validId, eventId, "valid-subject@example.test");
    await db.prepare("UPDATE invites SET invitee_first_name=? WHERE id=?").bind("X".repeat(8_193), invalidId).run();
    const userId = crypto.randomUUID();
    await insertUser(userId, "confirmation@example.test");
    await insertPendingRegistration({
      regId: crypto.randomUUID(),
      eventId,
      userId,
      reminderSentAt: new Date(Date.now() - 26 * 3_600_000).toISOString(),
    });

    const dryRun = await runReminderCycle(db, { ...BASE_PAYLOAD, dryRun: true });
    expect(dryRun.inviteRemindersQueued).toBe(1);
    expect(dryRun.preview.attendeeInvites.map((candidate) => candidate.recipientEmail)).toEqual([
      "valid-subject@example.test",
    ]);

    const result = await runReminderCycle(db, BASE_PAYLOAD);
    expect(result.inviteRemindersQueued).toBe(1);
    expect(result.confirmationRemindersQueued).toBe(1);
    expect(
      await queryAll(
        db,
        "SELECT recipient_email FROM email_outbox WHERE recipient_email LIKE '%-subject@example.test'",
      ),
    ).toEqual([{ recipient_email: "valid-subject@example.test" }]);
    expect(
      await queryAll(db, "SELECT id,reminder_count FROM invites WHERE id IN (?,?) ORDER BY id", [invalidId, validId]),
    ).toEqual([invalidId, validId].sort().map((id) => ({ id, reminder_count: id === validId ? 1 : 0 })));
  });

  it("reaches a later speaker invite when the first subject fails and the send limit is one", async () => {
    const version = await createTemplateVersion(db, {
      templateKey: "attendee_invite",
      content: "Register for {{eventName}}.",
      subjectTemplate: "{{firstName}}",
      createdByUserId: null,
    });
    await activateTemplateVersion(db, { templateKey: "attendee_invite", version: version.version });
    const invalidId = crypto.randomUUID();
    const speakerId = crypto.randomUUID();
    await insertAttendeeInvite(invalidId, eventId, "invalid-first@example.test");
    await db
      .prepare("UPDATE invites SET invitee_first_name=?,last_communication_at=datetime('now','-101 days') WHERE id=?")
      .bind("X".repeat(8_193), invalidId)
      .run();
    await insertAttendeeInvite(speakerId, eventId, "speaker-later@example.test", {
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    await db.prepare("UPDATE invites SET invite_type='speaker' WHERE id=?").bind(speakerId).run();

    const result = await runReminderCycle(db, { ...BASE_PAYLOAD, limit: 1 });
    expect(result.inviteRemindersQueued).toBe(1);
    expect(result.preview.speakerInvites.map((candidate) => candidate.recipientEmail)).toEqual([
      "speaker-later@example.test",
    ]);
    expect(
      await queryAll(db, "SELECT id,reminder_count FROM invites WHERE id IN (?,?) ORDER BY id", [invalidId, speakerId]),
    ).toEqual([invalidId, speakerId].sort().map((id) => ({ id, reminder_count: id === speakerId ? 1 : 0 })));
  });

  it("temporarily defers a full failed scan so the next run reaches later invites", async () => {
    const version = await createTemplateVersion(db, {
      templateKey: "attendee_invite",
      content: "Register for {{eventName}}.",
      subjectTemplate: "{{firstName}}",
      createdByUserId: null,
    });
    await activateTemplateVersion(db, { templateKey: "attendee_invite", version: version.version });
    const invalidIds = Array.from({ length: 50 }, () => crypto.randomUUID());
    await db
      .prepare(`INSERT INTO invites
      (id,event_id,invitee_email,invitee_first_name,invite_type,link_secret,status,reminder_count,
       last_communication_at,source_type,max_uses,used_count,created_at)
      SELECT value,?,value||'@example.test',?,'attendee','secret-'||value,'sent',0,
        datetime('now','-101 days'),'direct',1,0,datetime('now','-101 days')
      FROM json_each(?)`)
      .bind(eventId, "X".repeat(8_193), JSON.stringify(invalidIds))
      .run();
    const speakerId = crypto.randomUUID();
    await insertAttendeeInvite(speakerId, eventId, "speaker-after-failures@example.test", {
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    await db.prepare("UPDATE invites SET invite_type='speaker' WHERE id=?").bind(speakerId).run();

    expect((await runReminderCycle(db, { ...BASE_PAYLOAD, limit: 1 })).inviteRemindersQueued).toBe(0);
    expect(await queryAll(db, "SELECT id FROM email_outbox")).toHaveLength(0);
    expect(
      await db
        .prepare("SELECT SUM(reminder_count) AS total FROM invites WHERE id IN (SELECT value FROM json_each(?))")
        .bind(JSON.stringify(invalidIds))
        .first("total"),
    ).toBe(0);
    expect(
      await db
        .prepare("SELECT COUNT(*) AS count FROM invites WHERE reminders_paused_until > ?")
        .bind(new Date().toISOString())
        .first("count"),
    ).toBe(50);
    const next = await runReminderCycle(db, { ...BASE_PAYLOAD, limit: 1 });
    expect(next.preview.speakerInvites.map((candidate) => candidate.recipientEmail)).toEqual([
      "speaker-after-failures@example.test",
    ]);
    expect(next.inviteRemindersQueued).toBe(1);
  });

  it("resolves attendee subject partials and recipient branches before queueing", async () => {
    const greeting = await createTemplateVersion(db, {
      templateKey: "partial_greeting",
      content: "Dear {{firstName}},",
      subjectTemplate: null,
      createdByUserId: null,
    });
    await activateTemplateVersion(db, { templateKey: "partial_greeting", version: greeting.version });
    const version = await createTemplateVersion(db, {
      templateKey: "attendee_invite",
      content: "Register for {{eventName}}.",
      subjectTemplate: "{{> greeting}} {{#if firstName}}Join {{eventName}}{{else}}Join the event{{/if}}",
      createdByUserId: null,
    });
    await activateTemplateVersion(db, { templateKey: "attendee_invite", version: version.version });
    await insertAttendeeInvite(crypto.randomUUID(), eventId, "personal-subject@example.test");
    const result = await runReminderCycle(db, BASE_PAYLOAD);
    const [queued] = await queryAll<{ subject: string; payload_json: string }>(
      db,
      "SELECT subject, payload_json FROM email_outbox WHERE recipient_email = 'personal-subject@example.test'",
    );
    expect(queued.subject).toContain("Dear Alice,");
    expect(queued.subject).toContain("Join PQC Conference 2026");
    expect(queued.subject).not.toContain("{{>");
    expect(result.preview.attendeeInvites[0].subject).toBe(queued.subject);
  });

  it("does not compile placeholder-shaped text in a resolved attendee subject twice", async () => {
    await db.prepare("UPDATE events SET name = ? WHERE id = ?").bind("Summit {{reminderCount}}", eventId).run();
    const version = await createTemplateVersion(db, {
      templateKey: "attendee_invite",
      content: "Register for {{eventName}}.",
      subjectTemplate: "Your {{eventName}} reminder {{reminderCount}}",
      createdByUserId: null,
    });
    await activateTemplateVersion(db, { templateKey: "attendee_invite", version: version.version });
    await insertAttendeeInvite(crypto.randomUUID(), eventId, "literal-subject@example.test");
    await runReminderCycle(db, BASE_PAYLOAD);
    const [queued] = await queryAll<{ subject: string; payload_json: string }>(
      db,
      "SELECT subject, payload_json FROM email_outbox WHERE recipient_email = 'literal-subject@example.test'",
    );
    expect(queued.subject).toBe("Your Summit {{reminderCount}} reminder 1");
    expect(renderSubject("Ignored", "Fallback", JSON.parse(queued.payload_json))).toBe(queued.subject);
  });

  it("includes inviter name in the queued email payload when invite_inviters exist", async () => {
    const userId = crypto.randomUUID();
    const inviterId = crypto.randomUUID();
    const inviteId = crypto.randomUUID();
    await insertUser(userId, "alice@example.test", "Alice", "Attendee");
    await insertUser(inviterId, "inviter@example.test", "Bob", "Inviter");
    await insertAttendeeInvite(inviteId, eventId, "alice@example.test");

    // Record the inviter
    await db
      .prepare(
        `INSERT INTO invite_inviters (id, invite_id, inviter_user_id, source_type, invited_at)
         VALUES (?, ?, ?, 'direct', datetime('now'))`,
      )
      .bind(crypto.randomUUID(), inviteId, inviterId)
      .run();

    await runReminderCycle(db, BASE_PAYLOAD);

    const outbox = await queryAll<{ payload_json: string }>(
      db,
      "SELECT payload_json FROM email_outbox WHERE template_key = 'attendee_invite'",
    );
    expect(outbox).toHaveLength(1);
    const payload = JSON.parse(outbox[0].payload_json) as Record<string, unknown>;
    const rendered = await renderEmail("{{inviterName}}", payload, "{{{body_html}}}");
    expect(rendered.text).toContain("Bob Inviter");
  });

  it("does not queue or timestamp an invite reminder after the event schedule changes", async () => {
    const inviteId = crypto.randomUUID();
    await insertAttendeeInvite(inviteId, eventId, "schedule-race@example.test");
    const [before] = await queryAll<{ last_communication_at: string }>(
      db,
      "SELECT last_communication_at FROM invites WHERE id = ?",
      [inviteId],
    );

    const gate = gateNextBatch(db);
    const staleReminderRun = runInviteReminders(gate.db, {
      appBaseUrl: BASE_URL,
      limit: 100,
      maxInviteReminders: 3,
      cutoff: new Date().toISOString(),
      now: new Date().toISOString(),
    });
    await gate.reached;

    await db
      .prepare(
        "UPDATE events SET starts_at = datetime(starts_at, '-1 day'), ends_at = datetime(ends_at, '-1 day') WHERE id = ?",
      )
      .bind(eventId)
      .run();
    gate.release();

    const result = await staleReminderRun;
    expect(result.inviteRemindersQueued).toBe(0);
    await expect(
      queryAll<{ reminder_count: number; last_communication_at: string }>(
        db,
        "SELECT reminder_count, last_communication_at FROM invites WHERE id = ?",
        [inviteId],
      ),
    ).resolves.toEqual([{ reminder_count: 0, last_communication_at: before.last_communication_at }]);
    await expect(
      queryAll<{ total: number }>(db, "SELECT COUNT(*) AS total FROM email_outbox WHERE event_id = ?", [eventId]),
    ).resolves.toEqual([{ total: 0 }]);
  });

  it("does not queue an attendee reminder after its event policy is disabled before commit", async () => {
    const inviteId = crypto.randomUUID();
    await insertAttendeeInvite(inviteId, eventId, "policy-race@example.test");
    const gate = gateNextBatch(db);
    const staleReminderRun = runInviteReminders(gate.db, {
      appBaseUrl: BASE_URL,
      limit: 100,
      maxInviteReminders: 3,
      cutoff: new Date().toISOString(),
      now: new Date().toISOString(),
    });
    await gate.reached;
    await db
      .prepare("UPDATE events SET settings_json = ? WHERE id = ?")
      .bind(JSON.stringify({ invitationReminders: { intervalDays: 28, maxReminders: 0 } }), eventId)
      .run();
    gate.release();

    expect((await staleReminderRun).inviteRemindersQueued).toBe(0);
    expect(
      await queryAll<{ reminder_count: number }>(db, "SELECT reminder_count FROM invites WHERE id = ?", [inviteId]),
    ).toEqual([{ reminder_count: 0 }]);
    expect(
      await queryAll<{ id: string }>(db, "SELECT id FROM email_outbox WHERE event_id = ?", [eventId]),
    ).toHaveLength(0);
  });

  it("skips attendee invite when the event has already started", async () => {
    // Override the seeded event to be in the past
    await db.prepare("UPDATE events SET starts_at = datetime('now', '-1 day') WHERE id = ?").bind(eventId).run();

    const inviteId = crypto.randomUUID();
    await insertAttendeeInvite(inviteId, eventId, "past@example.test");

    const result = await runReminderCycle(db, BASE_PAYLOAD);

    expect(result.inviteRemindersQueued).toBe(0);
    expect(result.preview.attendeeInvites).toHaveLength(0);
    const outbox = await queryAll(db, "SELECT id FROM email_outbox");
    expect(outbox).toHaveLength(0);
  });

  it("applies attendee eligibility before LIMIT so stale rows cannot exhaust the reminder budget", async () => {
    const staleEventId = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO events
           (id, slug, name, timezone, registration_mode, invite_limit_attendee, settings_json,
            starts_at, created_at, updated_at)
         VALUES (?, 'stale-event', 'Stale Event', 'UTC', 'open', 5, '{}',
                 datetime('now', '-1 day'), datetime('now'), datetime('now'))`,
      )
      .bind(staleEventId)
      .run();
    await insertAttendeeInvite(crypto.randomUUID(), staleEventId, "stale@example.test");
    await db
      .prepare("UPDATE invites SET last_communication_at = datetime('now', '-10 days') WHERE event_id = ?")
      .bind(staleEventId)
      .run();
    await insertAttendeeInvite(crypto.randomUUID(), eventId, "eligible@example.test");

    const result = await runReminderCycle(db, { ...BASE_PAYLOAD, limit: 1 });

    expect(result.inviteRemindersQueued).toBe(1);
    expect(result.preview.attendeeInvites.map((invite) => invite.recipientEmail)).toEqual(["eligible@example.test"]);
  });

  it("skips attendee invite that has reached the reminder limit", async () => {
    const inviteId = crypto.randomUUID();
    await insertAttendeeInvite(inviteId, eventId, "capped@example.test", { reminderCount: 3 });

    const result = await runReminderCycle(db, { ...BASE_PAYLOAD, maxInviteReminders: 3 });

    expect(result.inviteRemindersQueued).toBe(0);
  });

  // ── Section 2: Co-speaker invite reminders ───────────────────────────────────

  it("queues an email and updates state for an eligible co-speaker invite", async () => {
    const proposerId = crypto.randomUUID();
    const coSpeakerId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    const speakerRowId = crypto.randomUUID();

    await insertUser(proposerId, "proposer@example.test", "Sam", "Proposer");
    await insertUser(coSpeakerId, "cospeaker@example.test", "Jo", "Speaker");
    await insertProposalAndSpeaker({
      proposalId,
      speakerId: speakerRowId,
      userId: coSpeakerId,
      eventId,
      proposalStatus: "submitted",
      speakerStatus: "invited",
      speakerRole: "co_speaker",
    });
    // Set proposer_user_id to proposerId on the proposal
    await db
      .prepare("UPDATE session_proposals SET proposer_user_id = ? WHERE id = ?")
      .bind(proposerId, proposalId)
      .run();

    const result = await runReminderCycle(db, BASE_PAYLOAD);

    expect(result.speakerInviteRemindersQueued).toBe(1);
    expect(result.preview.coSpeakerInvites).toHaveLength(1);
    expect(result.preview.coSpeakerInvites[0].recipientEmail).toBe("cospeaker@example.test");

    // The stable revocation secret must not rotate when a reminder is sent.
    const speaker = (
      await queryAll<{ manage_link_secret: string | null; speaker_invite_reminder_count: number }>(
        db,
        "SELECT manage_link_secret, speaker_invite_reminder_count FROM proposal_speakers WHERE id = ?",
        speakerRowId,
      )
    )[0];
    expect(speaker.manage_link_secret).toBe(`speaker-manage-secret-${speakerRowId}`);
    expect(speaker.speaker_invite_reminder_count).toBe(1);

    // Email queued
    const outbox = await queryAll<{ template_key: string; recipient_email: string }>(
      db,
      "SELECT template_key, recipient_email FROM email_outbox",
    );
    expect(outbox).toHaveLength(1);
    expect(outbox[0].template_key).toBe("co_speaker_invite");
    expect(outbox[0].recipient_email).toBe("cospeaker@example.test");
  });

  it("does not consume a co-speaker reminder when the canonical email changes before commit", async () => {
    const userId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    const speakerRowId = crypto.randomUUID();
    await insertUser(userId, "old-cospeaker@example.test");
    await insertProposalAndSpeaker({
      proposalId,
      speakerId: speakerRowId,
      userId,
      eventId,
      proposalStatus: "submitted",
      speakerStatus: "invited",
      speakerRole: "co_speaker",
    });

    const gate = gateNextBatch(db);
    const staleReminderRun = runReminderCycle(gate.db, BASE_PAYLOAD);
    await gate.reached;
    await db
      .prepare("UPDATE users SET email = ?, normalized_email = ?, updated_at = datetime('now') WHERE id = ?")
      .bind("new-cospeaker@example.test", "new-cospeaker@example.test", userId)
      .run();
    gate.release();

    await expect(staleReminderRun).resolves.toMatchObject({ speakerInviteRemindersQueued: 0 });
    await expect(
      queryAll<{ speaker_invite_reminder_count: number }>(
        db,
        "SELECT speaker_invite_reminder_count FROM proposal_speakers WHERE id = ?",
        [speakerRowId],
      ),
    ).resolves.toEqual([{ speaker_invite_reminder_count: 0 }]);
    await expect(queryAll(db, "SELECT id FROM email_outbox")).resolves.toHaveLength(0);
  });

  it("does not select an expired co-speaker invitation for reminders", async () => {
    const userId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    const speakerRowId = crypto.randomUUID();
    await insertUser(userId, "expired-cospeaker@example.test");
    await insertProposalAndSpeaker({
      proposalId,
      speakerId: speakerRowId,
      userId,
      eventId,
      proposalStatus: "submitted",
      speakerStatus: "invited",
      speakerRole: "co_speaker",
    });
    await db
      .prepare("UPDATE proposal_speakers SET invite_expires_at = ? WHERE id = ?")
      .bind("2020-01-01T00:00:00.000Z", speakerRowId)
      .run();

    const result = await runReminderCycle(db, BASE_PAYLOAD);
    expect(result.speakerInviteRemindersQueued).toBe(0);
    expect(result.preview.coSpeakerInvites).toHaveLength(0);
    await expect(queryAll(db, "SELECT id FROM email_outbox")).resolves.toHaveLength(0);
  });

  it("skips co-speaker reminder when proposal is rejected", async () => {
    const userId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    const speakerRowId = crypto.randomUUID();
    await insertUser(userId, "rejected@example.test");
    await insertProposalAndSpeaker({
      proposalId,
      speakerId: speakerRowId,
      userId,
      eventId,
      proposalStatus: "rejected",
      speakerStatus: "invited",
    });

    const result = await runReminderCycle(db, BASE_PAYLOAD);

    expect(result.speakerInviteRemindersQueued).toBe(0);
  });

  it("excludes a canceled proposal from reminders and the due-reminder preview", async () => {
    const userId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    await insertUser(userId, "canceled@example.test");
    await insertProposalAndSpeaker({
      proposalId,
      speakerId: crypto.randomUUID(),
      userId,
      eventId,
      proposalStatus: "canceled",
      speakerStatus: "invited",
    });

    const result = await runReminderCycle(db, BASE_PAYLOAD);
    const preview = await runReminderCycle(db, { ...BASE_PAYLOAD, dryRun: true });

    expect(result.speakerInviteRemindersQueued).toBe(0);
    expect(preview.preview.speakerInvites.filter((row) => row.recipientEmail === "canceled@example.test")).toHaveLength(
      0,
    );
  });

  // ── Section 3: Presentation upload reminders ─────────────────────────────────

  it.each([false, true])("honors the current configured panel presentation flag (%s)", async (required) => {
    await db
      .prepare("UPDATE events SET settings_json = ? WHERE id = ?")
      .bind(
        JSON.stringify({
          proposal: { sessionTypes: [{ label: "panel", name: "Expert conversation", requiresPresentation: required }] },
        }),
        eventId,
      )
      .run();
    const userId = crypto.randomUUID();
    const speakerId = crypto.randomUUID();
    await insertUser(userId, "panelist@example.test");
    await insertProposalAndSpeaker({
      proposalId: crypto.randomUUID(),
      speakerId,
      userId,
      eventId,
      proposalStatus: "accepted",
      speakerStatus: "confirmed",
      proposalType: "PANEL",
      presentationDeadline: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    const preview = await runReminderCycle(db, { ...BASE_PAYLOAD, dryRun: true });
    expect(preview.presentationRemindersQueued).toBe(required ? 1 : 0);
    const result = await runReminderCycle(db, BASE_PAYLOAD);
    expect(result.presentationRemindersQueued).toBe(required ? 1 : 0);
    expect(
      await queryAll(db, "SELECT id FROM email_outbox WHERE template_key = 'presentation_upload_request'"),
    ).toHaveLength(required ? 1 : 0);
    expect(
      await queryAll(db, "SELECT presentation_reminder_count FROM proposal_speakers WHERE id = ?", [speakerId]),
    ).toEqual([{ presentation_reminder_count: required ? 1 : 0 }]);
  });

  it("does not let an optional panel consume the required presentation reminder limit", async () => {
    await db
      .prepare("UPDATE events SET settings_json = ? WHERE id = ?")
      .bind(
        JSON.stringify({
          proposal: {
            sessionTypes: [
              { label: "panel", requiresPresentation: false },
              { label: "custom", name: "Research", requiresPresentation: true },
            ],
          },
        }),
        eventId,
      )
      .run();
    for (const proposalType of ["panel", "custom"]) {
      const userId = crypto.randomUUID();
      await insertUser(userId, `${proposalType}@example.test`);
      await insertProposalAndSpeaker({
        proposalId: crypto.randomUUID(),
        speakerId: crypto.randomUUID(),
        userId,
        eventId,
        proposalStatus: "accepted",
        speakerStatus: "confirmed",
        proposalType,
        presentationDeadline: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      });
    }
    const result = await runReminderCycle(db, { ...BASE_PAYLOAD, limit: 1 });
    expect(result.presentationRemindersQueued).toBe(1);
    expect(result.preview.presentationUploads[0].recipientEmail).toBe("custom@example.test");
  });

  it("does not queue or consume a reminder if presentation requirements change during the batch", async () => {
    const userId = crypto.randomUUID();
    const speakerId = crypto.randomUUID();
    await insertUser(userId, "presenter@example.test");
    await insertProposalAndSpeaker({
      proposalId: crypto.randomUUID(),
      speakerId,
      userId,
      eventId,
      proposalStatus: "accepted",
      speakerStatus: "confirmed",
      presentationDeadline: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    const gate = gateNextBatch(db);
    const pending = runReminderCycle(gate.db, BASE_PAYLOAD);
    await gate.reached;
    await db
      .prepare("UPDATE events SET settings_json = ? WHERE id = ?")
      .bind(
        JSON.stringify({
          proposal: { sessionTypes: [{ label: "talk", requiresPresentation: false }] },
        }),
        eventId,
      )
      .run();
    gate.release();
    await expect(pending).resolves.toMatchObject({ presentationRemindersQueued: 0 });
    expect(await queryAll(db, "SELECT id FROM email_outbox")).toHaveLength(0);
    expect(
      await queryAll(db, "SELECT presentation_reminder_count FROM proposal_speakers WHERE id = ?", [speakerId]),
    ).toEqual([{ presentation_reminder_count: 0 }]);
  });

  it("queues an email and updates state for an eligible presentation reminder", async () => {
    const userId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    const speakerRowId = crypto.randomUUID();
    await insertUser(userId, "speaker@example.test", "Sam", "Speaker");
    await insertProposalAndSpeaker({
      proposalId,
      speakerId: speakerRowId,
      userId,
      eventId,
      proposalStatus: "accepted",
      speakerStatus: "confirmed",
      speakerRole: "proposer",
      presentationDeadline: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });

    const result = await runReminderCycle(db, BASE_PAYLOAD);

    expect(result.presentationRemindersQueued).toBe(1);
    expect(result.preview.presentationUploads).toHaveLength(1);
    expect(result.preview.presentationUploads[0].recipientEmail).toBe("speaker@example.test");

    const speaker = (
      await queryAll<{ presentation_reminder_count: number; manage_link_secret: string | null }>(
        db,
        "SELECT presentation_reminder_count, manage_link_secret FROM proposal_speakers WHERE id = ?",
        speakerRowId,
      )
    )[0];
    expect(speaker.presentation_reminder_count).toBe(1);
    expect(speaker.manage_link_secret).toBe(`speaker-manage-secret-${speakerRowId}`);

    const outbox = await queryAll<{ template_key: string }>(db, "SELECT template_key FROM email_outbox");
    expect(outbox).toHaveLength(1);
    expect(outbox[0].template_key).toBe("presentation_upload_request");
  });

  it("reminds for an explicit slide deadline when the event start is not set", async () => {
    const userId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    const speakerId = crypto.randomUUID();
    await insertUser(userId, "speaker-unscheduled@example.test", "Sam", "Speaker");
    await insertProposalAndSpeaker({
      proposalId,
      speakerId,
      userId,
      eventId,
      proposalStatus: "accepted",
      speakerStatus: "confirmed",
      speakerRole: "proposer",
      presentationDeadline: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    await db.prepare("UPDATE events SET starts_at = NULL WHERE id = ?").bind(eventId).run();

    expect((await runReminderCycle(db, BASE_PAYLOAD)).presentationRemindersQueued).toBe(1);
  });

  it("continues presentation reminders after the initial due date without calling them a final deadline", async () => {
    const userId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    const speakerId = crypto.randomUUID();
    await insertUser(userId, "overdue-speaker@example.test", "Sam", "Speaker");
    await insertProposalAndSpeaker({
      proposalId,
      speakerId,
      userId,
      eventId,
      proposalStatus: "accepted",
      speakerStatus: "confirmed",
      speakerRole: "proposer",
      presentationDeadline: new Date(Date.now() - 60_000).toISOString(),
    });
    const result = await runReminderCycle(db, BASE_PAYLOAD);
    expect(result.presentationRemindersQueued).toBe(1);
    const [outbox] = await queryAll<{ subject: string; payload_json: string }>(
      db,
      "SELECT subject, payload_json FROM email_outbox WHERE template_key = 'presentation_upload_request'",
    );
    expect(outbox.subject).toContain("Slides overdue");
    expect(JSON.parse(outbox.payload_json).isOverdue).toBe(true);
  });

  it("does not consume a presentation reminder when the canonical email changes before commit", async () => {
    const userId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    const speakerRowId = crypto.randomUUID();
    await insertUser(userId, "old-presenter@example.test");
    await insertProposalAndSpeaker({
      proposalId,
      speakerId: speakerRowId,
      userId,
      eventId,
      proposalStatus: "accepted",
      speakerStatus: "confirmed",
      speakerRole: "proposer",
      presentationDeadline: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });

    const gate = gateNextBatch(db);
    const staleReminderRun = runReminderCycle(gate.db, BASE_PAYLOAD);
    await gate.reached;
    await db
      .prepare("UPDATE users SET email = ?, normalized_email = ?, updated_at = datetime('now') WHERE id = ?")
      .bind("new-presenter@example.test", "new-presenter@example.test", userId)
      .run();
    gate.release();

    await expect(staleReminderRun).resolves.toMatchObject({ presentationRemindersQueued: 0 });
    await expect(
      queryAll<{ presentation_reminder_count: number }>(
        db,
        "SELECT presentation_reminder_count FROM proposal_speakers WHERE id = ?",
        [speakerRowId],
      ),
    ).resolves.toEqual([{ presentation_reminder_count: 0 }]);
    await expect(queryAll(db, "SELECT id FROM email_outbox")).resolves.toHaveLength(0);
  });

  it("skips presentation reminder when the deadline is beyond the lead days window", async () => {
    const userId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    const speakerRowId = crypto.randomUUID();
    await insertUser(userId, "speaker-far@example.test", "Sam", "Speaker");
    await insertProposalAndSpeaker({
      proposalId,
      speakerId: speakerRowId,
      userId,
      eventId,
      proposalStatus: "accepted",
      speakerStatus: "confirmed",
      speakerRole: "proposer",
      presentationDeadline: new Date(Date.now() + 15 * 86_400_000).toISOString(), // 15 days out
    });

    const result = await runReminderCycle(db, { ...BASE_PAYLOAD, presentationReminderLeadDays: 10 });

    expect(result.presentationRemindersQueued).toBe(0);
  });

  it("skips presentation reminder when slide has already been uploaded", async () => {
    const userId = crypto.randomUUID();
    const proposalId = crypto.randomUUID();
    const speakerRowId = crypto.randomUUID();
    await insertUser(userId, "done@example.test");
    await insertProposalAndSpeaker({
      proposalId,
      speakerId: speakerRowId,
      userId,
      eventId,
      proposalStatus: "accepted",
      speakerStatus: "confirmed",
    });
    await db
      .prepare(
        `INSERT INTO presentation_versions (id, proposal_id, version_number, r2_key, uploaded_by_user_id, uploaded_at, is_current)
         VALUES (lower(hex(randomblob(16))), ?, 1, 'presentations/test/slide.pdf', ?, datetime('now'), 1)`,
      )
      .bind(proposalId, userId)
      .run();

    const result = await runReminderCycle(db, BASE_PAYLOAD);

    expect(result.presentationRemindersQueued).toBe(0);
  });

  // ── Section 4: Registration confirmation reminders ────────────────────────────

  it("queues a pending-confirmation reminder with a fresh confirmation URL", async () => {
    const userId = crypto.randomUUID();
    const regId = crypto.randomUUID();
    await insertUser(userId, "confirm@example.test", "Chris", "Reg");
    await insertPendingRegistration({
      regId,
      eventId,
      userId,
      deadlineAt: new Date(Date.now() + 12 * 24 * 3_600_000).toISOString(),
      reminderSentAt: new Date(Date.now() - 26 * 3_600_000).toISOString(),
    });
    const result = await runReminderCycle(db, BASE_PAYLOAD);

    expect(result.confirmationRemindersQueued).toBe(1);
    expect(result.preview.registrationConfirmations).toHaveLength(1);
    expect(result.preview.registrationConfirmations[0].recipientEmail).toBe("confirm@example.test");

    const reg = (
      await queryAll<{
        confirmation_link_secret: string;
        confirmation_reminder_sent_at: string | null;
      }>(db, "SELECT confirmation_link_secret, confirmation_reminder_sent_at FROM registrations WHERE id = ?", regId)
    )[0];
    expect(reg.confirmation_link_secret).toBe(`conf-hash-${regId}`);
    expect(reg.confirmation_reminder_sent_at).not.toBeNull();

    const outbox = await queryAll<{ template_key: string; payload_json: string }>(
      db,
      "SELECT template_key, payload_json FROM email_outbox WHERE template_key = 'registration_confirmation_reminder'",
    );
    expect(outbox).toHaveLength(1);
    expect(outbox[0].template_key).toBe("registration_confirmation_reminder");
    expect(outbox[0].payload_json).toContain("/register/confirm/?event=pqc-2026&id=");
    expect(outbox[0].payload_json).toContain("&token=");
    expect(outbox[0].payload_json).not.toContain("original-token");
  });

  it("skips confirmation reminder when the last reminder was sent less than the configured interval ago", async () => {
    const userId = crypto.randomUUID();
    const regId = crypto.randomUUID();
    await insertUser(userId, "early@example.test");
    await insertPendingRegistration({
      regId,
      eventId,
      userId,
      deadlineAt: new Date(Date.now() + 11 * 24 * 3_600_000).toISOString(),
      reminderSentAt: new Date(Date.now() - 6 * 3_600_000).toISOString(),
    });

    const result = await runReminderCycle(db, BASE_PAYLOAD);

    expect(result.confirmationRemindersQueued).toBe(0);
  });

  it("uses the final configured reminder as a cancellation warning", async () => {
    const userId = crypto.randomUUID();
    const regId = crypto.randomUUID();
    await insertUser(userId, "warning@example.test");
    await insertPendingRegistration({
      regId,
      eventId,
      userId,
      deadlineAt: new Date(Date.now() + 22 * 3_600_000).toISOString(),
      reminderSentAt: new Date(Date.now() - 26 * 3_600_000).toISOString(),
    });

    const result = await runReminderCycle(db, BASE_PAYLOAD);

    expect(result.confirmationRemindersQueued).toBe(1);
    expect(result.preview.registrationConfirmations[0].subject).toContain("will be cancelled");

    const payloadRow = (
      await queryAll<{ payload_json: string }>(
        db,
        "SELECT payload_json FROM email_outbox WHERE template_key = 'registration_confirmation_reminder' ORDER BY created_at DESC LIMIT 1",
      )
    )[0];
    expect(payloadRow.payload_json).toContain("hours");
  });

  it("cancels pending confirmations after the configured reminder count and notifies the attendee", async () => {
    const userId = crypto.randomUUID();
    const regId = crypto.randomUUID();
    await insertUser(userId, "expired@example.test");
    await insertPendingRegistration({
      regId,
      eventId,
      userId,
      deadlineAt: new Date(Date.now() - 24 * 3_600_000).toISOString(),
      reminderSentAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    });
    for (let index = 0; index < BASE_PAYLOAD.maxPendingConfirmationReminders; index += 1) {
      await insertRegistrationEmailOutbox({
        eventId,
        userId,
        recipientEmail: "expired@example.test",
        templateKey: "registration_confirmation_reminder",
        createdAt: new Date(Date.now() - (index + 2) * 86_400_000).toISOString(),
      });
    }

    const result = await runReminderCycle(db, BASE_PAYLOAD);

    expect(result.confirmationRemindersQueued).toBe(0);
    expect(result.confirmationCancellationsProcessed).toBe(1);

    const reg = (
      await queryAll<{ status: string; cancelled_at: string | null }>(
        db,
        "SELECT status, cancelled_at FROM registrations WHERE id = ?",
        regId,
      )
    )[0];
    expect(reg.status).toBe("cancelled");
    expect(reg.cancelled_at).not.toBeNull();

    const outbox = await queryAll<{ template_key: string }>(
      db,
      "SELECT template_key FROM email_outbox ORDER BY created_at DESC LIMIT 1",
    );
    expect(outbox[0].template_key).toBe("registration_updated");
  });

  it("does not cancel a confirmation that was refreshed after the expiration snapshot", async () => {
    const userId = crypto.randomUUID();
    const regId = crypto.randomUUID();
    await insertUser(userId, "expiration-race@example.test");
    await insertPendingRegistration({
      regId,
      eventId,
      userId,
      deadlineAt: new Date(Date.now() - 24 * 3_600_000).toISOString(),
      reminderSentAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    });
    await reservePendingEmail(userId, regId, "fresh-confirmation@example.test");

    const gate = gateNextBatch(db);
    const staleReminderRun = runReminderCycle(gate.db, BASE_PAYLOAD);
    await gate.reached;

    const refreshedDeadline = new Date(Date.now() + 24 * 3_600_000).toISOString();
    const refreshedReminderAt = new Date().toISOString();
    await db
      .prepare(
        `UPDATE registrations
            SET confirmation_link_secret = ?, pending_confirmation_deadline_at = ?, confirmation_reminder_sent_at = ?
          WHERE id = ?`,
      )
      .bind("fresh-confirmation-secret", refreshedDeadline, refreshedReminderAt, regId)
      .run();
    gate.release();

    const result = await staleReminderRun;
    expect(result.confirmationCancellationsProcessed).toBe(0);
    await expect(
      queryAll<{
        status: string;
        confirmation_link_secret: string | null;
        pending_confirmation_deadline_at: string | null;
      }>(
        db,
        `SELECT status, confirmation_link_secret, pending_confirmation_deadline_at
           FROM registrations WHERE id = ?`,
        [regId],
      ),
    ).resolves.toEqual([
      {
        status: "pending_email_confirmation",
        confirmation_link_secret: "fresh-confirmation-secret",
        pending_confirmation_deadline_at: refreshedDeadline,
      },
    ]);
    await expect(
      queryAll<{ pending_email: string | null }>(db, "SELECT pending_email FROM users WHERE id = ?", [userId]),
    ).resolves.toEqual([{ pending_email: "fresh-confirmation@example.test" }]);
    await expect(
      queryAll<{ total: number }>(db, "SELECT COUNT(*) AS total FROM email_outbox WHERE template_key = ?", [
        "registration_updated",
      ]),
    ).resolves.toEqual([{ total: 0 }]);
  });

  it("does not queue or timestamp a reminder after the confirmation state changes", async () => {
    const userId = crypto.randomUUID();
    const regId = crypto.randomUUID();
    await insertUser(userId, "reminder-race@example.test");
    await insertPendingRegistration({
      regId,
      eventId,
      userId,
      deadlineAt: new Date(Date.now() + 12 * 24 * 3_600_000).toISOString(),
      reminderSentAt: new Date(Date.now() - 26 * 3_600_000).toISOString(),
    });

    const gate = gateNextBatch(db);
    const staleReminderRun = runReminderCycle(gate.db, BASE_PAYLOAD);
    await gate.reached;

    const refreshedDeadline = new Date(Date.now() + 24 * 3_600_000).toISOString();
    await db
      .prepare(
        `UPDATE registrations
            SET confirmation_link_secret = ?, pending_confirmation_deadline_at = ?, confirmation_reminder_sent_at = NULL
          WHERE id = ?`,
      )
      .bind("refreshed-reminder-secret", refreshedDeadline, regId)
      .run();
    gate.release();

    const result = await staleReminderRun;
    expect(result.confirmationRemindersQueued).toBe(0);
    await expect(
      queryAll<{ confirmation_link_secret: string; confirmation_reminder_sent_at: string | null }>(
        db,
        "SELECT confirmation_link_secret, confirmation_reminder_sent_at FROM registrations WHERE id = ?",
        [regId],
      ),
    ).resolves.toEqual([
      { confirmation_link_secret: "refreshed-reminder-secret", confirmation_reminder_sent_at: null },
    ]);
    await expect(
      queryAll<{ total: number }>(db, "SELECT COUNT(*) AS total FROM email_outbox WHERE template_key = ?", [
        "registration_confirmation_reminder",
      ]),
    ).resolves.toEqual([{ total: 0 }]);
  });

  // ── Email-change scenarios ────────────────────────────────────────────────────

  it("sends confirmation reminders directly to the pending new address", async () => {
    const userId = crypto.randomUUID();
    const regId = crypto.randomUUID();
    const deadlineAt = new Date(Date.now() + 12 * 24 * 3_600_000).toISOString();
    // The new mailbox is the proof target; the old address is notification-only.
    const expiredTtl = new Date(Date.now() - 3_600_000).toISOString();
    await insertUser(userId, "old-bouncing@example.test", "Maria", "S");
    await insertPendingRegistration({
      regId,
      eventId,
      userId,
      deadlineAt,
      reminderSentAt: new Date(Date.now() - 26 * 3_600_000).toISOString(),
    });
    await reservePendingEmail(userId, regId, "new-correct@example.test", expiredTtl);

    const result = await runReminderCycle(db, BASE_PAYLOAD);

    expect(result.confirmationRemindersQueued).toBe(1);
    expect(result.preview.registrationConfirmations[0].recipientEmail).toBe("new-correct@example.test");

    const outbox = await queryAll<{ recipient_email: string }>(
      db,
      "SELECT recipient_email FROM email_outbox WHERE template_key = 'registration_confirmation_reminder'",
    );
    expect(outbox).toHaveLength(1);
    expect(outbox[0].recipient_email).toBe("new-correct@example.test");

    // pending_email_expires_at must be extended to the confirmation deadline so
    // subsequent reminder links remain clickable beyond the initial TTL window.
    const user = await queryAll<{ pending_email_expires_at: string }>(
      db,
      "SELECT pending_email_expires_at FROM users WHERE id = ?",
      userId,
    );
    expect(new Date(user[0].pending_email_expires_at).getTime()).toBeGreaterThan(new Date(expiredTtl).getTime());
    expect(new Date(user[0].pending_email_expires_at).getTime()).toBeGreaterThanOrEqual(new Date(deadlineAt).getTime());
  });

  it("does not send a cancellation status email to the unverified pending address", async () => {
    const userId = crypto.randomUUID();
    const regId = crypto.randomUUID();
    await insertUser(userId, "old-bouncing@example.test", "Maria", "S");
    await insertPendingRegistration({
      regId,
      eventId,
      userId,
      deadlineAt: new Date(Date.now() - 24 * 3_600_000).toISOString(),
      reminderSentAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    });
    await reservePendingEmail(userId, regId, "new-correct@example.test");
    for (let index = 0; index < BASE_PAYLOAD.maxPendingConfirmationReminders; index += 1) {
      await insertRegistrationEmailOutbox({
        eventId,
        userId,
        recipientEmail: "new-correct@example.test",
        templateKey: "registration_confirmation_reminder",
        createdAt: new Date(Date.now() - (index + 2) * 86_400_000).toISOString(),
      });
    }

    const result = await runReminderCycle(db, BASE_PAYLOAD);

    expect(result.confirmationCancellationsProcessed).toBe(1);

    const reg = (await queryAll<{ status: string }>(db, "SELECT status FROM registrations WHERE id = ?", regId))[0];
    expect(reg.status).toBe("cancelled");

    // Only confirmation messages may use the pending address. Cancellation is
    // an ordinary status notification and therefore stays on the canonical address.
    const outbox = await queryAll<{ recipient_email: string; template_key: string }>(
      db,
      "SELECT recipient_email, template_key FROM email_outbox ORDER BY created_at DESC LIMIT 1",
    );
    expect(outbox[0].template_key).toBe("registration_updated");
    expect(outbox[0].recipient_email).toBe("old-bouncing@example.test");
  });

  it("clears pending_email on the user when the last pending-confirmation registration is cancelled on timeout", async () => {
    const userId = crypto.randomUUID();
    const regId = crypto.randomUUID();
    await insertUser(userId, "old-bouncing@example.test");
    await insertPendingRegistration({
      regId,
      eventId,
      userId,
      deadlineAt: new Date(Date.now() - 24 * 3_600_000).toISOString(),
      reminderSentAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    });
    await reservePendingEmail(
      userId,
      regId,
      "new-correct@example.test",
      new Date(Date.now() + 86_400_000).toISOString(),
    );
    for (let index = 0; index < BASE_PAYLOAD.maxPendingConfirmationReminders; index += 1) {
      await insertRegistrationEmailOutbox({
        eventId,
        userId,
        recipientEmail: "new-correct@example.test",
        templateKey: "registration_confirmation_reminder",
        createdAt: new Date(Date.now() - (index + 2) * 86_400_000).toISOString(),
      });
    }

    await runReminderCycle(db, BASE_PAYLOAD);

    const user = await queryAll<{ pending_email: string | null }>(
      db,
      "SELECT pending_email FROM users WHERE id = ?",
      userId,
    );
    expect(user[0].pending_email).toBeNull();
  });

  it("does not clear pending_email when another pending-confirmation registration still exists for the same user", async () => {
    const userId = crypto.randomUUID();
    const regId1 = crypto.randomUUID();
    const regId2 = crypto.randomUUID();
    await insertUser(userId, "shared@example.test");
    // reg1 is past its deadline — will be cancelled.
    await insertPendingRegistration({
      regId: regId1,
      eventId,
      userId,
      deadlineAt: new Date(Date.now() - 24 * 3_600_000).toISOString(),
      reminderSentAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    });
    for (let index = 0; index < BASE_PAYLOAD.maxPendingConfirmationReminders; index += 1) {
      await insertRegistrationEmailOutbox({
        eventId,
        userId,
        recipientEmail: "pending@example.test",
        templateKey: "registration_confirmation_reminder",
        createdAt: new Date(Date.now() - (index + 2) * 86_400_000).toISOString(),
      });
    }
    // reg2 for a second event is still within its deadline — must survive.
    const otherEventId = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO events (id, slug, name, timezone, registration_mode, invite_limit_attendee, settings_json, created_at, updated_at)
         VALUES (?, 'other-event-2', 'Other Event 2', 'UTC', 'open', 5, '{}', datetime('now'), datetime('now'))`,
      )
      .bind(otherEventId)
      .run();
    await insertPendingRegistration({
      regId: regId2,
      eventId: otherEventId,
      userId,
      deadlineAt: new Date(Date.now() + 10 * 24 * 3_600_000).toISOString(),
      reminderSentAt: null,
    });
    await reservePendingEmail(userId, regId2, "pending@example.test");

    await runReminderCycle(db, BASE_PAYLOAD);

    const reg1 = (await queryAll<{ status: string }>(db, "SELECT status FROM registrations WHERE id = ?", regId1))[0];
    expect(reg1.status).toBe("cancelled");

    // pending_email must be preserved because reg2 owns the request.
    const user = await queryAll<{ pending_email: string | null }>(
      db,
      "SELECT pending_email FROM users WHERE id = ?",
      userId,
    );
    expect(user[0].pending_email).toBe("pending@example.test");
  });

  it("does not shorten pending_email_expires_at when a shorter-deadline registration is processed after a longer-deadline one", async () => {
    const userId = crypto.randomUUID();
    const regId1 = crypto.randomUUID();
    const regId2 = crypto.randomUUID();
    const longerDeadline = new Date(Date.now() + 20 * 24 * 3_600_000).toISOString();
    const shorterDeadline = new Date(Date.now() + 5 * 24 * 3_600_000).toISOString();
    await insertUser(userId, "shared@example.test");
    // Two registrations for the same user — different events, different deadlines.
    await insertPendingRegistration({
      regId: regId1,
      eventId,
      userId,
      deadlineAt: longerDeadline,
      reminderSentAt: new Date(Date.now() - 26 * 3_600_000).toISOString(),
    });
    const otherEventId = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO events (id, slug, name, timezone, registration_mode, invite_limit_attendee, settings_json, created_at, updated_at)
         VALUES (?, 'other-event', 'Other Event', 'UTC', 'open', 5, '{}', datetime('now'), datetime('now'))`,
      )
      .bind(otherEventId)
      .run();
    await insertPendingRegistration({
      regId: regId2,
      eventId: otherEventId,
      userId,
      deadlineAt: shorterDeadline,
      reminderSentAt: new Date(Date.now() - 26 * 3_600_000).toISOString(),
    });
    await reservePendingEmail(userId, regId1, "pending@example.test", shorterDeadline);

    await runReminderCycle(db, BASE_PAYLOAD);

    const user = await queryAll<{ pending_email_expires_at: string }>(
      db,
      "SELECT pending_email_expires_at FROM users WHERE id = ?",
      userId,
    );
    // The longer deadline must win — the shorter one must not clobber it.
    expect(new Date(user[0].pending_email_expires_at).getTime()).toBeGreaterThanOrEqual(
      new Date(longerDeadline).getTime(),
    );
  });

  // ── Dry-run ───────────────────────────────────────────────────────────────────

  it("dry-run returns preview candidates without writing to the DB", async () => {
    const inviteId = crypto.randomUUID();
    await insertAttendeeInvite(inviteId, eventId, "dryrun@example.test");

    const initialHash = (
      await queryAll<{ link_secret: string }>(db, "SELECT link_secret FROM invites WHERE id = ?", inviteId)
    )[0].link_secret;

    const result = await runReminderCycle(db, { ...BASE_PAYLOAD, dryRun: true });

    expect(result.inviteRemindersQueued).toBe(1);
    expect(result.preview.attendeeInvites).toHaveLength(1);

    // No DB writes: token unchanged, count unchanged, no outbox rows
    const invite = (
      await queryAll<{ link_secret: string; reminder_count: number }>(
        db,
        "SELECT link_secret, reminder_count FROM invites WHERE id = ?",
        inviteId,
      )
    )[0];
    expect(invite.link_secret).toBe(initialHash);
    expect(invite.reminder_count).toBe(0);

    const outbox = await queryAll(db, "SELECT id FROM email_outbox");
    expect(outbox).toHaveLength(0);
  });

  // ── Limit ─────────────────────────────────────────────────────────────────────

  it("respects the limit — stops queueing once the budget is exhausted", async () => {
    // Add 5 attendee invites
    for (let i = 0; i < 5; i++) {
      await insertAttendeeInvite(crypto.randomUUID(), eventId, `limited${i}@example.test`);
    }

    const result = await runReminderCycle(db, { ...BASE_PAYLOAD, limit: 3 });

    expect(result.inviteRemindersQueued).toBe(3);
    const outbox = await queryAll(db, "SELECT id FROM email_outbox");
    expect(outbox).toHaveLength(3);
  });

  // ── Multiple sections in one cycle ───────────────────────────────────────────

  it("processes all four reminder types in a single cycle", async () => {
    await db
      .prepare("UPDATE events SET settings_json = ? WHERE id = ?")
      .bind(JSON.stringify({ badgeTemplate: { background: "x".repeat(350_000) } }), eventId)
      .run();
    // Attendee invite
    await insertAttendeeInvite(crypto.randomUUID(), eventId, "att@example.test");

    // Co-speaker invite
    const coproposerId = crypto.randomUUID();
    const coUserId = crypto.randomUUID();
    const coProposalId = crypto.randomUUID();
    await insertUser(coproposerId, "coproposer@example.test", "CP", "Proposer");
    await insertUser(coUserId, "cospeaker2@example.test", "CS", "Speaker");
    await insertProposalAndSpeaker({
      proposalId: coProposalId,
      speakerId: crypto.randomUUID(),
      userId: coUserId,
      eventId,
      proposalStatus: "submitted",
      speakerStatus: "invited",
    });
    await db
      .prepare("UPDATE session_proposals SET proposer_user_id = ? WHERE id = ?")
      .bind(coproposerId, coProposalId)
      .run();

    // Presentation reminder
    const presUserId = crypto.randomUUID();
    const presProposalId = crypto.randomUUID();
    await insertUser(presUserId, "pres@example.test", "Pres", "Speaker");
    await insertProposalAndSpeaker({
      proposalId: presProposalId,
      speakerId: crypto.randomUUID(),
      userId: presUserId,
      eventId,
      proposalStatus: "accepted",
      speakerStatus: "confirmed",
      presentationDeadline: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    });

    // Registration confirmation
    const confUserId = crypto.randomUUID();
    const confRegId = crypto.randomUUID();
    await insertUser(confUserId, "conf2@example.test", "Conf", "User");
    await insertPendingRegistration({
      regId: confRegId,
      eventId,
      userId: confUserId,
    });

    const profile = profileD1Flow(db, { measurePayloadBytes: true });
    const result = await runReminderCycle(profile.db, BASE_PAYLOAD);
    for (const query of profile.summary().queries) {
      expect(query.requestBytes).toBeLessThan(100_000);
      expect(query.resultBytes).toBeLessThan(100_000);
    }

    expect(result.inviteRemindersQueued).toBe(1);
    expect(result.speakerInviteRemindersQueued).toBe(1);
    expect(result.presentationRemindersQueued).toBe(1);
    expect(result.confirmationRemindersQueued).toBe(1);
    expect(result.processed).toBe(4);

    const outbox = await queryAll(db, "SELECT template_key FROM email_outbox");
    expect(outbox).toHaveLength(4);
    const keys = outbox.map((r) => (r as { template_key: string }).template_key).sort();
    expect(keys).toEqual(
      [
        "attendee_invite",
        "co_speaker_invite",
        "presentation_upload_request",
        "registration_confirmation_reminder",
      ].sort(),
    );
  });
});
