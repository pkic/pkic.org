import ICAL from "ical.js";
import { makeOwnEmailAddressPrimary } from "../functions/_lib/services/own-email-addresses";
import { listUpcomingMeetingSeriesForMember } from "../functions/_lib/services/event-series/member-read-model";
import {
  getSeriesOccurrence,
  getGroupEventSeries,
  updateGroupEventSeries,
  updateSeriesOccurrence,
  generateGroupSeriesIcs,
} from "../functions/_lib/services/event-series";
import {
  sendSelectedMeetingInvitations,
  withdrawMeetingInvitation,
} from "../functions/_lib/services/event-series/selected-invitations";
import { validateEmailDeliveryGuard } from "../functions/_lib/email/delivery-guard";
import { getMeetingJoinLanding } from "../functions/_lib/services/event-series/meeting-entry";
import { createAdminSession, createMemberSession } from "./helpers/auth";
import { callApi } from "./helpers/app";
import { meetingInvitationsRequestSchema } from "../assets/shared/schemas/meeting-invitations";
import { env } from "cloudflare:workers";
import { beforeEach, describe, it, expect } from "vitest";
import type { AuthAdmin } from "../functions/_lib/types";
import { sendMeetingParticipantInvitations, listOccurrenceInvitations } from "../functions/_lib/services/event-series";
import { runAutomaticMeetingInvitations } from "../functions/_lib/services/event-series/automatic-invitations";
import { recordCalendarRsvpEvent } from "../functions/_lib/services/calendar-rsvp";
import { createMeetingInvitationFixture } from "./helpers/meeting-invitations";
import { insertUser } from "./helpers/membership";
import { ensureGroupMembershipCapacity } from "./helpers/group-leadership";
import { queryAll } from "./helpers/context";
import { resetDb } from "./helpers/reset-db";
import { gateNextBatch, gateMatchingBatch } from "./helpers/d1-batch-gate";
const GROUP_ID = "20000000-0000-4000-8000-000000000003";
const APP_BASE_URL = "https://app.test";
const TEST_SIGNING_SECRET = "meeting-participant-links-test-secret";
describe("selected meeting invitations", () => {
  let admin: AuthAdmin, seriesId: string, occurrenceId: string;
  beforeEach(async () => {
    await resetDb();
    ({ admin, seriesId, occurrenceId } = await createMeetingInvitationFixture());
  });
  async function seatParticipant(email: string) {
    const userId = await insertUser(env.DB, email);
    await ensureGroupMembershipCapacity(env.DB, GROUP_ID, userId);
    return userId;
  }
  async function outboxRows() {
    return queryAll<{ recipient_email: string }>(
      env.DB,
      "SELECT recipient_email FROM email_outbox WHERE template_key='meeting-participant-invitation' ORDER BY recipient_email",
    );
  }
  async function invitationOnly() {
    await env.DB.prepare(
      "UPDATE events SET registration_mode='invitation_only' WHERE id=(SELECT event_id FROM event_series WHERE id=?)",
    )
      .bind(seriesId)
      .run();
  }
  const selectedOptions = { signingSecret: TEST_SIGNING_SECRET };
  const deliveryEnv = { INTERNAL_SIGNING_SECRET: TEST_SIGNING_SECRET };
  async function sendSelected(userIds: string[], seriesWide = false, expectedVersions?: Record<string, number>) {
    return sendSelectedMeetingInvitations(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      APP_BASE_URL,
      { userIds, seriesWide, expectedVersions },
      selectedOptions,
    );
  }
  async function grants() {
    return queryAll<{
      id: string;
      user_id: string;
      occurrence_id: string | null;
      version: number;
      revoked_at: string | null;
    }>(env.DB, "SELECT id,user_id,occurrence_id,version,revoked_at FROM meeting_invitations ORDER BY sent_at,id");
  }
  async function latestPayload() {
    return JSON.parse(
      (
        await queryAll<{ payload_json: string }>(
          env.DB,
          "SELECT payload_json FROM email_outbox ORDER BY rowid DESC LIMIT 1",
        )
      )[0].payload_json,
    ) as Record<string, unknown>;
  }
  async function landing(userId: string, dateId = occurrenceId) {
    return getMeetingJoinLanding(
      env.DB,
      dateId,
      { kind: "member", userId, sessionId: "synthetic-landing" },
      TEST_SIGNING_SECRET,
    );
  }

  async function moveDate() {
    const { occurrence } = await getSeriesOccurrence(env.DB, GROUP_ID, seriesId, occurrenceId);
    return updateSeriesOccurrence(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      { expectedUpdatedAt: occurrence.updatedAt, locationOverride: "A new room" },
      "meeting-participant-invitation-encryption-secret-0",
      { appBaseUrl: APP_BASE_URL, ...selectedOptions },
    );
  }
  it("refuses a bulk send whose date moved before commit", async () => {
    const person = await seatParticipant("bulk-moving@example.test");
    await env.DB.prepare("UPDATE users SET link_secret='ready' WHERE id=?").bind(person).run();
    const gate = gateNextBatch(env.DB);
    const pending = sendMeetingParticipantInvitations(
      gate.db,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      APP_BASE_URL,
      selectedOptions,
    );
    await gate.reached;
    await moveDate();
    gate.release();
    await expect(pending).rejects.toBeDefined();
    expect(await outboxRows()).toEqual([]);
  });
  it("refuses a queued date update after the recipient's link secret rotates", async () => {
    const person = await seatParticipant("moving-secret@example.test");
    await sendSelected([person]);
    await moveDate();
    const payload = await latestPayload();
    await env.DB.prepare("UPDATE users SET link_secret='rotated-after-update' WHERE id=?").bind(person).run();
    await expect(validateEmailDeliveryGuard(env.DB, payload, deliveryEnv)).rejects.toMatchObject({
      code: "CAPABILITY_RESOURCE_STALE",
    });
  });
  it("cancels the old calendar address when a still-eligible invitee changes addresses", async () => {
    const person = await seatParticipant("aaa-old-calendar@example.test");
    await sendSelected([person], true);
    const now = new Date().toISOString();
    await env.DB.prepare(
      "UPDATE users SET email='zzz-new-calendar@example.test',normalized_email='zzz-new-calendar@example.test',email_verified_at=? WHERE id=?",
    )
      .bind(now, person)
      .run();
    await env.DB.prepare(
      "INSERT INTO user_emails(id,user_id,email,normalized_email,verified_at,created_at) VALUES(?,?,'aaa-old-calendar@example.test','aaa-old-calendar@example.test',?,?)",
    )
      .bind(crypto.randomUUID(), person, now, now)
      .run();
    await runAutomaticMeetingInvitations(env.DB, APP_BASE_URL, 100, undefined, { ...selectedOptions, seriesId });
    const mail = await env.DB.prepare(
      "SELECT payload_json FROM email_outbox WHERE recipient_email='aaa-old-calendar@example.test' AND json_extract(payload_json,'$.__calendarInvite.method')='CANCEL' ORDER BY rowid DESC LIMIT 1",
    ).first<{ payload_json: string }>();
    expect(mail).not.toBeNull();
    await expect(
      validateEmailDeliveryGuard(env.DB, JSON.parse(mail!.payload_json), deliveryEnv),
    ).resolves.toBeUndefined();
  });
  it("exports the same personal date sequence that the recipient was sent", async () => {
    const person = await seatParticipant("personal-export@example.test");
    await sendSelected([person]);
    await sendSelected([person], false, { [person]: 1 });
    await moveDate();
    const mail = await latestPayload();
    const calendar = await generateGroupSeriesIcs(
      env.DB,
      { userId: admin.id, admin },
      { id: GROUP_ID, slug: "working-group" },
      seriesId,
      APP_BASE_URL,
      occurrenceId,
      {
        userId: person,
        attendeeEmail: "personal-export@example.test",
        organizerEmail: "rsvp@example.test",
        signingSecret: TEST_SIGNING_SECRET,
      },
    );
    const sent = (mail.__calendarInvite as { inlineContent: string }).inlineContent.match(/SEQUENCE:(\d+)/)![1];
    expect(calendar.content).toContain(`SEQUENCE:${sent}`);
  });
  it("refuses a secret rotated after signing without queueing stale work", async () => {
    const person = await seatParticipant("rotating-during-signing@example.test");
    await env.DB.prepare("UPDATE users SET link_secret='before-rotation' WHERE id=?").bind(person).run();
    const gate = gateMatchingBatch(env.DB, "INSERT INTO event_resource_management_guards");
    const pending = sendSelectedMeetingInvitations(
      gate.db,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      APP_BASE_URL,
      { userIds: [person], seriesWide: false },
      selectedOptions,
    );
    await gate.reached;
    await env.DB.prepare("UPDATE users SET link_secret='after-rotation' WHERE id=?").bind(person).run();
    gate.release();
    await expect(pending).rejects.toMatchObject({ code: "MEETING_INVITATION_CHANGED" });
    expect(await outboxRows()).toEqual([]);
    expect(await grants()).toEqual([]);
  });

  it.each(["secret", "signing"] as const)(
    "revalidates migrated personal locators after %s rotation",
    async (change) => {
      const person = await seatParticipant("legacy-link@example.test");
      await sendSelected([person]);
      const payload = await latestPayload();
      delete payload.__meetingLinkFingerprint;
      payload.__meetingLocator = { userId: person, token: String(payload.joinUrl).split("#token=")[1] };
      await expect(validateEmailDeliveryGuard(env.DB, payload, deliveryEnv)).resolves.toBeUndefined();
      if (change === "secret")
        await env.DB.prepare("UPDATE users SET link_secret='legacy-link-rotated' WHERE id=?").bind(person).run();
      await expect(
        validateEmailDeliveryGuard(
          env.DB,
          payload,
          change === "signing" ? { INTERNAL_SIGNING_SECRET: "rotated-key" } : deliveryEnv,
        ),
      ).rejects.toMatchObject({ code: "CAPABILITY_RESOURCE_STALE" });
    },
  );
  it("records calendar replies at the verified address used by the group seat", async () => {
    const person = await seatParticipant("primary-seat@example.test");
    const emailId = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO user_emails(id,user_id,email,normalized_email,verified_at,created_at) VALUES(?,?,'secondary-seat@example.test','secondary-seat@example.test',?,?)",
    )
      .bind(emailId, person, now, now)
      .run();
    await env.DB.prepare(
      "UPDATE identities SET email_id=? WHERE id IN (SELECT identity_id FROM group_memberships WHERE group_id=? AND user_id=?)",
    )
      .bind(emailId, GROUP_ID, person)
      .run();
    await sendMeetingParticipantInvitations(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      APP_BASE_URL,
      selectedOptions,
    );
    expect((await outboxRows())[0].recipient_email).toBe("secondary-seat@example.test");
    await recordCalendarRsvpEvent(env.DB, {
      registrationId: occurrenceId,
      icsUid: `${occurrenceId}@pkic.org`,
      attendeeEmail: "secondary-seat@example.test",
      responseStatus: "accepted",
      provider: "test",
      sourceMessageId: crypto.randomUUID(),
    });
    const list = await listOccurrenceInvitations(env.DB, admin, GROUP_ID, seriesId, occurrenceId, {
      limit: 20,
      offset: 0,
    });
    expect(list.invitations).toEqual([
      expect.objectContaining({ email: "secondary-seat@example.test", response: "accepted" }),
    ]);
  });
  it("does not let a stale bulk send overwrite a selected withdrawal", async () => {
    const person = await seatParticipant("bulk-race@example.test");
    await sendSelected([person]);
    const invitation = (await grants())[0];
    const gate = gateNextBatch(env.DB);
    const pending = sendMeetingParticipantInvitations(
      gate.db,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      APP_BASE_URL,
      selectedOptions,
    );
    await gate.reached;
    await withdrawMeetingInvitation(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      invitation.id,
      invitation.version,
      APP_BASE_URL,
      selectedOptions,
    );
    gate.release();
    await expect(pending).rejects.toBeDefined();
    expect((await grants())[0].revoked_at).not.toBeNull();
  });
  it("keeps Alice's queued date invitation deliverable when Bob is invited afterward", async () => {
    const alice = await seatParticipant("alice-sequence@example.test");
    const bob = await seatParticipant("bob-sequence@example.test");
    await sendSelected([alice]);
    const aliceMail = await latestPayload();
    await sendSelected([bob]);
    await expect(validateEmailDeliveryGuard(env.DB, aliceMail, deliveryEnv)).resolves.toBeUndefined();
  });
  it("delivers the recurring cancellation after the series is deactivated", async () => {
    const person = await seatParticipant("series-cancel@example.test");
    await sendSelected([person], true);
    await env.DB.prepare("UPDATE event_series SET active=0,calendar_revision=calendar_revision+1 WHERE id=?")
      .bind(seriesId)
      .run();
    await runAutomaticMeetingInvitations(env.DB, APP_BASE_URL, 100, undefined, { ...selectedOptions, seriesId });
    const cancellation = await latestPayload();
    expect((cancellation.__calendarInvite as { method: string }).method).toBe("CANCEL");
    await expect(validateEmailDeliveryGuard(env.DB, cancellation, deliveryEnv)).resolves.toBeUndefined();
  });
  it("invites only chosen people and enforces date scope through the join workflow", async () => {
    await invitationOnly();
    const first = await seatParticipant("chosen@example.test");
    const other = await seatParticipant("unchosen@example.test");
    await expect(landing(first)).rejects.toMatchObject({ code: "MEETING_ACCESS_REVOKED" });
    await sendSelected([first]);
    expect((await outboxRows()).map((row) => row.recipient_email)).toEqual(["chosen@example.test"]);
    await expect(landing(first)).resolves.toBeDefined();
    await expect(landing(other)).rejects.toMatchObject({ code: "MEETING_ACCESS_REVOKED" });
    const next = await env.DB.prepare("SELECT id FROM event_occurrences WHERE series_id=? AND id!=? LIMIT 1")
      .bind(seriesId, occurrenceId)
      .first<{ id: string }>();
    await expect(landing(first, next!.id)).rejects.toMatchObject({ code: "MEETING_ACCESS_REVOKED" });
    await expect(validateEmailDeliveryGuard(env.DB, await latestPayload(), deliveryEnv)).resolves.toBeUndefined();
    await expect(
      sendMeetingParticipantInvitations(env.DB, admin, GROUP_ID, seriesId, occurrenceId, APP_BASE_URL, selectedOptions),
    ).rejects.toMatchObject({ code: "MEETING_RECIPIENTS_REQUIRED" });
  });

  it("keeps overlapping scopes independent and invalidates replaced or withdrawn queued work", async () => {
    await invitationOnly();
    const person = await seatParticipant("scopes@example.test");
    await sendSelected([person]);
    const original = await latestPayload();
    const date = (await grants())[0];
    await sendSelected([person], true);
    const recurring = await latestPayload();
    const series = (await grants()).find((row) => row.occurrence_id === null)!;
    await withdrawMeetingInvitation(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      date.id,
      date.version,
      APP_BASE_URL,
      selectedOptions,
    );
    await expect(validateEmailDeliveryGuard(env.DB, original, deliveryEnv)).rejects.toMatchObject({
      code: "CAPABILITY_RESOURCE_STALE",
    });
    await expect(landing(person)).resolves.toBeDefined();
    await withdrawMeetingInvitation(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      series.id,
      series.version,
      APP_BASE_URL,
      selectedOptions,
    );
    const cancellation = await latestPayload();
    expect((cancellation.__calendarInvite as { method: string }).method).toBe("CANCEL");
    await expect(validateEmailDeliveryGuard(env.DB, cancellation, deliveryEnv)).resolves.toBeUndefined();
    await expect(validateEmailDeliveryGuard(env.DB, recurring, deliveryEnv)).rejects.toMatchObject({
      code: "CAPABILITY_RESOURCE_STALE",
    });
    await expect(landing(person)).rejects.toMatchObject({ code: "MEETING_ACCESS_REVOKED" });
    expect(
      await runAutomaticMeetingInvitations(env.DB, APP_BASE_URL, 100, undefined, { ...selectedOptions, seriesId }),
    ).toEqual({ queued: 0 });
    const newer = (await grants()).find((row) => row.id === series.id)!;
    await sendSelected([person], true, { [person]: newer.version });
    await expect(validateEmailDeliveryGuard(env.DB, cancellation, deliveryEnv)).rejects.toMatchObject({
      code: "CAPABILITY_RESOURCE_STALE",
    });
    await expect(landing(person)).resolves.toBeDefined();
  });

  it.each([false, true])(
    "delivers a withdrawn calendar after later edits (seriesWide=%s), but rejects it after reinvitation",
    async (seriesWide) => {
      const person = await seatParticipant("withdraw-then-edit@example.test");
      await sendSelected([person], seriesWide);
      const invitation = (await grants())[0];
      await withdrawMeetingInvitation(
        env.DB,
        admin,
        GROUP_ID,
        seriesId,
        occurrenceId,
        invitation.id,
        invitation.version,
        APP_BASE_URL,
        selectedOptions,
      );
      const cancellation = await latestPayload();
      const series = await getGroupEventSeries(env.DB, GROUP_ID, seriesId);
      await updateGroupEventSeries(env.DB, admin, GROUP_ID, seriesId, {
        expectedUpdatedAt: series.updatedAt,
        location: "Room changed after withdrawal",
        eventName: "Renamed after withdrawal",
      });
      await moveDate();
      expect((cancellation.__calendarInvite as { method: string }).method).toBe("CANCEL");
      await expect(validateEmailDeliveryGuard(env.DB, cancellation, deliveryEnv)).resolves.toBeUndefined();
      await sendSelected([person], seriesWide, { [person]: invitation.version + 1 });
      await expect(validateEmailDeliveryGuard(env.DB, cancellation, deliveryEnv)).rejects.toMatchObject({
        code: "CAPABILITY_RESOURCE_STALE",
      });
    },
  );

  it("refuses stale retries rather than reactivating a withdrawn invitation", async () => {
    const person = await seatParticipant("retries@example.test");
    await sendSelected([person]);
    const invitation = (await grants())[0];
    await withdrawMeetingInvitation(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      invitation.id,
      invitation.version,
      APP_BASE_URL,
      selectedOptions,
    );
    await expect(sendSelected([person])).rejects.toMatchObject({ code: "MEETING_INVITATION_CHANGED" });
    await expect(sendSelected([person], false, { [person]: invitation.version })).rejects.toMatchObject({
      code: "MEETING_INVITATION_CHANGED",
    });
  });

  it.each(["address", "secret", "signing", "erasure"] as const)(
    "refuses queued personal links after %s changes",
    async (change) => {
      const person = await seatParticipant("rotation@example.test");
      await sendSelected([person]);
      const payload = await latestPayload();
      let configured = deliveryEnv;
      if (change === "address")
        await env.DB.prepare(
          "UPDATE users SET email='replaced@example.test',normalized_email='replaced@example.test' WHERE id=?",
        )
          .bind(person)
          .run();
      if (change === "secret")
        await env.DB.prepare("UPDATE users SET link_secret=? WHERE id=?").bind(crypto.randomUUID(), person).run();
      if (change === "signing") configured = { INTERNAL_SIGNING_SECRET: "rotated-signing-secret" };
      if (change === "erasure")
        await env.DB.prepare("UPDATE users SET pii_redacted_at=?,active=0 WHERE id=?")
          .bind(new Date().toISOString(), person)
          .run();
      await expect(validateEmailDeliveryGuard(env.DB, payload, configured)).rejects.toMatchObject({
        code: "CAPABILITY_RESOURCE_STALE",
      });
    },
  );

  it.each(["fingerprint", "locator"])("retries missing signing configuration for %s mail", async (kind) => {
    const person = await seatParticipant("temporary-config@example.test");
    await sendSelected([person]);
    const payload = await latestPayload();
    const guard =
      kind === "fingerprint"
        ? payload
        : {
            __meetingLocator: { userId: person, token: new URL(payload.joinUrl as string).hash.slice(7) },
          };
    await expect(validateEmailDeliveryGuard(env.DB, guard, {})).rejects.toMatchObject({
      status: 503,
      code: "MEETING_SECURITY_CONFIG_UNAVAILABLE",
    });
    await expect(validateEmailDeliveryGuard(env.DB, guard, deliveryEnv)).resolves.toBeUndefined();
  });

  it("selects the next eligible date for Home's personal calendar", async () => {
    const person = await seatParticipant("later-date@example.test");
    await invitationOnly();
    const original = occurrenceId;
    const laterId = (
      await queryAll<{ id: string }>(
        env.DB,
        "SELECT id FROM event_occurrences WHERE series_id=? AND id!=? ORDER BY starts_at LIMIT 1",
        [seriesId, original],
      )
    )[0].id;
    occurrenceId = laterId;
    await sendSelected([person]);
    const page = await listUpcomingMeetingSeriesForMember(env.DB, person, {
      from: new Date().toISOString(),
      limit: 20,
      offset: 0,
    });
    expect(page.series.find((row) => row.seriesId === seriesId)).toMatchObject({
      nextOccurrenceId: laterId,
      canDownloadSeriesCalendar: false,
    });
  });

  it("keeps a queued date invitation deliverable when a different date changes", async () => {
    const person = await seatParticipant("other-date@example.test");
    await sendSelected([person]);
    const payload = await latestPayload();
    const otherId = (
      await queryAll<{ id: string }>(
        env.DB,
        "SELECT id FROM event_occurrences WHERE series_id=? AND id!=? ORDER BY starts_at LIMIT 1",
        [seriesId, occurrenceId],
      )
    )[0].id;
    const { occurrence } = await getSeriesOccurrence(env.DB, GROUP_ID, seriesId, otherId);
    await updateSeriesOccurrence(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      otherId,
      { expectedUpdatedAt: occurrence.updatedAt, locationOverride: "Only another date changed" },
      "other-date-encryption-secret",
      { appBaseUrl: APP_BASE_URL, ...selectedOptions },
    );
    await expect(validateEmailDeliveryGuard(env.DB, payload, deliveryEnv)).resolves.toBeUndefined();
  });

  it.each(["before commit", "after queue"])("refuses stale inherited series location %s", async (timing) => {
    const person = await seatParticipant("series-location@example.test");
    let payload: Record<string, unknown> | undefined;
    const gate = gateMatchingBatch(env.DB, "INSERT INTO authorization_guards");
    const pending =
      timing === "before commit"
        ? sendSelectedMeetingInvitations(
            gate.db,
            admin,
            GROUP_ID,
            seriesId,
            occurrenceId,
            APP_BASE_URL,
            { userIds: [person], seriesWide: false },
            selectedOptions,
          ).then(
            (value) => ({ value }),
            (error) => ({ error }),
          )
        : undefined;
    if (pending) await gate.reached;
    else {
      await sendSelected([person]);
      payload = await latestPayload();
    }
    const series = await getGroupEventSeries(env.DB, GROUP_ID, seriesId);
    await updateGroupEventSeries(env.DB, admin, GROUP_ID, seriesId, {
      expectedUpdatedAt: series.updatedAt,
      location: "Changed inherited meeting room",
    });
    if (pending) {
      gate.release();
      await expect(pending).resolves.toMatchObject({ error: { code: "MEETING_INVITATION_CHANGED" } });
      expect(await grants()).toEqual([]);
      expect(await outboxRows()).toEqual([]);
    } else
      await expect(validateEmailDeliveryGuard(env.DB, payload!, deliveryEnv)).rejects.toMatchObject({
        code: "CAPABILITY_RESOURCE_STALE",
      });
  });

  it.each(["secondary seat", "replaced primary", "retired unknown", "retired bounced"])(
    "withdraws date calendars at their delivered %s address",
    async (kind) => {
      const seat = kind !== "replaced primary";
      const originalEmail = seat ? "seat-calendar@example.test" : "original-primary@example.test";
      const person = await seatParticipant(seat ? "current-primary@example.test" : originalEmail);
      const now = new Date().toISOString();
      if (seat) {
        const emailId = crypto.randomUUID();
        await env.DB.prepare(
          "INSERT INTO user_emails(id,user_id,email,normalized_email,verified_at,created_at) VALUES(?,?,?,?,?,?)",
        )
          .bind(emailId, person, originalEmail, originalEmail, now, now)
          .run();
        await env.DB.prepare(
          "UPDATE identities SET email_id=? WHERE id IN (SELECT identity_id FROM group_memberships WHERE group_id=? AND user_id=?)",
        )
          .bind(emailId, GROUP_ID, person)
          .run();
        await sendMeetingParticipantInvitations(
          env.DB,
          admin,
          GROUP_ID,
          seriesId,
          occurrenceId,
          APP_BASE_URL,
          selectedOptions,
        );
        if (kind.startsWith("retired"))
          await env.DB.prepare(
            "UPDATE email_outbox SET status='cancelled',payload_json=json_set(json_remove(payload_json,'$.__meetingLinkFingerprint'),'$.__meetingHistoricalDelivery',json('true')),last_error='Historical meeting delivery requires a fresh invitation' WHERE recipient_user_id=?",
          )
            .bind(person)
            .run();
      } else {
        await env.DB.prepare("UPDATE users SET email_verified_at=? WHERE id=?").bind(now, person).run();
        await sendSelected([person]);
        await env.DB.prepare("UPDATE email_outbox SET status='delivered' WHERE recipient_user_id=?").bind(person).run();
        const replacementId = crypto.randomUUID();
        await env.DB.prepare(
          "INSERT INTO user_emails(id,user_id,email,normalized_email,verified_at,created_at) VALUES(?,?,'replacement-primary@example.test','replacement-primary@example.test',?,?)",
        )
          .bind(replacementId, person, now, now)
          .run();
        await makeOwnEmailAddressPrimary(env.DB, { userId: person, emailId: replacementId });
        await sendSelected([person], false, { [person]: 1 });
      }
      const grant = (await grants())[0];
      await withdrawMeetingInvitation(
        env.DB,
        admin,
        GROUP_ID,
        seriesId,
        occurrenceId,
        grant.id,
        grant.version,
        APP_BASE_URL,
        selectedOptions,
      );
      const cancellations = await queryAll<{ recipient_email: string; payload_json: string }>(
        env.DB,
        "SELECT recipient_email,payload_json FROM email_outbox WHERE template_key='meeting-occurrence-cancelled' ORDER BY recipient_email",
      );
      expect(cancellations.map((row) => row.recipient_email)).toEqual(
        seat ? [originalEmail] : [originalEmail, "replacement-primary@example.test"],
      );
      for (const row of cancellations) {
        const payload = JSON.parse(row.payload_json);
        expect(
          new ICAL.Component(ICAL.parse(payload.__calendarInvite.inlineContent))
            .getFirstSubcomponent("vevent")!
            .getFirstPropertyValue("attendee"),
        ).toBe(`mailto:${row.recipient_email}`);
        await expect(validateEmailDeliveryGuard(env.DB, payload, deliveryEnv)).resolves.toBeUndefined();
      }
    },
  );

  it("refuses an oversized legacy withdrawal without canceling only some addresses", async () => {
    const person = await seatParticipant("too-many-calendars@example.test");
    const now = new Date().toISOString();
    await env.DB.batch(
      Array.from({ length: 51 }, (_, index) =>
        env.DB.prepare(
          "INSERT INTO event_series_calendar_deliveries(series_id,recipient_email,user_id,recipient_name,revision,sequence,cancelled,sent_at) VALUES(?,?,?,'',1,1,0,?)",
        ).bind(seriesId, `legacy-${index}@example.test`, person, now),
      ),
    );
    await expect(
      sendSelectedMeetingInvitations(
        env.DB,
        admin,
        GROUP_ID,
        seriesId,
        occurrenceId,
        APP_BASE_URL,
        { userIds: [person], seriesWide: true, action: "withdraw" },
        selectedOptions,
      ),
    ).rejects.toMatchObject({ status: 422, code: "MEETING_INVITATIONS_TOO_LARGE" });
    expect(await grants()).toEqual([]);
    expect(await queryAll(env.DB, "SELECT id FROM email_outbox")).toEqual([]);
    expect(
      await queryAll(env.DB, "SELECT recipient_email FROM event_series_calendar_deliveries WHERE cancelled=0"),
    ).toHaveLength(51);
  });

  it("withdraws legacy recurring invitations at every delivered address", async () => {
    const person = await seatParticipant("legacy-primary@example.test");
    const now = new Date().toISOString();
    for (const [index, email] of ["legacy-secondary@example.test", "legacy-other@example.test"].entries()) {
      await env.DB.prepare(
        "INSERT INTO user_emails(id,user_id,email,normalized_email,verified_at,created_at) VALUES(?,?,?,?,?,?)",
      )
        .bind(crypto.randomUUID(), person, email, email, now, now)
        .run();
      await env.DB.prepare(
        "INSERT INTO event_series_calendar_deliveries(series_id,recipient_email,user_id,recipient_name,revision,sequence,cancelled,sent_at) VALUES(?,?,?,'',1,?,0,?)",
      )
        .bind(seriesId, email, person, 5 + index, now)
        .run();
    }
    await sendSelectedMeetingInvitations(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      APP_BASE_URL,
      { userIds: [person], seriesWide: true, action: "withdraw" },
      selectedOptions,
    );
    expect(
      await queryAll(
        env.DB,
        "SELECT recipient_email,sequence,cancelled FROM event_series_calendar_deliveries ORDER BY recipient_email",
      ),
    ).toEqual([
      { recipient_email: "legacy-other@example.test", sequence: 7, cancelled: 1 },
      { recipient_email: "legacy-secondary@example.test", sequence: 6, cancelled: 1 },
    ]);
    const cancellations = await queryAll<{ recipient_email: string; payload_json: string }>(
      env.DB,
      "SELECT recipient_email,payload_json FROM email_outbox WHERE template_key='meeting-occurrence-cancelled' ORDER BY recipient_email",
    );
    expect(cancellations.map((row) => row.recipient_email)).toEqual([
      "legacy-other@example.test",
      "legacy-secondary@example.test",
    ]);
    for (const row of cancellations)
      await expect(
        validateEmailDeliveryGuard(env.DB, JSON.parse(row.payload_json), deliveryEnv),
      ).resolves.toBeUndefined();
  });

  it("offers only the invited calendar scope on Home", async () => {
    const person = await seatParticipant("home-date@example.test");
    await invitationOnly();
    await sendSelected([person]);
    const page = await listUpcomingMeetingSeriesForMember(env.DB, person, {
      from: new Date().toISOString(),
      limit: 20,
      offset: 0,
    });
    expect(page.series.find((row) => row.seriesId === seriesId)).toMatchObject({ canDownloadSeriesCalendar: false });
    await sendSelected([person], true);
    const expanded = await listUpcomingMeetingSeriesForMember(env.DB, person, {
      from: new Date().toISOString(),
      limit: 20,
      offset: 0,
    });
    expect(expanded.series.find((row) => row.seriesId === seriesId)).toMatchObject({ canDownloadSeriesCalendar: true });
  });

  it("accepts the shared chosen-recipient HTTP contract and refuses nonmanagers", async () => {
    const person = await seatParticipant("http-chosen@example.test");
    const token = await createAdminSession(env.DB, admin.id, "selected-invites");
    const endpoint = `/api/v1/groups/${GROUP_ID}/meetings/series/${seriesId}/occurrences/${occurrenceId}/invitations`;
    const body = meetingInvitationsRequestSchema.parse({ userIds: [person], seriesWide: false });
    const response = await callApi(
      env,
      endpoint,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      { maxRoundTrips: 2 },
    );
    expect(response.status).toBe(200);
    const denied = await callApi(env, endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(denied.status).toBe(401);
    const memberToken = await createMemberSession(env.DB, person, "selected-nonmanager");
    const headers = { Authorization: `Bearer ${memberToken}`, "content-type": "application/json" };
    for (const [path, method, data] of [
      [endpoint, "POST", body],
      [`${endpoint}/candidates?q=http-chosen`, "GET", undefined],
      [`${endpoint}/${(await grants())[0].id}/withdrawal`, "POST", { expectedVersion: 1 }],
    ] as const) {
      const refused = await callApi(env, path, { method, headers, ...(data ? { body: JSON.stringify(data) } : {}) });
      expect(refused.status, `${method} ${path}: ${await refused.clone().text()}`).toBe(403);
      expect(await refused.text()).not.toContain("http-chosen@example.test");
    }
  });
});
