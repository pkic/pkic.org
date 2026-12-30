import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { requireUserBackedAuthAdmin } from "../functions/_lib/auth/admin-identity";
import { validateEmailDeliveryGuard } from "../functions/_lib/email/delivery-guard";
import {
  memberMeetingLinkUrl,
  memberMeetingLinkUrls,
} from "../functions/_lib/services/event-series/personal-entry-links";
import { removeUserEmail } from "../functions/_lib/services/user-emails";
import { createMeetingInvitationFixture } from "./helpers/meeting-invitations";
import { insertUser } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";

describe("legacy meeting recipient address guards", () => {
  beforeEach(resetDb);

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
