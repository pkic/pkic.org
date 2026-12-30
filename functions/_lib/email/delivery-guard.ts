import { meetingDateCalendarContextFingerprint } from "../../../assets/shared/meeting-calendar-policy";
import { MEMBER_PERSONAL_MEETING_TOKEN } from "../../../assets/shared/meeting-personal-token";
import { compactUuid, linkTag } from "../auth/meeting-locator-signature";
import { constantTimeEqual } from "../utils/crypto";
import { z } from "zod";
import { sha256Hex } from "../utils/crypto";
import { databaseIdSchema } from "../../../assets/shared/schemas/identifiers";
import { first } from "../db/queries";
import type { DatabaseLike, Env } from "../types";
import { AppError } from "../errors";
import { accountAddressSignsInSql, liveAccountSql } from "../auth/email-sign-in-policy";
export const emailDeliveryGuardSchema = z
  .object({
    id: databaseIdSchema,
    version: z.number().int().nonnegative(),
    requireSignInRecipients: z.boolean().optional(),
  })
  .strict();
/** A domain can expose account recipients for its guard without copying authentication policy into migrations. */
export function emailGuardAccountRecipientsAllowedSql(guardId: string): string {
  return `NOT EXISTS (SELECT 1 FROM email_delivery_guard_recipients recipient
    WHERE recipient.guard_id=${guardId}
      AND NOT ${accountAddressSignsInSql("recipient.user_id", "recipient.recipient_email")})`;
}

