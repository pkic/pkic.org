import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  LIVE_PROGRAM_PROTOCOL,
  liveProgramMessageSchema,
  liveProgramSelectionSchema,
  type LiveProgramSelection,
} from "../../shared/schemas/live-room-program";
import {
  LIVE_OVERLAY_PROTOCOL_PREFIX,
  liveRoomFaultFromClose,
  liveRoomRefusalFromClose,
} from "../../shared/schemas/live-session-room";
import { getJson, postJson } from "../shared/api-client";
import { liveRoomOpenFailure } from "./live-room-copy";
import type { LiveSocketFactory } from "./useLiveSocket";
import { liveRoomRetryAfterFromClose } from "../../shared/live-room-retry-close";
import { liveServerRetryDelay, retryWhenBack, watchLiveSocket, type LivePersistence } from "./live-socket-retry";
const socketFactory: LiveSocketFactory = (url, protocols) => new WebSocket(url, protocols);
export function liveProgramPath(slug: string, roomId: string) {
  return `/api/v1/events/${encodeURIComponent(slug)}/agenda/rooms/${encodeURIComponent(roomId)}/live/program`;
}
/** One physical room's selection; the selected session keeps all authoritative live content. */
export function useLiveRoomProgram({
  slug,
  roomId,
  overlayToken,
  createSocket = socketFactory,
  persistent,
}: {
  slug: string;
  roomId: string;
  overlayToken?: string;
  createSocket?: LiveSocketFactory;
  /** Never give up and keep the last selection; the access is read at each attempt. */
  persistent?: LivePersistence;
}) {
  const [selection, setSelection] = useState<LiveProgramSelection | null>(null),
    [status, setStatus] = useState<"connecting" | "live" | "offline">("connecting"),
    [error, setError] = useState<Error | null>(null);
  const factory = useRef(createSocket);
  factory.current = createSocket;
  const persistence = useRef(persistent);
  persistence.current = persistent;
  const access = useRef(overlayToken);
  access.current = overlayToken;
  const keepsTrying = Boolean(persistent);
  const accessKey = keepsTrying ? null : overlayToken;
  useEffect(() => {
    let stopped = false,
      retry: ReturnType<typeof setTimeout> | undefined,
      watch: ReturnType<typeof watchLiveSocket> | undefined,
      socket: WebSocket | null = null,
      attempts = 0;
    if (!keepsTrying) setSelection(null);
    setStatus("connecting");
    setError(null);
    // Until when the server asked this page to stay away, on the clock no time change moves; coming back online does not cut that short.
    let asked = 0;
    const again = (retryAfterMs: number | null = null) => {
      const delay = liveServerRetryDelay(attempts, retryAfterMs);
      // The whole wait holds, its jitter included: pages sent away together must not return together.
      asked = retryAfterMs === null ? 0 : performance.now() + delay;
      retry = setTimeout(open, delay);
      attempts += 1;
    };
    function open() {
      const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
      const token = access.current;
      let current: WebSocket;
      try {
        current = factory.current(`${scheme}//${window.location.host}${liveProgramPath(slug, roomId)}`, [
          LIVE_PROGRAM_PROTOCOL,
          ...(token ? [LIVE_OVERLAY_PROTOCOL_PREFIX + token] : []),
        ]);
      } catch {
        setStatus("offline");
        setError(new Error(liveRoomOpenFailure(null, "operator")));
        if (keepsTrying) again();
        return;
      }
      socket = current;
      current.addEventListener("open", () => {
        // A refused or failed handshake opens before it closes: the backoff only starts over once the program answers.
        watch = watchLiveSocket(current, () => {
          // Silent too long: the network changed or the computer slept. Drop it and start over.
          lost(current);
          current.close(4000, "No answer");
        });
      });
      current.addEventListener("message", (event) => {
        if (stopped || socket !== current) return;
        watch?.heard();
        persistence.current?.onActivity?.();
        if (event.data === "pong") return;
        try {
          const parsed = liveProgramMessageSchema.safeParse(JSON.parse(String(event.data)));
          if (!parsed.success) {
            // A screen cannot follow a program it cannot read, until its next readable frame.
            if (keepsTrying) {
              setStatus("offline");
              persistence.current?.onUnreadable?.();
            }
          } else if (parsed.data.selection.roomId === roomId) {
            setSelection((previous) =>
              previous && previous.revision > parsed.data.selection.revision ? previous : parsed.data.selection,
            );
            setStatus("live");
            setError(null);
            attempts = 0;
          }
        } catch {
          /* A malformed frame grants no state. */
        }
      });
      current.addEventListener("error", () => {
        if (stopped || socket !== current) return;
        setStatus("offline");
        setError(new Error(liveRoomOpenFailure(null, "operator")));
      });
      current.addEventListener("close", (event) => {
        if (socket !== current) return;
        watch?.stop();
        socket = null;
        if (stopped) return;
        setStatus("offline");
        const refused = liveRoomRefusalFromClose(event.code, event.reason);
        if (refused && keepsTrying) persistence.current?.onRefusal?.(refused);
        else if (refused) {
          setSelection(null);
          setError(new Error(liveRoomOpenFailure(refused, "operator")));
          retry = undefined;
          return;
        }
        const fault = liveRoomFaultFromClose(event.code, event.reason);
        if (fault) setError(new Error(liveRoomOpenFailure(null, "operator", fault)));
        again(liveRoomRetryAfterFromClose(event.code, event.reason));
      });
    }
    /** A socket the watch gave up on: the next attempt starts as after a close. */
    function lost(current: WebSocket) {
      if (socket !== current) return;
      watch?.stop();
      socket = null;
      setStatus("offline");
      again();
    }
    open();
    const stopWaiting = retryWhenBack(() => {
      // Waiting out a backoff while the network was away: try now, unless the server asked to stay away longer.
      if (stopped || socket || retry === undefined || performance.now() < asked) return;
      clearTimeout(retry);
      open();
    });
    return () => {
      stopped = true;
      stopWaiting();
      clearTimeout(retry);
      watch?.stop();
      socket?.close(1000, "Left the physical room program");
    };
  }, [slug, roomId, accessKey, keepsTrying]);
  const select = useCallback(
    async (occurrenceId: string | null) => {
      const current = selection ?? (await getJson(liveProgramPath(slug, roomId), liveProgramSelectionSchema));
      const selected = await postJson(
        liveProgramPath(slug, roomId),
        { occurrenceId, expectedRevision: current.revision },
        liveProgramSelectionSchema,
      );
      setSelection(selected);
    },
    [slug, roomId, selection],
  );
  return { selection, status, error, select };
}
