import { liveModerationReasonLabel, type LiveModerationReason } from "../../../../assets/shared/live-moderation-policy";
import type { LiveQuestionStatus } from "../../../../assets/shared/live-session-policy";
import {
  LIVE_QUESTIONS_MAX_BYTES,
  LIVE_QUESTIONS_MAX_ROWS,
} from "../../../../assets/shared/schemas/event-live-questions";
import { boundedCsvWriter } from "../../csv";
import { all } from "../../db/queries";
import { AppError } from "../../errors";
import type { AuthAdmin, DatabaseLike } from "../../types";
import { nowIso } from "../../utils/time";
import { prepareScopedAuditLog } from "../audit";
import { personDisplayNameSql, personNameSql } from "../people/person-name-sql";

interface ExportRow {
  kind: "question" | "answer";
  question_id: string;
  session: string | null;
  start_at: string | null;
  room: string | null;
  written_at: string;
  author: string;
  body: string;
  display_text: string | null;
  status: LiveQuestionStatus | "shown" | "accepted";
  votes: number;
  answered_at: string | null;
  addressed_to: string | null;
  prepared: number;
  removed_reason: LiveModerationReason | null;
}

const STATUS_LABELS: Record<ExportRow["status"], string> = {
  pending: "Waiting for approval",
  approved: "Approved",
  answered: "Answered",
  hidden: "Hidden",
  shown: "Shown",
  accepted: "Accepted",
};

/**
 * Every question of the event's live sessions with the answers written under
 * it, one CSV row each, by session and time in UTC. It reads the durable copy
 * in D1, so it stays complete after the rooms erase their storage. Whoever
 * asked anonymously stays unnamed, also where they answer their own question;
 * an anonymized person's words are already gone from the copy and their rows
 * are left out.
 */
export async function exportEventLiveQuestions(db: DatabaseLike, actor: AuthAdmin, eventId: string): Promise<string> {
  const rows = await all<ExportRow>(
    db,
    `WITH entries AS (
       SELECT 'question' AS kind, q.id AS question_id, q.id, q.occurrence_id, q.asked_at, q.asked_at AS written_at,
         q.author_user_id, q.anonymous AS unnamed, q.body, q.display_text, q.status, q.vote_count AS votes,
         q.answered_at, q.addressed_to_user_id, q.prepared, q.removed_reason
       FROM event_session_questions q WHERE q.event_id = ?1 AND q.redacted_at IS NULL
       UNION ALL
       SELECT 'answer', q.id, a.id, q.occurrence_id, q.asked_at, a.created_at,
         a.author_user_id, q.anonymous = 1 AND a.author_user_id = q.author_user_id, a.body, NULL,
         CASE WHEN a.hidden_at IS NOT NULL THEN 'hidden' WHEN a.accepted_at IS NOT NULL THEN 'accepted' ELSE 'shown' END,
         a.vote_count, NULL, NULL, 0, a.removed_reason
       FROM event_session_question_answers a JOIN event_session_questions q ON q.id = a.question_id
       WHERE a.event_id = ?1 AND a.redacted_at IS NULL AND q.redacted_at IS NULL
     )
     SELECT entry.kind, entry.question_id, session.title AS session, session.start_at, room.name AS room,
       entry.written_at, CASE WHEN entry.unnamed THEN 'Anonymous' ELSE ${personDisplayNameSql("author", "Attendee")} END AS author,
       entry.body, entry.display_text, entry.status, entry.votes, entry.answered_at,
       ${personNameSql("addressee")} AS addressed_to, entry.prepared, entry.removed_reason
     FROM entries entry
     LEFT JOIN event_agenda_occurrences session ON session.id = entry.occurrence_id
     LEFT JOIN event_agenda_rooms room ON room.id = session.room_id
     LEFT JOIN users author ON author.id = entry.author_user_id
     LEFT JOIN users addressee ON addressee.id = entry.addressed_to_user_id
     ORDER BY session.start_at, entry.occurrence_id, entry.asked_at, entry.question_id,
       entry.kind = 'answer', entry.written_at, entry.id
     LIMIT ?2`,
    [eventId, LIVE_QUESTIONS_MAX_ROWS + 1],
  );
  if (rows.length > LIVE_QUESTIONS_MAX_ROWS)
    throw new AppError(413, "LIVE_QUESTIONS_TOO_MANY", "This event has too many questions for one download.");
  const csv = boundedCsvWriter(LIVE_QUESTIONS_MAX_BYTES);
  csv.push([
    "Session",
    "Session start (UTC)",
    "Room",
    "Type",
    "Question ID",
    "Written (UTC)",
    "Author",
    "Text",
    "Text shown instead",
    "Status",
    "Votes",
    "Answered (UTC)",
    "Asked to",
    "Prepared by organizers",
    "Removal reason",
  ]);
  for (const row of rows)
    csv.push([
      row.session ?? "",
      row.start_at ?? "",
      row.room ?? "",
      row.kind === "question" ? "Question" : "Answer",
      row.question_id,
      row.written_at,
      row.author,
      row.body,
      row.display_text ?? "",
      STATUS_LABELS[row.status],
      String(row.votes),
      row.answered_at ?? "",
      row.addressed_to ?? "",
      row.prepared ? "Yes" : "",
      row.removed_reason ? liveModerationReasonLabel(row.removed_reason) : "",
    ]);
  await db.batch([
    prepareScopedAuditLog(
      db,
      { type: "event", id: eventId },
      "user",
      actor.id,
      "live_session.questions.exported",
      "event",
      eventId,
      { rows: rows.length },
      nowIso(),
    ),
  ]);
  return csv.toString();
}
