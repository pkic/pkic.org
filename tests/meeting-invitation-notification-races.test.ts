import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelGroupEventSeries,
  createSeriesOccurrence,
  getGroupEventSeries,
  getSeriesOccurrence,
  updateSeriesOccurrence,
} from "../functions/_lib/services/event-series";
import { sendSelectedMeetingInvitations } from "../functions/_lib/services/event-series/selected-invitations";
import { validateEmailDeliveryGuard } from "../functions/_lib/email/delivery-guard";
import { gateMatchingBatch } from "./helpers/d1-batch-gate";
import { ensureGroupMembershipCapacity } from "./helpers/group-leadership";
import { createMeetingInvitationFixture } from "./helpers/meeting-invitations";
import { insertUser } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";

const GROUP_ID = "20000000-0000-4000-8000-000000000003";
const OPTIONS = { appBaseUrl: "https://app.test", signingSecret: "meeting-notification-race-secret" };

describe("meeting invitation and schedule notification races", () => {
  beforeEach(resetDb);
  afterEach(() => vi.useRealTimers());

  it.each(["edit", "series cancellation"] as const)(
    "refuses a stale %s notification snapshot after a new date invitation and includes the invitee on retry",
    async (operation) => {
      const { admin, seriesId, occurrenceId } = await createMeetingInvitationFixture();
      const person = await insertUser(env.DB, "new-date-invitee@example.test");
      await ensureGroupMembershipCapacity(env.DB, GROUP_ID, person);
      const gate = gateMatchingBatch(
        env.DB,
        operation === "edit"
          ? "UPDATE event_occurrences SET recurrence_id"
          : "SET status = 'cancelled', calendar_sequence",
      );
      const change = async (db: typeof gate.db) => {
        if (operation === "edit") {
          const { occurrence } = await getSeriesOccurrence(db, GROUP_ID, seriesId, occurrenceId);
          return updateSeriesOccurrence(
            db,
            admin,
            GROUP_ID,
            seriesId,
            occurrenceId,
            { expectedUpdatedAt: occurrence.updatedAt, locationOverride: "Updated meeting room" },
            "meeting-notification-race-encryption-secret",
            OPTIONS,
          );
        }
        const series = await getGroupEventSeries(db, GROUP_ID, seriesId);
        return cancelGroupEventSeries(db, admin, GROUP_ID, seriesId, series.updatedAt, OPTIONS);
      };
      const pending = change(gate.db);
      const settled = pending.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await gate.reached;
      await sendSelectedMeetingInvitations(
        env.DB,
        admin,
        GROUP_ID,
        seriesId,
        occurrenceId,
        OPTIONS.appBaseUrl,
        { userIds: [person], seriesWide: false },
        OPTIONS,
      );
      gate.release();
      await expect(settled).resolves.toMatchObject({
        error: { code: operation === "edit" ? "EVENT_OCCURRENCE_CHANGED" : "EVENT_SERIES_CHANGED" },
      });
      const unchanged = await getSeriesOccurrence(env.DB, GROUP_ID, seriesId, occurrenceId);
      expect(unchanged.occurrence.status).toBe("scheduled");
      expect(unchanged.occurrence.locationOverride).toBeNull();
      expect(unchanged.occurrence.invitationsRound).toBe(1);
      const invitation = await env.DB.prepare(
        "SELECT payload_json FROM email_outbox WHERE recipient_user_id=? AND template_key='meeting-participant-invitation'",
      )
        .bind(person)
        .first<{ payload_json: string }>();
      await expect(
        validateEmailDeliveryGuard(env.DB, JSON.parse(invitation!.payload_json), {
          INTERNAL_SIGNING_SECRET: OPTIONS.signingSecret,
        }),
      ).resolves.toBeUndefined();
      await change(env.DB);
      const notification = await env.DB.prepare(
        "SELECT payload_json FROM email_outbox WHERE recipient_user_id=? AND template_key=?",
      )
        .bind(person, operation === "edit" ? "meeting-occurrence-updated" : "meeting-occurrence-cancelled")
        .first<{ payload_json: string }>();
      expect(notification).not.toBeNull();
      await expect(
        validateEmailDeliveryGuard(env.DB, JSON.parse(notification!.payload_json), {
          INTERNAL_SIGNING_SECRET: OPTIONS.signingSecret,
        }),
      ).resolves.toBeUndefined();
    },
  );
  it.each(["replacement", "date edit"] as const)(
    "refuses cancellation after a concurrent %s at the same timestamp and round total",
    async (operation) => {
      const { admin, seriesId, occurrenceId } = await createMeetingInvitationFixture();
      const oldPerson = await insertUser(env.DB, "old-date-holder@example.test");
      const replacementPerson = await insertUser(env.DB, "replacement-date-holder@example.test");
      for (const person of [oldPerson, replacementPerson])
        await ensureGroupMembershipCapacity(env.DB, GROUP_ID, person);
      await sendSelectedMeetingInvitations(
        env.DB,
        admin,
        GROUP_ID,
        seriesId,
        occurrenceId,
        OPTIONS.appBaseUrl,
        { userIds: [oldPerson], seriesWide: false },
        OPTIONS,
      );
      const series = await getGroupEventSeries(env.DB, GROUP_ID, seriesId);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(series.updatedAt));
      const gate = gateMatchingBatch(env.DB, "SET status = 'cancelled', calendar_sequence");
      const pending = cancelGroupEventSeries(gate.db, admin, GROUP_ID, seriesId, series.updatedAt, OPTIONS).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await gate.reached;
      const { occurrence } = await getSeriesOccurrence(env.DB, GROUP_ID, seriesId, occurrenceId);
      if (operation === "replacement") {
        await updateSeriesOccurrence(
          env.DB,
          admin,
          GROUP_ID,
          seriesId,
          occurrenceId,
          { expectedUpdatedAt: occurrence.updatedAt, status: "cancelled" },
          "",
          OPTIONS,
        );
        const replacementStart = new Date(Date.parse(occurrence.startsAt) + 172_800_000).toISOString();
        const replacement = await createSeriesOccurrence(
          env.DB,
          admin,
          GROUP_ID,
          seriesId,
          {
            startsAt: replacementStart,
            endsAt: new Date(Date.parse(replacementStart) + 3_600_000).toISOString(),
            providerJoinUrl: "https://meet.example.test/replacement",
          },
          "replacement-meeting-encryption-secret",
        );
        await sendSelectedMeetingInvitations(
          env.DB,
          admin,
          GROUP_ID,
          seriesId,
          replacement.id,
          OPTIONS.appBaseUrl,
          { userIds: [replacementPerson], seriesWide: false },
          OPTIONS,
        );
      } else {
        await updateSeriesOccurrence(
          env.DB,
          admin,
          GROUP_ID,
          seriesId,
          occurrenceId,
          { expectedUpdatedAt: occurrence.updatedAt, locationOverride: "Changed concurrently" },
          "",
          OPTIONS,
        );
      }
      expect((await getGroupEventSeries(env.DB, GROUP_ID, seriesId)).updatedAt).toBe(series.updatedAt);
      gate.release();
      await expect(pending).resolves.toMatchObject({ error: { code: "EVENT_SERIES_CHANGED" } });
      await cancelGroupEventSeries(env.DB, admin, GROUP_ID, seriesId, series.updatedAt, OPTIONS);
      const notice = await env.DB.prepare(
        "SELECT payload_json FROM email_outbox WHERE recipient_user_id=? AND template_key='meeting-occurrence-cancelled'",
      )
        .bind(operation === "replacement" ? replacementPerson : oldPerson)
        .first<{ payload_json: string }>();
      expect(notice).not.toBeNull();
      await expect(
        validateEmailDeliveryGuard(env.DB, JSON.parse(notice!.payload_json), {
          INTERNAL_SIGNING_SECRET: OPTIONS.signingSecret,
        }),
      ).resolves.toBeUndefined();
    },
  );
  it("delivers a date cancellation after the meeting ends but refuses it after restoration", async () => {
    const { admin, seriesId, occurrenceId } = await createMeetingInvitationFixture();
    const person = await insertUser(env.DB, "late-cancellation@example.test");
    await ensureGroupMembershipCapacity(env.DB, GROUP_ID, person);
    await sendSelectedMeetingInvitations(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      OPTIONS.appBaseUrl,
      { userIds: [person], seriesWide: false },
      OPTIONS,
    );
    const invitation = await env.DB.prepare(
      "SELECT payload_json FROM email_outbox WHERE recipient_user_id=? AND template_key='meeting-participant-invitation'",
    )
      .bind(person)
      .first<{ payload_json: string }>();
    const { occurrence } = await getSeriesOccurrence(env.DB, GROUP_ID, seriesId, occurrenceId);
    await updateSeriesOccurrence(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      { expectedUpdatedAt: occurrence.updatedAt, status: "cancelled" },
      "",
      OPTIONS,
    );
    const cancellation = await env.DB.prepare(
      "SELECT payload_json FROM email_outbox WHERE recipient_user_id=? AND template_key='meeting-occurrence-cancelled'",
    )
      .bind(person)
      .first<{ payload_json: string }>();
    // SQLite uses its own clock; move the canceled record into history through the canonical edit.
    const historical = await getSeriesOccurrence(env.DB, GROUP_ID, seriesId, occurrenceId);
    await updateSeriesOccurrence(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      {
        expectedUpdatedAt: historical.occurrence.updatedAt,
        startsAt: new Date(Date.now() - 3_601_000).toISOString(),
        endsAt: new Date(Date.now() - 1_000).toISOString(),
      },
      "",
      OPTIONS,
    );
    const deliveryEnv = { INTERNAL_SIGNING_SECRET: OPTIONS.signingSecret };
    await expect(
      validateEmailDeliveryGuard(env.DB, JSON.parse(cancellation!.payload_json), deliveryEnv),
    ).resolves.toBeUndefined();
    await expect(
      validateEmailDeliveryGuard(env.DB, JSON.parse(invitation!.payload_json), deliveryEnv),
    ).rejects.toMatchObject({ code: "CAPABILITY_RESOURCE_STALE" });
    const canceled = await getSeriesOccurrence(env.DB, GROUP_ID, seriesId, occurrenceId);
    await updateSeriesOccurrence(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      { expectedUpdatedAt: canceled.occurrence.updatedAt, status: "scheduled" },
      "",
      OPTIONS,
    );
    await expect(
      validateEmailDeliveryGuard(env.DB, JSON.parse(cancellation!.payload_json), deliveryEnv),
    ).rejects.toMatchObject({ code: "CAPABILITY_RESOURCE_STALE" });
  });
});
