import { run } from "../db/queries";
import { chunkJsonRows } from "../db/json-bulk";
import { authorizeQueuedCapabilityLinks } from "../auth/capability-links";
import type { DatabaseLike, StatementLike } from "../types";
import { deterministicUuid, uuid } from "../utils/ids";
import { stringifyJson } from "../utils/json";
import { nowIso } from "../utils/time";
import type { QueuedEmailAttachment } from "./attachments";
import type { EmailMessageType } from "../../../assets/shared/schemas/email-templates";
import { databaseIdSchema } from "../../../assets/shared/schemas/identifiers";

export interface CalendarPayload {
  /** The registration the invite belongs to; a meeting invite names its occurrence instead. */
  registrationId?: string;
  /** The meeting occurrence the invite belongs to. */
  occurrenceId?: string;
  eventId: string;
  icsUid: string;
  icsFiles: Array<{ uid: string; filename: string; content: string }>;
  inlineContent?: string;
  /**
   * The iTIP method the inline part is sent under. A calendar client only
   * shows the accept/decline prompt for a REQUEST and only removes an entry
   * for a CANCEL, so the transport has to say which this is.
   */
  method?: "REQUEST" | "CANCEL";
}

export interface QueueEmailPayload {
  /** Stable database id required together with idempotencyKey. */
  outboxId?: string;
  /** Stable domain-operation key for exactly-once durable enqueueing. */
  idempotencyKey?: string;
  eventId?: string | null;
  baseUrl?: string;
  templateKey: string;
  recipientUserId?: string | null;
  recipientEmail: string;
  subject?: string | null;
  data: Record<string, unknown>;
  capabilityLinkValues?: unknown[];
  messageType: EmailMessageType;
  calendar?: CalendarPayload;
  attachments?: QueuedEmailAttachment[];
  replyTo?: string;
  bounceAddress?: string;
  sendAfterSeconds?: number;
  /** Absolute UTC delivery eligibility for calendar-aligned notifications. */
  sendAt?: string;
}

const EMAIL_OUTBOX_COLUMNS = `id, event_id, template_key, template_version, recipient_user_id, recipient_email,
  subject, payload_json, message_type, provider, provider_message_id, status, attempts,
  send_after, last_error, created_at, updated_at, sent_at, idempotency_key`;
const EMAIL_OUTBOX_VALUE_EXPRESSIONS =
  "?, ?, ?, NULL, ?, ?, ?, ?, ?, 'sendgrid', NULL, 'queued', 0, ?, NULL, ?, ?, NULL, ?";
const EMAIL_OUTBOX_CONFLICT_SQL = "ON CONFLICT(idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING";
const EMAIL_OUTBOX_INSERT_SQL = `INSERT INTO email_outbox (${EMAIL_OUTBOX_COLUMNS})
  VALUES (${EMAIL_OUTBOX_VALUE_EXPRESSIONS}) ${EMAIL_OUTBOX_CONFLICT_SQL}`;

const BULK_EMAIL_OUTBOX_INSERT_SQL = `INSERT INTO email_outbox (
      id, event_id, template_key, template_version, recipient_user_id, recipient_email,
      subject, payload_json, message_type, provider, provider_message_id, status, attempts,
      send_after, last_error, created_at, updated_at, sent_at, idempotency_key
    )
    SELECT
      json_extract(value, '$.id'),
      json_extract(value, '$.eventId'),
      json_extract(value, '$.templateKey'),
      NULL,
      json_extract(value, '$.recipientUserId'),
      json_extract(value, '$.recipientEmail'),
      json_extract(value, '$.subject'),
      json_extract(value, '$.payloadJson'),
      json_extract(value, '$.messageType'),
      'sendgrid', NULL, 'queued', 0,
      json_extract(value, '$.sendAfter'),
      NULL,
      json_extract(value, '$.queuedAt'),
      json_extract(value, '$.queuedAt'),
      NULL,
      json_extract(value, '$.idempotencyKey')
    FROM json_each(?)
    WHERE (
      json_extract(value, '$.requiredInviteId') IS NULL
      OR EXISTS (
        SELECT 1 FROM invites
        WHERE invites.id = json_extract(value, '$.requiredInviteId')
      )
    )
    AND (
      json_extract(value, '$.requiredVoteId') IS NULL
      OR EXISTS (
        SELECT 1
        FROM vote_representative_notification_intents vote_intent
        WHERE vote_intent.vote_id = json_extract(value, '$.requiredVoteId')
          AND vote_intent.round = json_extract(value, '$.requiredVoteRound')
          AND vote_intent.member_id = json_extract(value, '$.requiredVoteMemberId')
          AND vote_intent.representative_user_id = json_extract(value, '$.requiredVoteRepresentativeUserId')
          AND vote_intent.queued_outbox_id IS NULL
      )
    )
    ${EMAIL_OUTBOX_CONFLICT_SQL}`;

