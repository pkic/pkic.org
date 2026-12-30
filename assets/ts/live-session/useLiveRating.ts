import { useCallback } from "preact/hooks";
import { liveRatingPhase, liveRatingTimes, type LiveRatingPhase } from "../../shared/live-session-rating";
import type { LiveRating } from "../../shared/schemas/live-session-rating";
import { useBoundaryClock } from "../hooks/useBoundaryClock";

/** The scheduled session a rating is about, as the room or the agenda names it. */
export interface RatedSession {
  id: string;
  title: string;
  startAt: string;
  endAt: string;
}

/** Where a session's rating is now, read again only when it changes; null without a session or a rating. */
export function useLiveRatingPhase(
  session: { startAt: string; endAt: string } | null,
  rating: LiveRating | null,
): LiveRatingPhase | null {
  const startAt = session?.startAt;
  const endAt = session?.endAt;
  const now = useBoundaryClock(
    useCallback(
      (at: number) => {
        if (!startAt || !endAt || !rating || rating.mode === "off") return null;
        const { opensAt, endsAt, closesAt } = liveRatingTimes({ startAt, endAt }, rating);
        // The rating is open at its last instant and over just after it.
        const ahead = [Date.parse(startAt), opensAt, endsAt, closesAt + 1].filter((time) => time > at);
        return ahead.length ? Math.min(...ahead) : null;
      },
      [startAt, endAt, rating],
    ),
  );
  // A studio that just moved on ends the session between two boundaries, so the instant is read afresh.
  return session && rating ? liveRatingPhase(Math.max(now, Date.now()), session, rating) : null;
}
