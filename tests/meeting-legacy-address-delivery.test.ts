import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { requireUserBackedAuthAdmin } from "../functions/_lib/auth/admin-identity";
import { validateEmailDeliveryGuard } from "../functions/_lib/email/delivery-guard";
import { resetFailedOutbox } from "../functions/_lib/email/outbox";
import { recordEmailDeliveryEvents } from "../functions/_lib/services/email-delivery-events";
import { getGroupEventSeries, updateGroupEventSeries } from "../functions/_lib/services/event-series";
import {
  sendSelectedMeetingInvitations,
  withdrawMeetingInvitation,
} from "../functions/_lib/services/event-series/selected-invitations";
import {
  memberMeetingLinkUrl,
  memberMeetingLinkUrls,
} from "../functions/_lib/services/event-series/personal-entry-links";
import { removeUserEmail } from "../functions/_lib/services/user-emails";
import { createMeetingInvitationFixture } from "./helpers/meeting-invitations";
import { insertUser } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";
import { ensureGroupMembershipCapacity } from "./helpers/group-leadership";

describe("legacy meeting recipient address guards", () => {
  beforeEach(resetDb);

  it.each(["REQUEST", "CANCEL"] as const)(
    "keeps migrated series %s freshness with its owning lifecycle",
    async (method) => {
      const { admin, seriesId, occurrenceId } = await createMeetingInvitationFixture();
      const groupId = "20000000-0000-4000-8000-000000000003";
      const email = "legacy-series-revision@example.test";
      const userId = await insertUser(env.DB, email);
      await ensureGroupMembershipCapacity(env.DB, groupId, userId);
      const signingSecret = "legacy-series-revision-signing-secret";
      await sendSelectedMeetingInvitations(
        env.DB,
        admin,
        groupId,
        seriesId,
        occurrenceId,
        "https://app.test",
        { userIds: [userId], seriesWide: true },
        { signingSecret },
      );
      if (method === "CANCEL") {
        const invitation = await env.DB.prepare(
          "SELECT id,version FROM meeting_invitations WHERE series_id=? AND user_id=? AND occurrence_id IS NULL",
        )
          .bind(seriesId, userId)
          .first<{ id: string; version: number }>();
        await withdrawMeetingInvitation(
          env.DB,
          admin,
          groupId,
          seriesId,
          occurrenceId,
          invitation!.id,
          invitation!.version,
          "https://app.test",
          { signingSecret },
        );
      }
      const delivery = await env.DB.prepare(
        "SELECT delivery.revision,delivery.sequence,series.active FROM event_series_calendar_deliveries delivery JOIN event_series series ON series.id=delivery.series_id WHERE delivery.series_id=? AND delivery.user_id=?",
      )
        .bind(seriesId, userId)
        .first<{ revision: number; sequence: number; active: number }>();
      const mail = await env.DB.prepare(
        "SELECT payload_json FROM email_outbox WHERE recipient_user_id=? AND json_extract(payload_json,'$.__calendarInvite.method')=?",
      )
        .bind(userId, method)
        .first<{ payload_json: string }>();
      const payload = JSON.parse(mail!.payload_json);
      // Match the migration: requests carry their captured schedule revision; cancellations
      // retain the address-specific sequence and canceled state instead.
      payload.__deliveryGuards =
        method === "REQUEST"
          ? [{ id: seriesId, version: delivery!.revision * 2 + (delivery!.active === 0 ? 1 : 0) }]
          : undefined;
      const deliveryEnv = { INTERNAL_SIGNING_SECRET: signingSecret };
      await expect(validateEmailDeliveryGuard(env.DB, payload, deliveryEnv)).resolves.toBeUndefined();
      const series = await getGroupEventSeries(env.DB, groupId, seriesId);
      await updateGroupEventSeries(env.DB, admin, groupId, seriesId, {
        expectedUpdatedAt: series.updatedAt,
        location: "Changed recurring meeting room",
      });
      expect(
        await env.DB.prepare("SELECT sequence FROM event_series_calendar_deliveries WHERE series_id=? AND user_id=?")
          .bind(seriesId, userId)
          .first(),
      ).toEqual({ sequence: delivery!.sequence });
      await expect(
        validateEmailDeliveryGuard(env.DB, { ...payload, __deliveryGuards: undefined }, deliveryEnv),
      ).resolves.toBeUndefined();
      if (method === "REQUEST")
        await expect(validateEmailDeliveryGuard(env.DB, payload, deliveryEnv)).rejects.toMatchObject({
          code: "CAPABILITY_RESOURCE_STALE",
        });
      else {
        await expect(validateEmailDeliveryGuard(env.DB, payload, deliveryEnv)).resolves.toBeUndefined();
        await env.DB.prepare(
          "UPDATE event_series_calendar_deliveries SET sequence=sequence+1 WHERE series_id=? AND user_id=?",
        )
          .bind(seriesId, userId)
          .run();
        await expect(validateEmailDeliveryGuard(env.DB, payload, deliveryEnv)).rejects.toMatchObject({
          code: "CAPABILITY_RESOURCE_STALE",
        });
      }
    },
  );

  it("excludes migration-canceled historical work from operator replay", async () => {
    const userId = await insertUser(env.DB, "historical-replay@example.test");
    const cancelledId = crypto.randomUUID();
    const modernId = crypto.randomUUID();
    const now = new Date().toISOString();
    for (const [id, status, payload, error] of [
      [
        cancelledId,
        "cancelled",
        JSON.stringify({ __meetingHistoricalDelivery: false }),
        "Historical meeting delivery requires a fresh invitation",
      ],
      [
        modernId,
        "failed",
        JSON.stringify({ __meetingLinkFingerprint: { userId, secretHash: "current", keyHash: "current" } }),
        null,
      ],
    ])
      await env.DB.prepare(
        "INSERT INTO email_outbox(id,template_key,recipient_user_id,recipient_email,payload_json,message_type,provider,status,send_after,created_at,updated_at,last_error) VALUES(?,'meeting-participant-invitation',?,'historical-replay@example.test',?,'transactional','sendgrid',?,?,?,?,?)",
      )
        .bind(id, userId, payload, status, now, now, now, error)
        .run();
    await expect(resetFailedOutbox(env.DB, [cancelledId, modernId], "sendgrid")).resolves.toEqual({
      reset: 1,
      ids: [modernId],
    });
    expect(
      await env.DB.prepare("SELECT status,last_error FROM email_outbox WHERE id=?").bind(cancelledId).first(),
    ).toEqual({ status: "cancelled", last_error: "Historical meeting delivery requires a fresh invitation" });
  });

  it.each([
    ["sent", "sent", true],
    ["retired unknown", "cancelled", true],
    ["retired failed", "cancelled", false],
  ] as const)(
    "keeps %s legacy work retired after a late provider bounce and operator reset",
    async (_label, status, evidence) => {
      const email = "late-historical-bounce@example.test";
      const userId = await insertUser(env.DB, email);
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const payload = { __meetingHistoricalDelivery: evidence };
      await env.DB.prepare(
        "INSERT INTO email_outbox(id,template_key,recipient_user_id,recipient_email,payload_json,message_type,provider,status,provider_message_id,send_after,created_at,updated_at) VALUES(?,'meeting-participant-invitation',?,?,?,'transactional','sendgrid',?,?,?,?,?)",
      )
        .bind(id, userId, email, JSON.stringify(payload), status, `provider-${id}`, now, now, now)
        .run();
      await recordEmailDeliveryEvents(env, [
        {
          provider: "sendgrid",
          invalidAddress: false,
          signal: null,
          baseId: `provider-${id}`,
          outboxId: id,
          attemptId: null,
          eventType: "bounce",
          action: "email_bounced",
          sequence: 0,
          hardFailure: 1,
          delivered: 0,
          accepted: 0,
          registrationFailure: 0,
          errorText: "Synthetic late bounce",
          email,
          unsubscribeChannel: null,
          unsubscribeReason: null,
          detailsJson: "{}",
          occurredAt: now,
          providerOccurredAt: now,
          idempotencyKey: `late-bounce:${id}`,
        },
      ]);
      expect(await env.DB.prepare("SELECT status FROM email_outbox WHERE id=?").bind(id).first()).toEqual({
        status: "bounced",
      });
      await expect(resetFailedOutbox(env.DB, [id], "sendgrid")).resolves.toEqual({ reset: 1, ids: [id] });
      const replay = await env.DB.prepare("SELECT payload_json FROM email_outbox WHERE id=?")
        .bind(id)
        .first<{ payload_json: string }>();
      await expect(validateEmailDeliveryGuard(env.DB, JSON.parse(replay!.payload_json))).rejects.toMatchObject({
        code: "CAPABILITY_RESOURCE_STALE",
      });
    },
  );

  it("refuses a migrated locator at a removed verified address even when its signature remains current", async () => {
    const { admin, seriesId, occurrenceId } = await createMeetingInvitationFixture();
    const userId = await insertUser(env.DB, "legacy-recipient-primary@example.test");
    const email = "legacy-recipient-secondary@example.test";
    const emailId = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO user_emails(id,user_id,email,normalized_email,verified_at,created_at) VALUES(?,?,?,?,?,?)",
    )
      .bind(emailId, userId, email, email, now, now)
      .run();
    const signingSecret = "legacy-address-delivery-signing-secret";
    const links = await memberMeetingLinkUrls(
      env.DB,
      seriesId,
      occurrenceId,
      [{ userId, email }],
      "https://app.test",
      signingSecret,
    );
    const token = new URL(memberMeetingLinkUrl(links, userId, email)).hash.slice(7);
    const locator = { __meetingLocator: { userId, token } };
    const migrated = { ...locator, __currentRecipient: { userId, email } };
    const deliveryEnv = { INTERNAL_SIGNING_SECRET: signingSecret };
    await expect(validateEmailDeliveryGuard(env.DB, migrated, deliveryEnv)).resolves.toBeUndefined();

    await removeUserEmail(env.DB, requireUserBackedAuthAdmin(admin), userId, emailId);

    await expect(validateEmailDeliveryGuard(env.DB, locator, deliveryEnv)).resolves.toBeUndefined();
    await expect(validateEmailDeliveryGuard(env.DB, migrated, deliveryEnv)).rejects.toMatchObject({
      code: "CAPABILITY_RESOURCE_STALE",
    });
  });
});
