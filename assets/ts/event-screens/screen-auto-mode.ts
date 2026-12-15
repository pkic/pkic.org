import { DEFAULT_LIVE_STAGE_DISPLAY_SETTINGS } from "../../shared/schemas/live-stage-display-settings";
import { DEFAULT_LIVE_SCREEN_SYNC } from "../../shared/schemas/live-screen-sync";
import { DEFAULT_LIVE_ROOM_OPENING } from "../../shared/schemas/live-room-opening";
import type { ScreenAgendaSession } from "../../shared/schemas/event-screens";
import { DEFAULT_LIVE_TICKER_CONTEXT } from "../../shared/schemas/live-session-ticker";
import {
  EMPTY_LIVE_AUX_COMPOSITION,
  EMPTY_LIVE_OUTPUTS,
  type LiveRoomSnapshot,
} from "../../shared/schemas/live-session-room";
import { DEFAULT_LIVE_SCHEDULE_CONFIG, type LiveScheduleProjection } from "../../shared/schemas/live-session-schedule";
import { defaultLiveTimerGraphic } from "../../shared/schemas/live-session-timer";
import { LIVE_SESSION_TIMER_ID, sessionLiveTimer } from "../../shared/live-timer-policy";
import { applyLiveRoomMessage, type LiveRoomState } from "../live-session/live-room-state";
import type { ScreenCachedAgenda } from "./screen-cache";
import { NO_LIVE_ROOM_SOURCES } from "../../shared/schemas/live-room-sources";

/** Where the room is on its agenda at `now`: the session under way, else the next one, and the one after. */
export function screenAgendaMoment(sessions: readonly ScreenAgendaSession[], now: number) {
  const ordered = [...sessions].sort((a, b) => a.startAt.localeCompare(b.startAt) || a.id.localeCompare(b.id));
  const at = new Date(now).toISOString();
  const current = ordered.find((session) => session.startAt <= at && at < session.endAt) ?? null;
  const upcoming = ordered.filter((session) => session.startAt > at);
  return { current, next: upcoming[0] ?? null, after: current ? (upcoming[0] ?? null) : (upcoming[1] ?? null) };
}

function upNext(
  session: ScreenAgendaSession | null,
  agenda: ScreenCachedAgenda,
  room: { id: string; name: string },
  now: number,
): LiveScheduleProjection {
  return {
    config: { ...DEFAULT_LIVE_SCHEDULE_CONFIG, scope: "this-room" },
    available: true,
    timeZone: agenda.timeZone,
    streamRoomId: room.id,
    resolvedAt: new Date(now).toISOString(),
    rooms: session
      ? [
          {
            roomId: room.id,
            roomName: room.name,
            roomIndex: 0,
            occurrenceId: session.id,
            title: session.title,
            startAt: session.startAt,
            endAt: session.endAt,
            speakers: [],
          },
        ]
      : [],
  };
}

/**
 * The outputs a screen runs on its own once the studio's session has ended
 * and the studio cannot be reached. The stage display: the session under
 * way, else the next one, with its session timer following the agenda, so
 * it reads the time until the next session starts and then counts it down.
 * The projector, for the audience: the session coming up and the time until
 * it starts, or during a session the one after it, without a countdown.
 * Null when the agenda holds nothing more for the room.
 */
export function screenAutoState(
  agenda: ScreenCachedAgenda,
  room: { id: string; name: string },
  now: number,
): LiveRoomState | null {
  const { current, next, after } = screenAgendaMoment(agenda.sessions, now);
  const shown = current ?? next;
  if (!shown) return null;
  const timer = sessionLiveTimer();
  const graphic = defaultLiveTimerGraphic(LIVE_SESSION_TIMER_ID);
  const stageDisplay = {
    ...EMPTY_LIVE_AUX_COMPOSITION,
    schedule: upNext(after, agenda, room, now),
    timerGraphics: [graphic],
  };
  const projector = {
    ...EMPTY_LIVE_AUX_COMPOSITION,
    schedule: upNext(current ? next : shown, agenda, room, now),
    timerGraphics: current ? [] : [graphic],
  };
  const snapshot: LiveRoomSnapshot = {
    type: "room.snapshot",
    overlayLayouts: [],
    tickerContext: DEFAULT_LIVE_TICKER_CONTEXT,
    session: {
      occurrenceId: shown.id,
      title: shown.title,
      startAt: shown.startAt,
      endAt: shown.endAt,
      timeZone: agenda.timeZone,
      credits: [],
    },
    viewer: { role: "overlay", name: null },
    overlayMode: "direct",
    questions: [],
    polls: [],
    preparedQuestions: [],
    preparedQuestionWindow: null,
    stage: EMPTY_LIVE_AUX_COMPOSITION,
    outputs: { ...EMPTY_LIVE_OUTPUTS, "stage-display": stageDisplay, projector },
    speakerMessage: null,
    preview: EMPTY_LIVE_AUX_COMPOSITION,
    timers: [timer],
    reactionTotals: {},
    queue: { question: [], "lower-third": [], poll: [], change: null },
    operators: [],
    addedCredits: [],
    stageDisplayNext: null,
    stageDisplayNextVotes: null,
    stageDisplaySettings: DEFAULT_LIVE_STAGE_DISPLAY_SETTINGS,
    screenSync: DEFAULT_LIVE_SCREEN_SYNC,
    opening: DEFAULT_LIVE_ROOM_OPENING,
    movedOn: null,
    rating: null,
    sources: NO_LIVE_ROOM_SOURCES,
  };
  return applyLiveRoomMessage(null, snapshot);
}