function buildEmailOutboxValues(payload: QueueEmailPayload, id: string, queuedAt: string): unknown[] {
  const data = { ...payload.data } as Record<string, unknown>;
  if (payload.baseUrl) data.__baseUrl = payload.baseUrl;
  if (payload.calendar) data.__calendarInvite = payload.calendar;
  if (payload.attachments?.length) data.__attachments = payload.attachments;
  if (payload.replyTo) data.__replyTo = payload.replyTo;
  if (payload.bounceAddress) data.__bounceAddress = payload.bounceAddress;
  const storedData = authorizeQueuedCapabilityLinks(data, payload.capabilityLinkValues ?? [], {
    recipientEmail: payload.recipientEmail,
  });
  const sendAfter =
    payload.sendAt ??
    (payload.sendAfterSeconds && payload.sendAfterSeconds > 0
      ? new Date(Date.now() + payload.sendAfterSeconds * 1000).toISOString()
      : queuedAt);
  return [
    id,
    payload.eventId ?? null,
    payload.templateKey,
    payload.recipientUserId ?? null,
    payload.recipientEmail,
    payload.subject ?? null,
    stringifyJson(storedData),
    payload.messageType,
    sendAfter,
    queuedAt,
    queuedAt,
    payload.idempotencyKey ?? null,
  ];
}

/**
 * The outbox id for a domain operation that enqueues exactly once: a UUID
 * derived from the operation's idempotency key (UUIDv8, like every other
 * deterministic id), so a retry lands on the same row. The key itself is
 * stored as `idempotency_key`, which is what the insert conflicts on.
 */
export function outboxIdForOperation(idempotencyKey: string): Promise<string> {
  return deterministicUuid(["email_outbox", idempotencyKey]);
}

function resolveOutboxId(payload: Pick<QueueEmailPayload, "outboxId" | "idempotencyKey">): string {
  if (payload.idempotencyKey && !payload.outboxId) {
    throw new Error("QueueEmailPayload.outboxId is required when idempotencyKey is set");
  }
  const id = payload.outboxId ?? uuid();
  // Every reader parses outbox ids through the shared contract, so one row
  // with another shape would take down the whole outbox list. Refuse it here.
  if (!databaseIdSchema.safeParse(id).success) {
    throw new Error("QueueEmailPayload.outboxId must be a database id; derive it with outboxIdForOperation");
  }
  return id;
}

export async function queueEmail(db: DatabaseLike, payload: QueueEmailPayload): Promise<string> {
  const id = resolveOutboxId(payload);
  await run(db, EMAIL_OUTBOX_INSERT_SQL, buildEmailOutboxValues(payload, id, nowIso()));
  return id;
}

export function prepareQueueEmailStatement(
  db: DatabaseLike,
  payload: QueueEmailPayload,
  queuedAt = nowIso(),
): { id: string; statement: StatementLike } {
  const id = resolveOutboxId(payload);
  return { id, statement: db.prepare(EMAIL_OUTBOX_INSERT_SQL).bind(...buildEmailOutboxValues(payload, id, queuedAt)) };
}

