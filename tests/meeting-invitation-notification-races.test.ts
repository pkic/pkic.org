import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  cancelGroupEventSeries,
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
});
