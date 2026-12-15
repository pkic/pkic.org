import { LIVE_RATING_POLICY } from "../../shared/live-session-rating";
import { LiveRatingAlone } from "./LiveRatingCard";
import { LiveRatingTellingHost } from "./LiveRatingPrompt";
import { useLiveRoom } from "./useLiveRoom";
import { useLiveWindow, useMinuteClock } from "./useLiveWindow";
import type { SessionInteractionProps } from "./SessionInteractionWindow";

type Props = Pick<SessionInteractionProps, "slug" | "occurrenceId" | "startAt" | "endAt" | "createSocket">;

function SessionRatingRoom({ slug, occurrenceId, createSocket }: Props) {
  return (
    <>
      <LiveRatingAlone room={useLiveRoom({ slug, occurrenceId, createSocket })} />
      <LiveRatingTellingHost slug={slug} createSocket={createSocket} />
    </>
  );
}

/**
 * A session's rating in its details once its questions have closed, for a day after it ended. Until then the rating
 * is in the questions, on their connection.
 */
export function SessionRating(props: Props) {
  const asking = useLiveWindow(props.startAt, props.endAt, "questions");
  const now = useMinuteClock();
  const closesAt = Date.parse(props.endAt) + LIVE_RATING_POLICY.closesAfterEndHours * 60 * 60_000;
  return asking || now > closesAt ? null : <SessionRatingRoom {...props} />;
}