/** Builds an outbox INSERT guarded by a fixed caller-owned database predicate. */
export function prepareQueueEmailStatementWhen(
  db: DatabaseLike,
  payload: QueueEmailPayload,
  condition: { sql: string; bindings: unknown[] },
  queuedAt = nowIso(),
): { id: string; statement: StatementLike } {
  const id = resolveOutboxId(payload);
  const values = buildEmailOutboxValues(payload, id, queuedAt);
  return {
    id,
    statement: db
      .prepare(
        `INSERT INTO email_outbox (${EMAIL_OUTBOX_COLUMNS})
         SELECT ${EMAIL_OUTBOX_VALUE_EXPRESSIONS}
         WHERE EXISTS (${condition.sql})
         ${EMAIL_OUTBOX_CONFLICT_SQL}`,
      )
      .bind(...values, ...condition.bindings),
  };
}

export interface BulkEmailQueueRow {
  /** Stable database id required together with idempotencyKey. */
  outboxId?: string;
  /** Stable domain-operation key for exactly-once durable enqueueing. */
  idempotencyKey?: string;
  eventId?: string | null;
  recipientEmail: string;
  recipientUserId?: string | null;
  templateKey: string;
  /** The subject when the template has none; null leaves it to the template. */
  subject: string | null;
  data: Record<string, unknown>;
  attachments?: QueuedEmailAttachment[];
  /** A calendar invitation delivered with the message, as the single-row queue takes it. */
  calendar?: CalendarPayload;
  /** The Return-Path for bounces and, for a calendar invite, the organizer replies go to. */
  bounceAddress?: string;
  capabilityLinkValues?: unknown[];
  messageType: EmailMessageType;
  /** Only insert this outbox row if the same D1 batch inserted this invite. */
  requiredInviteId?: string;
  /** Only insert while this immutable vote-notification obligation still exists. */
  requiredVoteNotification?: {
    voteId: string;
    round: number;
    memberId: string;
    representativeUserId: string;
  };
}

export interface PreparedBulkEmailQueueRow {
  id: string;
  statement: StatementLike;
}

export interface PreparedBulkEmailQueueChunk {
  ids: string[];
  statement: StatementLike;
}

interface SerializedBulkEmailQueueRow {
  id: string;
  eventId: string | null;
  templateKey: string;
  recipientUserId: string | null;
  recipientEmail: string;
  subject: string | null;
  payloadJson: string;
  messageType: EmailMessageType;
  sendAfter: string;
  queuedAt: string;
  requiredInviteId: string | null;
  requiredVoteId: string | null;
  requiredVoteRound: number | null;
  requiredVoteMemberId: string | null;
  requiredVoteRepresentativeUserId: string | null;
  idempotencyKey: string | null;
}

export function serializeBulkEmailQueueRow(row: BulkEmailQueueRow, queuedAt: string): SerializedBulkEmailQueueRow {
  // The same reserved keys the single-row queue writes, so the sender reads
  // one payload shape whichever way the row was queued.
  const data: Record<string, unknown> = { ...row.data };
  if (row.attachments?.length) data.__attachments = row.attachments;
  if (row.calendar) data.__calendarInvite = row.calendar;
  if (row.bounceAddress) data.__bounceAddress = row.bounceAddress;
  return {
    id: resolveOutboxId(row),
    eventId: row.eventId ?? null,
    templateKey: row.templateKey,
    recipientUserId: row.recipientUserId ?? null,
    recipientEmail: row.recipientEmail,
    subject: row.subject,
    payloadJson: stringifyJson(
      authorizeQueuedCapabilityLinks(data, row.capabilityLinkValues ?? [], { recipientEmail: row.recipientEmail }),
    ),
    messageType: row.messageType,
    sendAfter: queuedAt,
    queuedAt,
    requiredInviteId: row.requiredInviteId ?? null,
    requiredVoteId: row.requiredVoteNotification?.voteId ?? null,
    requiredVoteRound: row.requiredVoteNotification?.round ?? null,
    requiredVoteMemberId: row.requiredVoteNotification?.memberId ?? null,
    requiredVoteRepresentativeUserId: row.requiredVoteNotification?.representativeUserId ?? null,
    idempotencyKey: row.idempotencyKey ?? null,
  };
}

