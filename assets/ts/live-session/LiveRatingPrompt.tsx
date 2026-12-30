import { createPortal } from "preact/compat";
import { useEffect, useRef, useState } from "preact/hooks";
import type { LiveRating, LiveRatingScore } from "../../shared/schemas/live-session-rating";
import { liveRatingTelling } from "./live-rating-telling";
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

/** The studio has the next session: it moved on from this one, though the page may not have heard it say so. */
function movedOn(before: Followed, next: LiveRating | null): Followed {
  if (!before.rating?.onProgram || !next?.onProgram) return before;
  return { ...before, rating: { ...before.rating, onProgram: false, leftAt: new Date().toISOString() } };
}

/**
 * The session to ask about: one this page was on, once it ended, when its viewer has not rated it. The page has
 * often gone on to the next session by then, or goes on while the studio still runs over, so the one it left is
 * held until it ended too.
 */
function useEndedSession(room: LiveRoomConnection, place: string) {
  const [followed, follow] = useState<Followed | null>(null);
  const [left, leave] = useState<Followed | null>(null);
  const last = useRef(followed);
  last.current = followed;
  const [ended, end] = useState<RatedSession | null>(null);
  const state = room.state;
  const blocked = useLiveParticipation(state?.viewer.participation) !== null;
  const session = state?.session;
  const rating = state?.rating ?? null;
  const ask = ({ session, rating, attended, blocked }: Followed) => {
    if (!attended || blocked || !rating?.asked || rating.myScore !== null || asked.has(session.id)) return;
    asked.add(session.id);
    end(session);
  };
  useEffect(() => {
    if (!session) return;
    const { occurrenceId: id, title, startAt, endAt } = session;
    const before = last.current;
    const same = before?.session.id === id;
    leave((held) => {
      const previous = before && !same ? before : held;
      return previous && previous.place === place && previous.session.id !== id ? movedOn(previous, rating) : null;
    });
    follow({
      session: { id, title, startAt, endAt },
      // The page names the place someone goes to before that place's session is here.
      place: same ? before.place : place,
      rating,
      blocked,
      attended: same && before.attended,
    });
  }, [session, rating, blocked, place]);
  const phase = useLiveRatingPhase(followed?.session ?? null, followed?.rating ?? null);
  const started = followed !== null && Date.now() >= Date.parse(followed.session.startAt);
  useEffect(() => {
    if (!followed || followed.place !== place) return;
    if (phase === "ended") ask(followed);
    else if (!followed.attended && started && (phase === "waiting" || phase === "open"))
      follow({ ...followed, attended: true });
  }, [followed, phase, started, place]);
  const leftPhase = useLiveRatingPhase(left?.session ?? null, left?.rating ?? null);
  useEffect(() => {
    if (!left || leftPhase !== "ended") return;
    ask(left);
    leave(null);
  }, [left, leftPhase]);
  return {
    session: ended,
    /** The studio came back to it: it has not ended after all. */
    resumed: ended !== null && followed?.session.id === ended.id && (phase === "waiting" || phase === "open"),
    done: () => end(null),
    withdraw: () => {
      if (ended) asked.delete(ended.id);
      end(null);
    },
  };
}

/**
 * The dialog over its own connection to the rated session's room. It joins only when there is something to send, so
 * a session's end does not bring everyone back to a room they just left, and it keeps trying until the stars arrived.
 */
function SessionRatingDialog({
  slug,
  session,
  given = null,
  resumed = false,
  location,
  createSocket,
  onDone,
  onWithdraw,
}: {
  slug: string;
  session: RatedSession;
  /** The stars the person already gave, when they opened this to say more. */
  given?: LiveRatingScore | null;
  resumed?: boolean;
  location?: string;
  createSocket?: LiveSocketFactory;
  onDone: () => void;
  onWithdraw?: () => void;
}) {
  const telling = given !== null;
  const [free, setFree] = useState(() => telling || !busy());
  const [closed, setClosed] = useState(false);
  const [score, setScore] = useState<LiveRatingScore | null>(given);
  const [tapped, setTapped] = useState(false);
  const [barred, setBarred] = useState(false);
  const room = useLiveRoom({
    slug,
    occurrenceId: session.id,
    enabled: (telling || tapped) && !barred,
    createSocket,
    persistent: { onRefusal: () => setBarred(true) },
  });
  useEffect(() => {
    if (free) return;
    const timer = setInterval(() => setFree(!busy()), FREE_CHECK_MS);
    return () => clearInterval(timer);
  }, [free]);
  const { send } = room;
  const live = room.status === "live";
  useEffect(() => {
    if (live && tapped && score !== null) send({ type: "rating.give", score });
  }, [live, tapped, score, send]);
  const arrived = !tapped || room.state?.rating?.myScore === score;
  const refused = barred || Boolean(room.state?.refusal);
  const settled = arrived || refused;
  useEffect(() => {
    if (closed && settled) onDone();
  }, [closed, settled, onDone]);
  useEffect(() => {
    if (resumed && !tapped) onWithdraw?.();
  }, [resumed, tapped, onWithdraw]);
  if (!free || closed) return null;
  return createPortal(
    // Out of the page, which may be hidden, but still in the design system.
    <div class="pk">
      <LiveRatingDialog
        title={session.title}
        location={location}
        score={score}
        onScore={(next) => {
          setScore(next);
          setTapped(true);
        }}
        room={room}
        telling={telling}
        status={
          refused && !(tapped && arrived)
            ? (room.state?.refusal?.message ?? "This session can’t be rated now.")
            : room.status !== "offline"
              ? undefined
              : arrived
                ? "We’re reconnecting."
                : "We’re reconnecting. Your rating is sent as soon as you’re back online."
        }
        onClose={() => setClosed(true)}
      />
    </div>,
    document.body,
  );
}

/** Shows "Tell us more" for a rating card on the page, and keeps it when the card goes. */
export function LiveRatingTellingHost({ slug, createSocket }: { slug: string; createSocket?: LiveSocketFactory }) {
  const [host] = useState(() => Symbol("live-rating-telling-host"));
  useEffect(
    () => () => {
      if (liveRatingTelling.value?.host === host) liveRatingTelling.value = null;
    },
    [host],
  );
  const telling = liveRatingTelling.value;
  if (!telling) return null;
  telling.host ??= host;
  if (telling.host !== host) return null;
  return (
    <SessionRatingDialog
      key={telling.session.id}
      slug={slug}
      session={telling.session}
      given={telling.score}
      createSocket={createSocket}
      onDone={() => (liveRatingTelling.value = null)}
    />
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
  const { session, resumed, done, withdraw } = useEndedSession(room, place);
  return (
    <>
      <LiveRatingTellingHost slug={slug} createSocket={createSocket} />
      {session ? (
        <SessionRatingDialog
          key={session.id}
          slug={slug}
          session={session}
          resumed={resumed}
          location={location}
          createSocket={createSocket}
          onDone={done}
          onWithdraw={withdraw}
        />
      ) : null}
    </>
  );
}
