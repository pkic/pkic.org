import { accountAddressSignsInSql } from "../../auth/email-sign-in-policy";
import { emailGuardAccountRecipientsAllowedSql } from "../../email/delivery-guard";
import { MEETING_REMINDER_TEMPLATE_KEY } from "../../../../assets/shared/schemas/meeting-reminders";
import { meetingEntryUrl } from "../../../../assets/shared/meeting-entry-navigation";
import { newCapabilityLinkSecret } from "../../auth/capability-links";
import { all } from "../../db/queries";
import { prepareStateGuard, isStateGuardFailure } from "../../db/authorization-guard";
import { hasD1QueryCapacity, type D1QueryBudget } from "../../db/query-budget";
import { prepareBulkQueueEmailChunkStatements } from "../../email/outbox-queue";
import { emailInstant, emailPlainText } from "../../email/plain-text";
import { outboundEmailSender } from "../../email/outbound-message";
import type { DatabaseLike, Env } from "../../types";
import { uuid } from "../../utils/ids";
import { nowIso } from "../../utils/time";
import { guestPersonalMeetingUrl, memberPersonalMeetingUrl } from "./personal-entry-links";

const PAGE_SIZE = 100;
// Cloudflare permits 50 combined recipients; reserve one for the visible sender address.
const BCC_CHUNK_SIZE = 49;
interface Recipient {
  occurrence_id: string;
  series_id: string;
  event_id: string;
  event_name: string;
  timezone: string;
  starts_at: string;
  reminder_minutes: number;
  delivery: "personal" | "bcc";
  recipient_email: string;
  user_id: string | null;
  guest_id: string | null;
  guest_invitation_version: number | null;
  link_secret: string | null;
  invitation_secret: string | null;
  previous_outbox_id: string | null;
}

