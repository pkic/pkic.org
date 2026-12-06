import { all } from "../db/queries";
import { prepareQueueEmailStatementWhen } from "../email/outbox";
import { outboxIdForOperation } from "../email/outbox-queue";
import { DIRECT_EMAIL_TEMPLATE_KEY, directEmailBodyPayload } from "../email/direct-body";
import { emailPlainText } from "../email/plain-text";
import { nowIso } from "../utils/time";
import { parseJsonSafe } from "../utils/json";
import { readEventPresentationSettings } from "../../../assets/shared/event-presentation-settings";
import { buildManagementLink } from "./management-links";
import { eventCommunicationSettingsSql } from "./events/communication-settings";
import type { DatabaseLike } from "../types";

const PREVIEW_LIMIT = 25;

interface DigestEvent {
  id: string;
  name: string;
  slug: string;
  settings_json: string;
  missing_count: number;
  week_index: number;
}

/** Queue one weekly overview per event while accepted sessions still lack slides. */
export async function queuePresentationMissingDigests(
  db: DatabaseLike,
  appBaseUrl: string,
  limit = 5,
  now = nowIso(),
): Promise<{ queued: number }> {
  if (limit <= 0) return { queued: 0 };
  const events = await all<DigestEvent>(
    db,
    `WITH digest_events AS (
     SELECT e.id, e.name, e.slug, ${eventCommunicationSettingsSql("e.settings_json")} AS settings_json, e.starts_at,
       CAST((julianday(?) - julianday(COALESCE(
         json_extract(e.settings_json, '$.proposal.presentationDigestStartsAt'),
         json_extract(e.settings_json, '$.proposal.presentationDeadline')))) / 7 AS INTEGER) AS week_index,
       (SELECT COUNT(*) FROM session_proposals sp
         WHERE sp.event_id = e.id AND sp.status = 'accepted' AND sp.deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM json_each(e.settings_json, '$.proposal.sessionTypes') configured
             WHERE configured.type = 'object'
               AND lower(json_extract(configured.value, '$.label')) = lower(sp.proposal_type)
               AND json_extract(configured.value, '$.requiresPresentation') = 0
           )
           AND NOT EXISTS (
             SELECT 1 FROM presentation_versions pv
             WHERE pv.proposal_id = sp.id AND pv.is_current = 1 AND pv.deleted_at IS NULL
           )) AS missing_count
     FROM events e
     WHERE e.starts_at > ?
       AND json_extract(e.settings_json, '$.proposal.presentationDigestEmail') IS NOT NULL
       AND COALESCE(json_extract(e.settings_json, '$.proposal.presentationDigestStartsAt'),
                    json_extract(e.settings_json, '$.proposal.presentationDeadline')) <= ?
     )
     SELECT id, name, slug, settings_json, missing_count, week_index
     FROM digest_events WHERE missing_count > 0
       AND NOT EXISTS (
         SELECT 1 FROM email_outbox outbox
         WHERE outbox.idempotency_key = 'presentation-missing-digest:' || digest_events.id || ':' || digest_events.week_index
       )
     ORDER BY starts_at ASC, id ASC LIMIT ?`,
    [now, now, now, limit],
  );
  const statements = [];
  for (const event of events) {
    if (event.missing_count <= 0) continue;
    const settings = readEventPresentationSettings(parseJsonSafe(event.settings_json, {}));
    const startsAt = settings.presentationDigestStartsAt ?? settings.presentationDeadline;
    if (!startsAt || !settings.presentationDigestEmail) continue;
    const week = event.week_index;
    if (week < 0) continue;
    const idempotencyKey = `presentation-missing-digest:${event.id}:${week}`;
    const proposals = await all<{ title: string }>(
      db,
      `SELECT sp.title FROM session_proposals sp
       WHERE sp.event_id = ? AND sp.status = 'accepted' AND sp.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM json_each(?, '$.proposal.sessionTypes') configured
           WHERE configured.type = 'object'
             AND lower(json_extract(configured.value, '$.label')) = lower(sp.proposal_type)
             AND json_extract(configured.value, '$.requiresPresentation') = 0
         )
         AND NOT EXISTS (
           SELECT 1 FROM presentation_versions pv
           WHERE pv.proposal_id = sp.id AND pv.is_current = 1 AND pv.deleted_at IS NULL
         )
       ORDER BY sp.title COLLATE NOCASE, sp.id LIMIT ?`,
      [event.id, event.settings_json, PREVIEW_LIMIT],
    );
    statements.push(
      prepareQueueEmailStatementWhen(
        db,
        {
          outboxId: await outboxIdForOperation(idempotencyKey),
          idempotencyKey,
          eventId: event.id,
          baseUrl: appBaseUrl,
          templateKey: DIRECT_EMAIL_TEMPLATE_KEY,
          recipientEmail: settings.presentationDigestEmail,
          subject: "Slides still needed for {{eventName}}",
          messageType: "transactional",
          data: {
            ...directEmailBodyPayload(`Slides are still needed for **{{eventName}}** in {{missingSessionsLabel}}.

{{#each proposals}}- {{title}}
{{/each}}{{#if hasMore}}And {{remainingCount}} more.{{/if}}

[Review accepted proposals still missing slides]({{reviewUrl}})`),
            eventName: emailPlainText(event.name),
            missingSessionsLabel: `${event.missing_count} accepted ${event.missing_count === 1 ? "session" : "sessions"}`,
            proposals: proposals.map((proposal) => ({ title: emailPlainText(proposal.title) })),
            hasMore: event.missing_count > proposals.length,
            remainingCount: Math.max(0, event.missing_count - proposals.length),
            reviewUrl: buildManagementLink(appBaseUrl, {
              kind: "event-proposals-missing-slides",
              eventSlug: event.slug,
            }),
          },
        },
        {
          sql: `SELECT 1 FROM events e WHERE e.id = ? AND e.starts_at > ?
            AND json_extract(e.settings_json, '$.proposal.presentationDigestEmail') = ?
            AND EXISTS (
              SELECT 1 FROM session_proposals sp WHERE sp.event_id = e.id
                AND sp.status = 'accepted' AND sp.deleted_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM json_each(e.settings_json, '$.proposal.sessionTypes') configured
                  WHERE configured.type = 'object'
                    AND lower(json_extract(configured.value, '$.label')) = lower(sp.proposal_type)
                    AND json_extract(configured.value, '$.requiresPresentation') = 0
                )
                AND NOT EXISTS (
                  SELECT 1 FROM presentation_versions pv WHERE pv.proposal_id = sp.id
                    AND pv.is_current = 1 AND pv.deleted_at IS NULL
                )
            )`,
          bindings: [event.id, now, settings.presentationDigestEmail],
        },
        now,
      ).statement,
    );
  }
  if (!statements.length) return { queued: 0 };
  const results = await db.batch(statements);
  return { queued: results.reduce((sum, result) => sum + Number(result.meta?.changes ?? 0), 0) };
}