/** Infrastructure consumes a declarative database policy, without importing domain services. */
export async function validateEmailDeliveryGuard(
  db: DatabaseLike,
  payload: Record<string, unknown>,
  env?: Pick<Env, "INTERNAL_SIGNING_SECRET">,
) {
  // Presence permanently retires a legacy payload; the boolean only records historical address evidence.
  if (payload.__meetingHistoricalDelivery !== undefined)
    throw new AppError(
      409,
      "CAPABILITY_RESOURCE_STALE",
      "Send a new meeting invitation instead of retrying this message.",
    );
  if (payload.__meetingDateContext !== undefined) {
    const context = z
      .object({ occurrenceId: databaseIdSchema, fingerprint: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .safeParse(payload.__meetingDateContext);
    if (!context.success)
      throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
    const current = await first<{ eventName: string; timezone: string; location: string | null }>(
      db,
      `SELECT event.name AS eventName,series.timezone,COALESCE(occurrence.location_override,series.location) AS location
      FROM event_occurrences occurrence JOIN event_series series ON series.id=occurrence.series_id JOIN events event ON event.id=series.event_id WHERE occurrence.id=?`,
      [context.data.occurrenceId],
    );
    if (!current || (await meetingDateCalendarContextFingerprint(current)) !== context.data.fingerprint)
      throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
  }
  if (payload.__meetingLocator !== undefined) {
    const locator = z
      .object({ userId: databaseIdSchema, token: z.string() })
      .strict()
      .safeParse(payload.__meetingLocator);
    if (!locator.success)
      throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
    if (!env?.INTERNAL_SIGNING_SECRET)
      throw new AppError(503, "MEETING_SECURITY_CONFIG_UNAVAILABLE", "Personal meeting links are not configured");
    const match = MEMBER_PERSONAL_MEETING_TOKEN.exec(locator.data.token);
    const person = await first<{ link_secret: string | null }>(
      db,
      "SELECT link_secret FROM users WHERE id=? AND active=1 AND pii_redacted_at IS NULL AND merged_into_user_id IS NULL",
      [locator.data.userId],
    );
    if (
      !match ||
      match[1] !== compactUuid(locator.data.userId) ||
      !person?.link_secret ||
      !(await constantTimeEqual(
        match[4],
        await linkTag(
          locator.data.token.slice(0, locator.data.token.lastIndexOf(".")),
          person.link_secret,
          env.INTERNAL_SIGNING_SECRET,
        ),
      ))
    )
      throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
  }
  if (payload.__meetingLinkFingerprint !== undefined) {
    const fingerprint = z
      .object({ userId: databaseIdSchema, secretHash: z.string(), keyHash: z.string() })
      .strict()
      .safeParse(payload.__meetingLinkFingerprint);
    if (!fingerprint.success)
      throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
    if (!env?.INTERNAL_SIGNING_SECRET)
      throw new AppError(503, "MEETING_SECURITY_CONFIG_UNAVAILABLE", "Personal meeting links are not configured");
    const person = await first<{ link_secret: string | null }>(
      db,
      "SELECT link_secret FROM users WHERE id=? AND active=1 AND pii_redacted_at IS NULL AND merged_into_user_id IS NULL",
      [fingerprint.data.userId],
    );
    if (
      !person?.link_secret ||
      (await sha256Hex(person.link_secret)) !== fingerprint.data.secretHash ||
      (await sha256Hex(env.INTERNAL_SIGNING_SECRET)) !== fingerprint.data.keyHash
    )
      throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
  }
  if (payload.__meetingCalendarDelivery !== undefined) {
    const calendar = z
      .object({
        seriesId: databaseIdSchema,
        email: z.string().email(),
        sequence: z.number().int().positive(),
        cancelled: z.boolean(),
      })
      .strict()
      .safeParse(payload.__meetingCalendarDelivery);
    if (!calendar.success)
      throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
    const current = await first<{ allowed: number }>(
      db,
      `SELECT 1 AS allowed FROM event_series_calendar_deliveries delivery
    JOIN users person ON person.id=delivery.user_id AND person.active=1 AND person.pii_redacted_at IS NULL AND person.merged_into_user_id IS NULL
    WHERE delivery.series_id=? AND delivery.recipient_email=? AND delivery.sequence=? AND delivery.cancelled=?
    AND (EXISTS(SELECT 1 FROM current_meeting_calendar_recipients eligible WHERE eligible.series_id=delivery.series_id AND eligible.recipient_email=delivery.recipient_email))!=delivery.cancelled`,
      [
        calendar.data.seriesId,
        calendar.data.email.toLowerCase(),
        calendar.data.sequence,
        calendar.data.cancelled ? 1 : 0,
      ],
    );
    if (!current) throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
  }
  if (payload.__currentRecipient !== undefined) {
    const recipient = z
      .object({ userId: databaseIdSchema, email: z.string().email(), requireCurrentPrimary: z.boolean().optional() })
      .strict()
      .safeParse(payload.__currentRecipient);
    if (!recipient.success)
      throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
    // Still one of the person's addresses: the primary (under its proof rule), or a verified added one,
    // which mail about a record made as an identity may go to.
    const email = recipient.data.email.toLowerCase();
    const currentRecipient = recipient.data.requireCurrentPrimary
      ? await first<{ id: string }>(
          db,
          `SELECT person.id FROM (SELECT ? AS normalized_email) recipient
           JOIN users person ON person.id = ? AND ${liveAccountSql("person")}
             AND person.normalized_email = recipient.normalized_email
             AND ${accountAddressSignsInSql("person.id", "recipient.normalized_email")}`,
          [email, recipient.data.userId],
        )
      : await first<{ id: string }>(
          db,
          `SELECT id FROM users WHERE id = ? AND active = 1 AND (
        (normalized_email = ? AND (email_verified_at IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM user_emails WHERE user_id = users.id AND verified_at IS NOT NULL
        )))
        OR EXISTS (SELECT 1 FROM user_emails added
          WHERE added.user_id = users.id AND added.normalized_email = ? AND added.verified_at IS NOT NULL))`,
          [recipient.data.userId, email, email],
        );
    if (!currentRecipient)
      throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
  }
  if (payload.__deliveryGuards !== undefined) {
    const guards = z.array(emailDeliveryGuardSchema).max(4).safeParse(payload.__deliveryGuards);
    if (!guards.success)
      throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
    for (const guard of guards.data) await validateEmailDeliveryGuard(db, { __deliveryGuard: guard }, env);
  }
  if (payload.__deliveryGuard === undefined) return;
  const parsed = emailDeliveryGuardSchema.safeParse(payload.__deliveryGuard);
  if (!parsed.success)
    throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
  const current = await first<{ deliverable: number }>(
    db,
    `SELECT CASE WHEN state.deliverable=1 ${parsed.data.requireSignInRecipients ? `AND ${emailGuardAccountRecipientsAllowedSql("state.id")}` : ""}
       THEN 1 ELSE 0 END AS deliverable FROM email_delivery_guard_states state WHERE state.id=? AND state.version=?`,
    [parsed.data.id, parsed.data.version],
  );
  if (current?.deliverable !== 1)
    throw new AppError(409, "CAPABILITY_RESOURCE_STALE", "This notification is no longer deliverable.");
}
