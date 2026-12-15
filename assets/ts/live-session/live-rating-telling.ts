import { signal } from "@preact/signals";
import type { LiveRatingScore } from "../../shared/schemas/live-session-rating";
import type { RatedSession } from "./useLiveRating";

/** Someone saying more about the stars they gave. */
export interface LiveRatingTelling {
  session: RatedSession;
  score: LiveRatingScore;
  /** The host that shows it; the first to render it. */
  host?: symbol;
}

/**
 * Held outside the card that opens it: the page goes on to the next session, or the operators open a poll, and
 * the words being written stay.
 */
export const liveRatingTelling = signal<LiveRatingTelling | null>(null);
