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
}

/**
 * Who took part in the room, per session and person. A location's chat dates
 * each message, and a reaction to it, by the session it was sent during; what
 * a session's room holds, its own chat included, belongs to its session. A
 * room that holds nothing, or was erased, reports no one.
 */
export function readLiveRoomActivity(sql: LiveRoomSql, occurrenceId: string | null): LiveRoomActivityRow[] {
  if (!sql.holdsData()) return [];
  return sql.rows<LiveRoomActivityRow>(
    `SELECT occurrence_id, user_id, SUM(chat) AS chat_messages, SUM(reaction) AS chat_reactions,
       SUM(question) AS questions, SUM(vote) AS question_votes, SUM(ballot) AS poll_answers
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
}
