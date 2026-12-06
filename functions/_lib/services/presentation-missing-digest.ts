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
import type { DatabaseLike, StatementLike } from "../types";
import { resolveEventSessionTypes } from "./event-presentation";

const PREVIEW_LIMIT = 25;

interface DigestEvent {
  id: string;
  name: string;
  slug: string;
  settings_json: string;
  week_index: number;
}

/** Candidate selection uses the same valid session-type settings interpreted by the domain policy. */
const presentationRequiredSql = `(CASE
  WHEN json_type(e.settings_json, '$.proposal.sessionTypes') = 'array'
    AND EXISTS (SELECT 1 FROM json_each(e.settings_json, '$.proposal.sessionTypes') configured
      WHERE configured.type = 'text' OR (configured.type = 'object'
        AND json_type(configured.value, '$.label') = 'text'
        AND json_type(configured.value, '$.requiresPresentation') IN ('true', 'false')))
  THEN EXISTS (SELECT 1 FROM json_each(e.settings_json, '$.proposal.sessionTypes') configured
    WHERE lower(CASE WHEN configured.type = 'text' THEN configured.value
      WHEN configured.type = 'object' THEN json_extract(configured.value, '$.label') END) = lower(sp.proposal_type)
      AND (configured.type = 'text' OR json_extract(configured.value, '$.requiresPresentation') = 1))
  ELSE lower(sp.proposal_type) IN ('talk', 'keynote', 'panel') END)`;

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
           AND ${presentationRequiredSql}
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
     SELECT id, name, slug, settings_json, week_index
     FROM digest_events WHERE missing_count > 0
       AND NOT EXISTS (
         SELECT 1 FROM email_outbox outbox
         WHERE outbox.idempotency_key = 'presentation-missing-digest:' || digest_events.id || ':' || digest_events.week_index
       )
     ORDER BY starts_at ASC, id ASC LIMIT ?`,
    [now, now, now, limit],
  );
  const plans: {
    event: DigestEvent;
    settings: ReturnType<typeof readEventPresentationSettings>;
    week: number;
    idempotencyKey: string;
    preview: StatementLike;
  }[] = [];
  for (const event of events) {
    const settings = readEventPresentationSettings(parseJsonSafe(event.settings_json, {}));
    const startsAt = settings.presentationDigestStartsAt ?? settings.presentationDeadline;
    if (!startsAt || !settings.presentationDigestEmail) continue;
    const week = event.week_index;
    if (week < 0) continue;
    const idempotencyKey = `presentation-missing-digest:${event.id}:${week}`;
    const requiredTypes = resolveEventSessionTypes(event.settings_json)
      .filter((type) => type.requiresPresentation)
      .map((type) => type.label.toLocaleLowerCase("en-US"));
    if (!requiredTypes.length) continue;
    plans.push({
      event,
      settings,
      week,
      idempotencyKey,
      preview: db
        .prepare(
          `SELECT sp.title, COUNT(*) OVER() AS missing_count FROM session_proposals sp
       WHERE sp.event_id = ? AND sp.status = 'accepted' AND sp.deleted_at IS NULL
         AND lower(sp.proposal_type) IN (${requiredTypes.map(() => "?").join(", ")})
         AND NOT EXISTS (
           SELECT 1 FROM presentation_versions pv
           WHERE pv.proposal_id = sp.id AND pv.is_current = 1 AND pv.deleted_at IS NULL
         )
       ORDER BY sp.title COLLATE NOCASE, sp.id LIMIT ?`,
        )
        .bind(event.id, ...requiredTypes, PREVIEW_LIMIT),
    });
  }
  if (!plans.length) return { queued: 0 };
  const previews = await db.batch(plans.map((plan) => plan.preview));
  const statements = [];
  for (const [index, { event, settings, week, idempotencyKey }] of plans.entries()) {
    if (!settings.presentationDigestEmail) continue;
    const proposals = (previews[index]?.results ?? []) as { title: string; missing_count: number }[];
    const missingCount = proposals[0]?.missing_count ?? 0;
    if (!missingCount) continue;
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
            missingSessionsLabel: `${missingCount} accepted ${missingCount === 1 ? "session" : "sessions"}`,
            proposals: proposals.map((proposal) => ({ title: emailPlainText(proposal.title) })),
            hasMore: missingCount > proposals.length,
            remainingCount: Math.max(0, missingCount - proposals.length),
            reviewUrl: buildManagementLink(appBaseUrl, {
              kind: "event-proposals-missing-slides",
              eventSlug: event.slug,
            }),
          },
        },
        {
          sql: `SELECT 1 FROM events e WHERE e.id = ? AND e.starts_at > ?
            AND json_extract(e.settings_json, '$.proposal.presentationDigestEmail') = ?
            AND COALESCE(json_extract(e.settings_json, '$.proposal.presentationDigestStartsAt'),
                         json_extract(e.settings_json, '$.proposal.presentationDeadline')) <= ?
            AND CAST((julianday(?) - julianday(COALESCE(
              json_extract(e.settings_json, '$.proposal.presentationDigestStartsAt'),
              json_extract(e.settings_json, '$.proposal.presentationDeadline')))) / 7 AS INTEGER) = ?
            AND EXISTS (
              SELECT 1 FROM session_proposals sp WHERE sp.event_id = e.id
                AND sp.status = 'accepted' AND sp.deleted_at IS NULL
                AND ${presentationRequiredSql}
                AND NOT EXISTS (
                  SELECT 1 FROM presentation_versions pv WHERE pv.proposal_id = sp.id
                    AND pv.is_current = 1 AND pv.deleted_at IS NULL
                )
            )`,
          bindings: [event.id, now, settings.presentationDigestEmail, now, now, week],
        },
        now,
      ).statement,
    );
  }
  if (!statements.length) return { queued: 0 };
  const results = await db.batch(statements);
  return { queued: results.reduce((sum, result) => sum + Number(result.meta?.changes ?? 0), 0) };
}
