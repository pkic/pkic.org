import { createPortal } from "preact/compat";
import { useEffect, useRef, useState } from "preact/hooks";
import { liveRatingPhase } from "../../shared/live-session-rating";
import type { LiveRating, LiveRatingScore } from "../../shared/schemas/live-session-rating";
import { LiveRatingDialog } from "./LiveRatingDialog";
import { useLiveParticipation } from "./LiveParticipationAlert";
import { useLiveRatingPhase, type RatedSession } from "./useLiveRating";
import { useLiveRoom, type LiveRoomConnection } from "./useLiveRoom";
import type { LiveSocketFactory } from "./useLiveSocket";

/** The sessions this page already asked about: someone who said "Not now" is not asked again. */
const asked = new Set<string>();

/** How often a prompt looks whether the person is free, while it waits for them. */
const FREE_CHECK_MS = 1000;

/** Someone in another dialog or halfway through a message is not interrupted; reading a session's details is no hurdle. */
function busy(): boolean {
  if (document.querySelector("dialog[open]:not(.session-modal)")) return true;
  const focused = document.activeElement;
  return (focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement) && focused.value.trim() !== "";
}

interface Followed {
  session: RatedSession;
  /** Where the page followed it; a person who goes to another place themselves is not asked about the one they left. */
  place: string;
  rating: LiveRating | null;
  blocked: boolean;
  /** The page was on it while it ran, rather than opened after it ended. */
  attended: boolean;
}

/** Whether the page went on to another session because this one was over. */
function over({ session, rating }: Followed): boolean {
  if (!rating || rating.mode === "off") return false;
  // The studio had it loaded: going on means the studio did, even if the page was offline when the room said so.
  return rating.onProgram || liveRatingPhase(Date.now(), session, rating) === "ended";
}

/**
 * The session to ask about: the one this page was on as it ended, when its viewer has not rated it. It holds on to
 * the last session it was on, since the page has usually moved to the next one by then.
 */
function useEndedSession(room: LiveRoomConnection, place: string) {
  const [followed, follow] = useState<Followed | null>(null);
  const last = useRef(followed);
  last.current = followed;
  const [ended, end] = useState<RatedSession | null>(null);
  const state = room.state;
  const blocked = useLiveParticipation(state?.viewer.participation) !== null;
  const session = state?.session;
  const rating = state?.rating ?? null;
  const ask = ({ session, rating, attended, blocked }: Followed) => {
    if (!attended || blocked || rating?.myScore !== null || asked.has(session.id)) return;
    asked.add(session.id);
    end(session);
  };
  useEffect(() => {
    if (!session) return;
    const { occurrenceId: id, title, startAt, endAt } = session;
    const before = last.current;
    const same = before?.session.id === id;
    // The next session can be here before this page's clock reaches the end of the last one.
    if (before && !same && before.place === place && over(before)) ask(before);
    follow({
      session: { id, title, startAt, endAt },
      place,
      rating,
      blocked,
      attended: same && before.attended,
    });
  }, [session, rating, blocked, place]);
  const phase = useLiveRatingPhase(followed?.session ?? null, followed?.rating ?? null);
  useEffect(() => {
    if (!followed || followed.place !== place) return;
    if (phase === "ended") ask(followed);
    else if (
      !followed.attended &&
      (phase === "waiting" || phase === "open") &&
      Date.now() >= Date.parse(followed.session.startAt)
    )
      follow({ ...followed, attended: true });
  }, [followed, phase, place]);
  return { session: ended, done: () => end(null) };
}

/**
 * The pop-up itself. It joins the rated session's room only when the person gives their stars, so a session's end
 * does not bring everyone back to a room they just left, and it stays joined until the stars have arrived.
 */
function EndedSessionDialog({
  slug,
  session,
  location,
  createSocket,
  onDone,
}: {
  slug: string;
  session: RatedSession;
  location?: string;
  createSocket?: LiveSocketFactory;
  onDone: () => void;
}) {
  const [free, setFree] = useState(() => !busy());
  const [closed, setClosed] = useState(false);
  const [score, setScore] = useState<LiveRatingScore | null>(null);
  const room = useLiveRoom({ slug, occurrenceId: session.id, enabled: score !== null, createSocket });
  useEffect(() => {
    if (free) return;
    const timer = setInterval(() => setFree(!busy()), FREE_CHECK_MS);
    return () => clearInterval(timer);
  }, [free]);
  const { send } = room;
  const live = room.status === "live";
  useEffect(() => {
    if (live && score !== null) send({ type: "rating.give", score });
  }, [live, score, send]);
  const arrived = score === null || room.state?.rating?.myScore === score;
  const refused = room.admissionRefusal !== null || Boolean(room.state?.refusal);
  const settled = arrived || refused;
  useEffect(() => {
    if (closed && settled) onDone();
  }, [closed, settled, onDone]);
  if (!free || closed) return null;
  return createPortal(
    // Out of the page, which may be hidden, but still in the design system.
    <div class="pk">
      <LiveRatingDialog
        title={session.title}
        location={location}
        score={score}
        onScore={setScore}
        room={room}
        status={
          arrived
            ? undefined
            : refused
              ? (room.state?.refusal?.message ?? "This session can’t be rated now.")
              : room.status === "offline"
                ? "We’re reconnecting. Your rating is sent as soon as you’re back online."
                : undefined
        }
        onClose={() => setClosed(true)}
      />
    </div>,
    document.body,
  );
}

/**
 * Asks everyone who was on a session as it ended for their rating, once, if they have not given it. `room` is the
 * page's own connection, which may already be on the next session.
 */
export function LiveRatingPrompt({
  slug,
  room,
  place = "",
  location,
  createSocket,
}: {
  slug: string;
  room: LiveRoomConnection;
  /** Which of several places the page follows, such as a virtual room's location. */
  place?: string;
  location?: string;
  createSocket?: LiveSocketFactory;
}) {
  const { session, done } = useEndedSession(room, place);
  return session ? (
    <EndedSessionDialog
      key={session.id}
      slug={slug}
      session={session}
      location={location}
      createSocket={createSocket}
      onDone={done}
    />
  ) : null;
}
