import type { LiveRoomSql } from "./room-sql";

/** What one person did in one session's live room, as counts; never what they wrote or chose. */
export interface LiveRoomActivityRow {
  /** The session it happened during; null for chat sent between sessions. */
  occurrence_id: string | null;
  user_id: string;
  chat_messages: number;
  chat_reactions: number;
  questions: number;
  question_votes: number;
  poll_answers: number;
  /** 1 when they rated the session, whatever stars they gave. */
  session_ratings: number;
}

/**
 * Who took part in the room, per session and person. A location's chat dates
 * each message, and a reaction to it, by the session it was sent during; what
 * a session's room holds, its own chat included, belongs to its session. The
 * room checks it still holds data first, so a read never recreates its tables.
 */
export function readLiveRoomActivity(sql: LiveRoomSql, occurrenceId: string | null): LiveRoomActivityRow[] {
  const activity = sql.rows<LiveRoomActivityRow>(
    `SELECT occurrence_id, user_id, SUM(chat) AS chat_messages, SUM(reaction) AS chat_reactions,
       SUM(question) AS questions, SUM(vote) AS question_votes, SUM(ballot) AS poll_answers, 0 AS session_ratings
     FROM (
       SELECT COALESCE(s.occurrence_id, ?) AS occurrence_id, c.author_user_id AS user_id, 1 AS chat, 0 AS reaction, 0 AS question, 0 AS vote, 0 AS ballot
         FROM room_chat c LEFT JOIN room_chat_sessions s ON s.message_id = c.id
       UNION ALL SELECT COALESCE(s.occurrence_id, ?), r.user_id, 0, 1, 0, 0, 0
         FROM room_chat_reactions r LEFT JOIN room_chat_sessions s ON s.message_id = r.message_id
       UNION ALL SELECT ?, author_user_id, 0, 0, 1, 0, 0 FROM questions
       UNION ALL SELECT ?, user_id, 0, 0, 0, 1, 0 FROM question_votes
       UNION ALL SELECT ?, user_id, 0, 0, 0, 0, 1 FROM session_poll_ballots
     )
     GROUP BY occurrence_id, user_id`,
    ...Array<string | null>(5).fill(occurrenceId),
  );
  // Read apart: the room's SQLite refuses a longer UNION.
  const ratings = sql.rows<LiveRoomActivityRow>(
    `SELECT ? AS occurrence_id, user_id, 0 AS chat_messages, 0 AS chat_reactions, 0 AS questions, 0 AS question_votes,
       0 AS poll_answers, 1 AS session_ratings
     FROM session_ratings`,
    occurrenceId,
  );
  return [...activity, ...ratings];
}

/** Every place a person leaves something that forgetting them removes, their photo, limits and blocks included. */
const PEOPLE = [
  ["room_chat", "author_user_id"],
  ["room_operator_chat", "author_user_id"],
  ["room_chat_reactions", "user_id"],
  ["room_chat_reports", "user_id"],
  ["room_chat_kept_reports", "user_id"],
  ["room_chat_limits", "user_id"],
  ["room_chat_session_senders", "user_id"],
  ["room_people", "user_id"],
  ["questions", "author_user_id"],
  ["question_votes", "user_id"],
  ["question_write_times", "user_id"],
  ["prepared_questions", "created_by_user_id"],
  ["question_answers", "author_user_id"],
  ["question_answer_votes", "user_id"],
  ["session_poll_ballots", "user_id"],
  ["session_ratings", "user_id"],
  ["session_rating_feedback", "user_id"],
  ["room_participation_blocks", "user_id"],
  ["room_event_blocks", "user_id"],
] as const;

/** Everyone the room holds something of. One read per table: the room's SQLite refuses a UNION this long. */
export function liveRoomPeople(sql: LiveRoomSql): string[] {
  const people = PEOPLE.flatMap(([table, column]) =>
    sql.rows<{ user_id: string }>(`SELECT DISTINCT ${column} AS user_id FROM ${table}`),
  );
  return [...new Set(people.map((row) => row.user_id))];
}
