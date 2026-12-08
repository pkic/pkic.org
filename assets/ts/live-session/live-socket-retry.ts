import { liveRoomRetryAfterFromClose } from "../../shared/live-room-retry-close";
import { liveRoomFaultFromClose } from "../../shared/schemas/live-session-room";
import { noteSessionPresence } from "../shared/session-presence";

/** The longest a live connection waits before it tries again when nothing told it how long to wait. */
export const LIVE_RETRY_MAX_MS = 30_000;
/** The shortest ceiling of a wait: a room that restarts drops every page at the same instant. */
const LIVE_RETRY_SPREAD_MS = 10_000;
/** The longest a connection stays away when the server keeps sending it away. */
export const LIVE_SERVER_RETRY_MAX_MS = 300_000;
/** The wait after a fault on our side, which is as likely an overloaded room as a defect. */
export const LIVE_FAULT_RETRY_MS = 10_000;
/** A page that comes back online waits up to this long, so a venue's network does not return every page at once. */
export const LIVE_WAKE_SPREAD_MS = 3_000;

/**
 * How long a live connection waits before its next attempt. The first wait is drawn from one to ten
 * seconds, so the pages a restarting room drops together come back spread out; later waits are drawn
 * from the upper half of a ceiling that doubles up to the cap.
 */
export function liveRetryDelay(attempt: number, random: () => number = Math.random): number {
  const step = Math.max(0, Math.min(attempt, 5));
  const ceiling = Math.min(LIVE_RETRY_MAX_MS, Math.max(LIVE_RETRY_SPREAD_MS, 1000 * 2 ** step));
  const floor = step === 0 ? 1000 : ceiling / 2;
  return Math.round(floor + random() * (ceiling - floor));
}

/**
 * How long a connection waits when the server said when to come back: no sooner than it asked, and up to
 * half as long again, so the pages it sent away together do not return together. Each time in a row the
 * server sends the page away, the wait doubles, up to five minutes, so a room that stays overloaded gets
 * fewer callers instead of the same ones every half minute. Never shorter than the connection's own backoff.
 */
export function liveServerRetryDelay(
  attempt: number,
  retryAfterMs: number | null,
  random: () => number = Math.random,
): number {
  const own = liveRetryDelay(attempt, random);
  if (retryAfterMs === null) return own;
  const asked = Math.min(LIVE_SERVER_RETRY_MAX_MS, retryAfterMs * 2 ** Math.max(0, Math.min(attempt, 4)));
  return Math.max(own, Math.round(asked * (1 + random() / 2)));
}

/**
 * The wait a close asks for, in milliseconds: the server's own number, the fault wait for a fault on our
 * side, or null for a close that says nothing, such as a lost network.
 */
export function liveCloseRetryAfter(code: number, reason: string): number | null {
  return (
    liveRoomRetryAfterFromClose(code, reason) ??
    (liveRoomFaultFromClose(code, reason) === null ? null : LIVE_FAULT_RETRY_MS)
  );
}

/** How long a page that came back online waits before it tries. */
export function liveWakeDelay(random: () => number = Math.random): number {
  return Math.round(random() * LIVE_WAKE_SPREAD_MS);
}

/**
 * A connection that never gives up: it retries after refusals and failures
 * alike, reports refusals so its page can renew access or follow a change,
 * and reports every server message, keep-alive replies included, so its page
 * knows how old its picture is.
 */
export interface LivePersistence {
  onRefusal?: (code: string) => void;
  onActivity?: () => void;
  /** A message this page cannot read: the server runs a newer release than the page. */
  onUnreadable?: () => void;
}

/** How often a live connection asks the server whether it is still there. */
export const LIVE_KEEP_ALIVE_MS = 10_000;
/** How long one of those questions may go unanswered before the connection counts as lost. */
export const LIVE_SILENCE_MS = 20_000;

/**
 * Keeps one open socket honest: asks the server whether it is there, and
 * reports the socket lost once a question goes unanswered too long, which a
 * network that changed or a computer that slept never announces with a
 * close. It times only a question still waiting for its answer, so a page
 * in the background, whose timers the browser runs a minute late, keeps a
 * connection that answers. Back online or shown again, it asks at once.
 * `heard` marks every message, which also says the person is still there;
 * `stop` ends the watch.
 */
export function watchLiveSocket(
  socket: WebSocket,
  lost: () => void,
  clock: { now: () => number } = Date,
): { heard: () => void; stop: () => void } {
  let asked: number | null = null;
  const check = () => {
    if (asked !== null) {
      if (clock.now() - asked >= LIVE_SILENCE_MS) lost();
      return;
    }
    try {
      socket.send("ping");
      asked = clock.now();
    } catch {
      lost();
    }
  };
  const timer = setInterval(check, LIVE_KEEP_ALIVE_MS);
  const unsubscribe = retryWhenBack(() => (socket.readyState === WebSocket.OPEN ? check() : lost()));
  return {
    heard: () => {
      asked = null;
      noteSessionPresence();
    },
    stop: () => {
      clearInterval(timer);
      unsubscribe();
    },
  };
}

/** Calls `now` when the browser comes back online or the page is shown again; returns the unsubscribe. */
export function retryWhenBack(now: () => void): () => void {
  const shown = () => {
    if (document.visibilityState === "visible") now();
  };
  window.addEventListener("online", now);
  document.addEventListener("visibilitychange", shown);
  return () => {
    window.removeEventListener("online", now);
    document.removeEventListener("visibilitychange", shown);
  };
}