/**
 * Prepares D1-efficient multi-row outbox inserts. Each returned statement
 * inserts a bounded JSON chunk instead of consuming one D1 query per email.
 */
export function prepareBulkQueueEmailChunkStatements(
  db: DatabaseLike,
  rows: BulkEmailQueueRow[],
  queuedAt = nowIso(),
  condition?: { sql: string; bindings: unknown[] },
): PreparedBulkEmailQueueChunk[] {
  const serializedRows = rows.map((row) => serializeBulkEmailQueueRow(row, queuedAt));
  return chunkJsonRows(serializedRows).map((chunk) => ({
    ids: chunk.rows.map((row) => row.id),
    statement: db
      .prepare(
        condition
          ? BULK_EMAIL_OUTBOX_INSERT_SQL.replace(
              EMAIL_OUTBOX_CONFLICT_SQL,
              `AND EXISTS (${condition.sql}) ${EMAIL_OUTBOX_CONFLICT_SQL}`,
            )
          : BULK_EMAIL_OUTBOX_INSERT_SQL,
      )
      .bind(chunk.json, ...(condition?.bindings ?? [])),
  }));
}

export function prepareBulkQueueEmailStatements(
  db: DatabaseLike,
  rows: BulkEmailQueueRow[],
  queuedAt = nowIso(),
): PreparedBulkEmailQueueRow[] {
  return rows.map((row) => {
    const id = resolveOutboxId(row);
    return {
      id,
      statement: db.prepare(EMAIL_OUTBOX_INSERT_SQL).bind(
        id,
        row.eventId,
        row.templateKey,
        row.recipientUserId ?? null,
        row.recipientEmail,
        row.subject,
        stringifyJson(
          authorizeQueuedCapabilityLinks(row.data, row.capabilityLinkValues ?? [], {
            recipientEmail: row.recipientEmail,
          }),
        ),
        row.messageType,
        queuedAt,
        queuedAt,
        queuedAt,
        row.idempotencyKey ?? null,
      ),
    };
  });
}

export type InviteEmailQueueRow = Omit<BulkEmailQueueRow, "messageType">;

export function prepareBulkQueueInviteEmailStatements(
  db: DatabaseLike,
  rows: InviteEmailQueueRow[],
  queuedAt = nowIso(),
): StatementLike[] {
  return prepareBulkQueueEmailStatements(
    db,
    rows.map((row) => ({ ...row, messageType: "transactional" as const })),
    queuedAt,
  ).map((row) => row.statement);
}

export function prepareBulkQueueInviteEmailChunkStatements(
  db: DatabaseLike,
  rows: InviteEmailQueueRow[],
  queuedAt = nowIso(),
): PreparedBulkEmailQueueChunk[] {
  return prepareBulkQueueEmailChunkStatements(
    db,
    rows.map((row) => ({ ...row, messageType: "transactional" as const })),
    queuedAt,
  );
}

export async function bulkQueueInviteEmails(db: DatabaseLike, rows: InviteEmailQueueRow[]): Promise<void> {
  const statements = prepareBulkQueueInviteEmailChunkStatements(db, rows).map((chunk) => chunk.statement);
  if (statements.length > 0) await db.batch(statements);
}

/** Queue a notice from a trusted bounded projection; capability mail uses the authorized payload builder instead. */
export function prepareQueueNoticeFromSelection(
  db: DatabaseLike,
  input: { outboxId: string; templateKey: string; idempotencyKey: string; at: string },
  source: { sql: string; bindings: unknown[] },
): StatementLike {
  return db
    .prepare(`INSERT INTO email_outbox (${EMAIL_OUTBOX_COLUMNS})
    SELECT ?,NULL,?,NULL,notice.recipient_user_id,notice.recipient_email,notice.subject,notice.payload_json,
      'transactional','sendgrid',NULL,'queued',0,?,NULL,?,?,NULL,?
    FROM (${source.sql}) notice WHERE 1 ${EMAIL_OUTBOX_CONFLICT_SQL}`)
    .bind(input.outboxId, input.templateKey, input.at, input.at, input.at, input.idempotencyKey, ...source.bindings);
}
