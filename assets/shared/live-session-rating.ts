/**
 * Product policy for a session's rating: every live session asks its audience for one to five stars without an
 * operator preparing it. The room enforces these times and each browser works them out for itself, so a rating
 * opens, ends and closes on the minute without the room waking to say so.
 */
import type { ContractFormField } from "./schemas/form-answer-contract";

/** The stars a person can give, lowest first. */
export const LIVE_RATING_SCORES = [1, 2, 3, 4, 5] as const;

/** On schedule, opened early by an operator, or not asked for this session. */
export const LIVE_RATING_MODES = ["scheduled", "open", "off"] as const;
export type LiveRatingMode = (typeof LIVE_RATING_MODES)[number];

const MINUTE = 60_000;

export const LIVE_RATING_POLICY = {
  /** People can rate from this long before the scheduled end… */
  opensBeforeEndMinutes: 5,
  /** …until this long after the session really ended. */
  closesAfterEndHours: 24,
  /**
   * A session still loaded in the studio runs over: it has not ended until the studio moves on, or until this
   * long after its scheduled end when the studio was left on it.
   */
  studioOverrunMinutes: 15,
  feedbackMaxLength: 1000,
} as const;

/** What the follow-up asks once someone rated: form questions, answered and judged as any form's are. */
export const LIVE_RATING_FEEDBACK_FIELDS = [
  {
    key: "worked_well",
    label: "What worked well?",
    fieldType: "textarea",
    required: false,
    validation: { maxLength: LIVE_RATING_POLICY.feedbackMaxLength },
  },
  {
    key: "could_be_better",
    label: "What could be better?",
    fieldType: "textarea",
    required: false,
    validation: { maxLength: LIVE_RATING_POLICY.feedbackMaxLength },
  },
] as const satisfies readonly ContractFormField[];

/** What decides a rating's times besides the agenda: the operators' choice and where the studio is. */
export interface LiveRatingTiming {
  mode: LiveRatingMode;
  /** The studio has this session loaded now. */
  onProgram: boolean;
  /** When the studio last moved on from this session. */
  leftAt: string | null;
}

/** When the session really ended, or will as far as is known now, as epoch milliseconds. */
export function liveRatingEndsAt(session: { startAt: string; endAt: string }, timing: LiveRatingTiming): number {
  const scheduled = Date.parse(session.endAt);
  if (timing.onProgram) return scheduled + LIVE_RATING_POLICY.studioOverrunMinutes * MINUTE;
  // A studio that left before the start was rehearsing.
  const left = timing.leftAt ? Date.parse(timing.leftAt) : -Infinity;
  return left >= Date.parse(session.startAt) ? left : scheduled;
}

/**
 * Where a session's rating is at `now`: not open yet, open while the session runs, open after it ended, over, or
 * not asked at all.
 */
export type LiveRatingPhase = "waiting" | "open" | "ended" | "closed" | "off";

/** The instants at which a rating's phase changes by itself, as epoch milliseconds. */
export function liveRatingTimes(session: { startAt: string; endAt: string }, timing: LiveRatingTiming) {
  const endsAt = liveRatingEndsAt(session, timing);
  const opensAt = Date.parse(session.endAt) - LIVE_RATING_POLICY.opensBeforeEndMinutes * MINUTE;
  return {
    opensAt: Math.min(opensAt, endsAt),
    endsAt,
    closesAt: endsAt + LIVE_RATING_POLICY.closesAfterEndHours * 60 * MINUTE,
  };
}

export function liveRatingPhase(
  now: number,
  session: { startAt: string; endAt: string },
  timing: LiveRatingTiming,
): LiveRatingPhase {
  if (timing.mode === "off") return "off";
  const { opensAt, endsAt, closesAt } = liveRatingTimes(session, timing);
  if (now > closesAt) return "closed";
  if (now >= endsAt) return "ended";
  return timing.mode === "open" || now >= opensAt ? "open" : "waiting";
}

/** Whether the room takes a rating in this phase. */
export function liveRatingTakesScores(phase: LiveRatingPhase): boolean {
  return phase === "open" || phase === "ended";
}

/** The ratings given and their average to one decimal; no average before the first. */
export function liveRatingSummary(scores: readonly { score: number; votes: number }[]): {
  ratings: number;
  average: number | null;
} {
  const ratings = scores.reduce((sum, entry) => sum + entry.votes, 0);
  const stars = scores.reduce((sum, entry) => sum + entry.score * entry.votes, 0);
  return { ratings, average: ratings ? Math.round((stars / ratings) * 10) / 10 : null };
}
