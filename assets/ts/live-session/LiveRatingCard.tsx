import { LIVE_RATING_SCORES, liveRatingTakesScores } from "../../shared/live-session-rating";
import type { LiveRatingScore } from "../../shared/schemas/live-session-rating";
import { Button } from "../ui/Button";
import { IconStar } from "../ui/MediaIcons";
import { StarRating } from "../ui/StarRating";
import { liveRatingTelling } from "./live-rating-telling";
import { useLiveParticipation } from "./LiveParticipationAlert";
import type { LiveRoomConnection } from "./useLiveRoom";
import { useLiveRatingPhase } from "./useLiveRating";
import "./LivePollOverlay.css";
import "./LiveRating.css";
import "./SessionQuestions.css";

/** Whether the room asks this viewer to rate its session now. */
export function useLiveRatingAsked(room: LiveRoomConnection): boolean {
  const state = room.state;
  const phase = useLiveRatingPhase(state?.session ?? null, state?.rating ?? null);
  const restriction = useLiveParticipation(state?.viewer.participation);
  return phase !== null && Boolean(state?.rating?.asked) && liveRatingTakesScores(phase) && !restriction;
}

/**
 * The session's rating, listed among the questions as one of them while it is open: one tap gives the stars, which
 * stay there to be changed, and then the person may say more.
 */
export function LiveRatingCard({ room }: { room: LiveRoomConnection }) {
  const rating = room.state?.rating;
  if (!room.state || !rating) return null;
  const { myScore, feedbackSent } = rating;
  const { occurrenceId: id, title, startAt, endAt } = room.state.session;
  const give = (score: LiveRatingScore) => room.send({ type: "rating.give", score });
  return (
    <>
      {/* Where a question has its votes, the rating has its mark. */}
      <span class="pk-live-question__vote pk-live-rating__mark" aria-hidden="true">
        <IconStar width="20" height="20" />
      </span>
      <div class="pk-live-question__body">
        <p class="pk-live-poll-card__kicker">{myScore === null ? "Rate this session" : "Your rating"}</p>
        <p role="status">
          {myScore === null
            ? "How would you rate this session?"
            : feedbackSent
              ? "Thanks for your feedback."
              : "Thanks for rating."}
        </p>
        <div class="pk-live-rating__answer">
          <div class="pk-live-rating__stars">
            <StarRating
              label="How would you rate this session?"
              scores={LIVE_RATING_SCORES}
              value={myScore}
              onChange={give}
              disabled={room.status !== "live"}
            />
          </div>
          {myScore !== null && !feedbackSent ? (
            <Button
              onClick={() => (liveRatingTelling.value = { session: { id, title, startAt, endAt }, score: myScore })}
            >
              Tell us more
            </Button>
          ) : null}
        </div>
      </div>
    </>
  );
}

/** The rating by itself, where the session no longer takes questions. */
export function LiveRatingAlone({ room }: { room: LiveRoomConnection }) {
  if (!useLiveRatingAsked(room)) return null;
  return (
    <>
      <ul class="pk-live-questions__list">
        <li class="pk-live-question" data-lead>
          <LiveRatingCard room={room} />
        </li>
      </ul>
      <p class="pk-live-questions__notice" role="status">
        {room.state?.refusal?.message ?? ""}
      </p>
    </>
  );
}
