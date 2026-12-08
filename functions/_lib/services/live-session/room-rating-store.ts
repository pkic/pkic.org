import {
  LIVE_RATING_SCORES,
  type LiveRatingMode,
  type LiveRatingTiming,
} from "../../../../assets/shared/live-session-rating";
import {
  liveRatingModeSchema,
  type LiveRating,
  type LiveRatingScore,
} from "../../../../assets/shared/schemas/live-session-rating";
import type { LiveRoomSql } from "./room-sql";

/** What one person gave; null when they have not rated. */
export interface LiveRatingGiven {
  score: LiveRatingScore;
  feedbackSent: boolean;
}

/** What someone wrote about the session, with their stars and without who they are. */
export interface LiveRatingFeedbackRow {
  score: LiveRatingScore;
  answers_json: string;
}

/** What the event's ratings download reads from a room. */
export interface LiveRoomRatings {
  scores: NonNullable<LiveRating["results"]>["scores"];
  feedback: LiveRatingFeedbackRow[];
}

/**
 * A session's rating in its room: each person's stars, what they wrote, the count per number of stars, and what
 * decides when it is open. The counts alone are copied to D1.
 */
export class LiveRatingStore {
  constructor(private readonly sql: LiveRoomSql) {}

  timing(): LiveRatingTiming {
    const saved = new Map(
      this.sql
        .rows<{ name: string; value_json: string }>(
          "SELECT name, value_json FROM room_controls WHERE name LIKE 'rating:%'",
        )
        .map((row) => [row.name, JSON.parse(row.value_json) as unknown]),
    );
    const leftAt = saved.get("rating:leftAt");
    return {
      mode: liveRatingModeSchema.catch("scheduled").parse(saved.get("rating:mode")),
      onProgram: this.programRooms(saved.get("rating:programRooms")).length > 0,
      leftAt: typeof leftAt === "string" ? leftAt : null,
    };
  }

  saveMode(mode: LiveRatingMode): void {
    this.save("rating:mode", mode);
  }

  /** The physical rooms whose studio has this session loaded: one held in several runs until the last moves on. */
  private programRooms(saved: unknown): string[] {
    return Array.isArray(saved) ? (saved as string[]) : [];
  }

  /** A room's studio loaded this session, or moved on from it, at `at`. */
  saveStudio(roomId: string, loaded: boolean, at: string): void {
    const [row] = this.sql.rows<{ value_json: string }>(
      "SELECT value_json FROM room_controls WHERE name = 'rating:programRooms'",
    );
    const others = this.programRooms(row && JSON.parse(row.value_json)).filter((id) => id !== roomId);
    const rooms = loaded ? [...others, roomId] : others;
    this.save("rating:programRooms", rooms);
    this.save("rating:leftAt", rooms.length ? null : at);
  }

  private save(name: string, value: unknown): void {
    this.sql.exec(
      "INSERT INTO room_controls(name, value_json) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value_json = excluded.value_json",
      name,
      JSON.stringify(value),
    );
  }

  given(userId: string): LiveRatingGiven | null {
    return this.givenBy(userId).get(userId) ?? null;
  }

  /** Everyone's rating by person, or one person's. */
  givenBy(userId?: string): Map<string, LiveRatingGiven> {
    const rows = this.sql.rows<{ user_id: string; score: LiveRatingScore; feedback: number }>(
      `SELECT r.user_id, r.score, f.user_id IS NOT NULL AS feedback
       FROM session_ratings r LEFT JOIN session_rating_feedback f ON f.user_id = r.user_id
       ${userId === undefined ? "" : "WHERE r.user_id = ?"}`,
      ...(userId === undefined ? [] : [userId]),
    );
    return new Map(rows.map((row) => [row.user_id, { score: row.score, feedbackSent: row.feedback === 1 }]));
  }

  /** One rating per person: the latest stars count. The same stars again change nothing. */
  give(userId: string, score: LiveRatingScore, at: string): void {
    if (this.given(userId)?.score === score) return;
    this.sql.atomically(() => {
      this.sql.exec(
        `INSERT INTO session_ratings(user_id, score, rated_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET score = excluded.score, rated_at = excluded.rated_at`,
        userId,
        score,
        at,
      );
      this.recount();
    });
  }

  saveFeedback(userId: string, answers: Record<string, unknown>, at: string): void {
    this.sql.exec(
      `INSERT INTO session_rating_feedback(user_id, answers_json, sent_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET answers_json = excluded.answers_json, sent_at = excluded.sent_at`,
      userId,
      JSON.stringify(answers),
      at,
    );
  }

  /** Counts again, and marks only the numbers of stars whose count moved for the next copy. */
  private recount(): void {
    const counted = new Map(
      this.sql
        .rows<{ score: number; votes: number }>("SELECT score, COUNT(*) AS votes FROM session_ratings GROUP BY score")
        .map((row) => [row.score, row.votes]),
    );
    for (const { score, votes } of this.tallies()) {
      const now = counted.get(score) ?? 0;
      if (now === votes) continue;
      this.sql.exec(
        `INSERT INTO session_rating_tallies(score, votes, change_seq) VALUES (?, ?, ?)
         ON CONFLICT(score) DO UPDATE SET votes = excluded.votes, change_seq = excluded.change_seq`,
        score,
        now,
        this.sql.nextChange(),
      );
    }
  }

  private tallies(): Array<{ score: LiveRatingScore; votes: number }> {
    const votes = new Map(
      this.sql
        .rows<{ score: number; votes: number }>("SELECT score, votes FROM session_rating_tallies")
        .map((row) => [row.score, row.votes]),
    );
    return LIVE_RATING_SCORES.map((score) => ({ score, votes: votes.get(score) ?? 0 }));
  }

  results(): NonNullable<LiveRating["results"]> {
    return { scores: this.tallies() };
  }

  /** Who wrote something, so an anonymized author's words leave the room as soon as it learns of it. */
  feedbackAuthors(): string[] {
    return this.sql.rows<{ user_id: string }>("SELECT user_id FROM session_rating_feedback").map((row) => row.user_id);
  }

  /** Everything written, in an order that does not follow who wrote when. */
  feedback(): LiveRatingFeedbackRow[] {
    return this.sql.rows<LiveRatingFeedbackRow>(
      `SELECT r.score, f.answers_json FROM session_rating_feedback f JOIN session_ratings r ON r.user_id = f.user_id
       ORDER BY r.score DESC, f.answers_json`,
    );
  }

  /** Erases a person's stars and words; whether there was anything to erase. */
  forget(userId: string): boolean {
    if (!this.given(userId)) return false;
    this.sql.atomically(() => {
      this.sql.exec("DELETE FROM session_rating_feedback WHERE user_id = ?", userId);
      this.sql.exec("DELETE FROM session_ratings WHERE user_id = ?", userId);
      this.recount();
    });
    return true;
  }
}