/** Bounded reconciliation; the email outbox alone owns provider retries and uncertain outcomes. */
export async function runMeetingReminders(
  db: DatabaseLike,
  env: Pick<Env, "INTERNAL_SIGNING_SECRET" | "FROM_EMAIL" | "FROM_NAME" | "SENDGRID_FROM_EMAIL" | "SENDGRID_FROM_NAME">,
  baseUrl: string,
  limit = PAGE_SIZE,
  budget?: D1QueryBudget,
): Promise<{ queued: number }> {
  if (limit <= 0 || !hasD1QueryCapacity(budget, 12)) return { queued: 0 };
  const bounded = Math.min(PAGE_SIZE, Math.floor(limit));
  const now = nowIso();
  // Invalidate only work that has not entered the provider boundary. Never replay an uncertain delivery.
  await db
    .prepare(`UPDATE email_outbox SET status='cancelled', updated_at=?,
      last_error='CAPABILITY_RESOURCE_STALE: Meeting reminder changed'
    WHERE id IN (SELECT outbox.id FROM email_outbox outbox
      JOIN meeting_reminder_delivery_guards guard ON guard.id=outbox.id AND guard.version=0
      WHERE outbox.template_key=? AND outbox.status IN ('queued','retrying') AND (guard.deliverable=0 OR NOT ${emailGuardAccountRecipientsAllowedSql("outbox.id")})
      ORDER BY outbox.created_at,outbox.id LIMIT ?)`)
    .bind(now, MEETING_REMINDER_TEMPLATE_KEY, bounded)
    .run();
  const recipients = await all<Recipient>(
    db,
    `SELECT eligible.occurrence_id,eligible.series_id,eligible.event_id,
      eligible.event_name,eligible.timezone,eligible.starts_at,eligible.reminder_minutes,eligible.delivery,
      eligible.recipient_email,eligible.user_id,eligible.guest_id,eligible.guest_invitation_version,
      person.link_secret,guest.invitation_secret,
      reminder.outbox_id AS previous_outbox_id
    FROM meeting_reminder_recipients eligible
    LEFT JOIN users person ON person.id=eligible.user_id
    LEFT JOIN event_occurrence_guests guest ON guest.id=eligible.guest_id
    LEFT JOIN meeting_occurrence_reminders reminder ON reminder.occurrence_id=eligible.occurrence_id
      AND reminder.recipient_email=eligible.recipient_email
    LEFT JOIN email_outbox previous ON previous.id=reminder.outbox_id
    WHERE (eligible.user_id IS NULL OR ${accountAddressSignsInSql("eligible.user_id", "eligible.recipient_email")})
      AND eligible.starts_at<=strftime('%Y-%m-%dT%H:%M:%fZ',?,'+' || eligible.reminder_minutes || ' minutes')
      AND (reminder.outbox_id IS NULL OR (previous.status='cancelled' AND previous.sent_at IS NULL
        AND instr(previous.last_error,'CAPABILITY_RESOURCE_STALE:')=1))
    ORDER BY eligible.starts_at,eligible.occurrence_id,eligible.recipient_email LIMIT ?`,
    [now, bounded],
  );
  if (!recipients.length) return { queued: 0 };
  const page = recipients;
  const sender = outboundEmailSender(env, {}).email;
  const bccEnvelopes = new Map<string, { id: string; count: number }>();
  // Bound each shared envelope independently of the recipient page; commit every obligation together.
  const userSecrets = new Map<string, string>();
  for (const row of page)
    if (row.delivery === "personal" && row.user_id && !userSecrets.has(row.user_id))
      userSecrets.set(row.user_id, row.link_secret ?? newCapabilityLinkSecret());
  const assignments = page.map((row) => {
    const bcc = row.delivery === "bcc" && row.user_id !== null;
    let envelope = bccEnvelopes.get(row.occurrence_id);
    if (bcc) {
      if (!envelope || envelope.count === BCC_CHUNK_SIZE) {
        envelope = { id: uuid(), count: 0 };
        bccEnvelopes.set(row.occurrence_id, envelope);
      }
      envelope.count++;
    }
    return {
      ...row,
      bcc,
      outbox_id: bcc ? envelope!.id : uuid(),
      link_secret: row.user_id ? (userSecrets.get(row.user_id) ?? row.link_secret) : null,
    };
  });
  if (page.some((row) => row.delivery === "personal" || row.user_id === null) && !env.INTERNAL_SIGNING_SECRET)
    throw new Error("Personal meeting reminders require INTERNAL_SIGNING_SECRET");
  const envelopes = [...new Map(assignments.map((row) => [row.outbox_id, row])).values()];
  const deliveries = await Promise.all(
    envelopes.map(async (row) => {
      const joinUrl = row.bcc
        ? new URL(meetingEntryUrl(row.occurrence_id), baseUrl).href
        : row.user_id
          ? await memberPersonalMeetingUrl(
              baseUrl,
              {
                userId: row.user_id,
                seriesId: row.series_id,
                occurrenceId: row.occurrence_id,
                linkSecret: row.link_secret!,
              },
              env.INTERNAL_SIGNING_SECRET!,
            )
          : await guestPersonalMeetingUrl(baseUrl, row.guest_id!, row.invitation_secret!, env.INTERNAL_SIGNING_SECRET!);
      return {
        outboxId: row.outbox_id,
        idempotencyKey: `${MEETING_REMINDER_TEMPLATE_KEY}:${row.outbox_id}`,
        eventId: row.event_id,
        templateKey: MEETING_REMINDER_TEMPLATE_KEY,
        recipientUserId: row.bcc ? null : row.user_id,
        recipientEmail: row.bcc ? sender : row.recipient_email,
        subject: null,
        messageType: "transactional" as const,
        capabilityLinkValues: row.bcc ? [] : [joinUrl],
        data: {
          eventName: emailPlainText(row.event_name),
          startsAt: emailInstant(row.starts_at, row.timezone),
          joinUrl,
          __replyTo: sender,
          ...(!row.bcc && row.user_id
            ? {
                __meetingLocator: {
                  userId: row.user_id,
                  token: new URLSearchParams(new URL(joinUrl).hash.slice(1)).get("token"),
                },
              }
            : {}),
          __deliveryGuard: { id: row.outbox_id, version: 0, requireSignInRecipients: true },
          ...(row.bcc
            ? {
                __bccAudienceOnly: true,
                __bccRecipients: assignments
                  .filter((item) => item.outbox_id === row.outbox_id)
                  .map((item) => item.recipient_email),
              }
            : {}),
        },
      };
    }),
  );
  const snapshot = JSON.stringify(assignments);
  try {
    await db.batch([
      // Recheck both the live recipient policy and the obligation's prior owner at the write boundary.
      prepareStateGuard(db, {
        sql: `SELECT 1 WHERE NOT EXISTS (
        SELECT 1 FROM json_each(?) requested
        LEFT JOIN meeting_reminder_recipients eligible ON eligible.occurrence_id=json_extract(requested.value,'$.occurrence_id')
          AND eligible.recipient_email=json_extract(requested.value,'$.recipient_email')
        LEFT JOIN meeting_occurrence_reminders reminder ON reminder.occurrence_id=eligible.occurrence_id
          AND reminder.recipient_email=eligible.recipient_email
        LEFT JOIN email_outbox previous ON previous.id=reminder.outbox_id
        WHERE eligible.occurrence_id IS NULL
          OR (eligible.user_id IS NOT NULL AND NOT ${accountAddressSignsInSql("eligible.user_id", "eligible.recipient_email")})
          OR eligible.user_id IS NOT json_extract(requested.value,'$.user_id')
          OR eligible.guest_id IS NOT json_extract(requested.value,'$.guest_id')
          OR eligible.guest_invitation_version IS NOT json_extract(requested.value,'$.guest_invitation_version')
          OR eligible.starts_at<>json_extract(requested.value,'$.starts_at')
          OR eligible.reminder_minutes<>json_extract(requested.value,'$.reminder_minutes')
          OR eligible.delivery<>json_extract(requested.value,'$.delivery')
          OR reminder.outbox_id IS NOT json_extract(requested.value,'$.previous_outbox_id')
          OR (reminder.outbox_id IS NOT NULL AND (previous.status<>'cancelled' OR previous.sent_at IS NOT NULL
            OR instr(COALESCE(previous.last_error,''),'CAPABILITY_RESOURCE_STALE:')<>1))
      )`,
        bindings: [snapshot],
      }),
      db
        .prepare(`UPDATE users SET link_secret=(SELECT json_extract(value,'$.link_secret') FROM json_each(?)
          WHERE json_extract(value,'$.user_id')=users.id LIMIT 1)
        WHERE link_secret IS NULL AND id IN (SELECT json_extract(value,'$.user_id') FROM json_each(?))`)
        .bind(snapshot, snapshot),
      prepareStateGuard(db, {
        sql: `SELECT 1 WHERE NOT EXISTS (
        SELECT 1 FROM json_each(?) requested JOIN users person ON person.id=json_extract(requested.value,'$.user_id')
        WHERE json_extract(requested.value,'$.delivery')='personal' AND person.link_secret IS NOT json_extract(requested.value,'$.link_secret'))`,
        bindings: [snapshot],
      }),
      ...prepareBulkQueueEmailChunkStatements(db, deliveries, now).map((chunk) => chunk.statement),
      db
        .prepare(`INSERT INTO meeting_occurrence_reminders
        (occurrence_id,recipient_email,outbox_id,user_id,guest_id,guest_invitation_version,starts_at,reminder_minutes,delivery)
        SELECT json_extract(value,'$.occurrence_id'),json_extract(value,'$.recipient_email'),json_extract(value,'$.outbox_id'),json_extract(value,'$.user_id'),json_extract(value,'$.guest_id'),
          json_extract(value,'$.guest_invitation_version'),
          json_extract(value,'$.starts_at'),json_extract(value,'$.reminder_minutes'),json_extract(value,'$.delivery')
        FROM json_each(?) WHERE 1 ON CONFLICT(occurrence_id,recipient_email) DO UPDATE SET
          outbox_id=excluded.outbox_id,user_id=excluded.user_id,guest_id=excluded.guest_id,guest_invitation_version=excluded.guest_invitation_version,
          starts_at=excluded.starts_at,reminder_minutes=excluded.reminder_minutes,delivery=excluded.delivery`)
        .bind(snapshot),
    ]);
  } catch (error) {
    if (isStateGuardFailure(error)) return { queued: 0 }; // The next scheduled pass reads a fresh snapshot.
    throw error;
  }
  return { queued: page.length };
}
