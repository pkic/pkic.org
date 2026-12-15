import { LIVE_INTERACTION_BROADCAST_MILLISECONDS } from "../../../../assets/shared/live-session-policy";
import {
  liveRatingPhase,
  liveRatingTakesScores,
  type LiveRatingMode,
} from "../../../../assets/shared/live-session-rating";
import {
  liveRatingFeedbackSchema,
  type LiveRating,
  type LiveRatingScore,
} from "../../../../assets/shared/schemas/live-session-rating";
import type { LiveRoomClientMessage, LiveRoomSession } from "../../../../assets/shared/schemas/live-session-room";
import type { DatabaseLike } from "../../types";
import { nowIso } from "../../utils/time";
import type { LiveRoomParticipant } from "./room-admission";
import type { LiveRoomBroadcast } from "./room-broadcast";
import type { LiveRefusal } from "./room-controls";
import { anonymizedLiveParticipantIds } from "./room-erasure";
import type { LiveRatingGiven, LiveRatingStore, LiveRoomRatings } from "./room-rating-store";
import type { LiveRoomStore } from "./room-store";

type Handled = LiveRefusal | void;
type Actor = { userId: string; name: string };
export type LiveRatingCommand = Extract<LiveRoomClientMessage, { type: `rating.${string}` }>;

const REFUSALS = {
  notOpen: { code: "LIVE_RATING_NOT_OPEN", message: "This session can’t be rated now." },
  ownSession: { code: "LIVE_RATING_OWN_SESSION", message: "You are a speaker in this session, so you can’t rate it." },
  rateFirst: { code: "LIVE_RATING_REQUIRED", message: "Choose your stars before sending feedback." },
  operatorOnly: { code: "LIVE_ROOM_OPERATOR_REQUIRED", message: "Only the session's operators can do that." },
} satisfies Record<string, LiveRefusal>;

/** The people credited on a session do not rate it, also when they operate it. */
const ownSession = (viewer: LiveRoomParticipant) => viewer.role === "speaker" || viewer.credited === true;

/** The rating as one viewer may see it; null for whoever has no part in it. */
export function projectLiveRating(
  store: LiveRatingStore,
  viewer: LiveRoomParticipant,
  given: LiveRatingGiven | null,
  results: LiveRating["results"],
): LiveRating | null {
  if (viewer.role === "overlay" || viewer.role === "speaker") return null;
  return {
    ...store.timing(),
    asked: !ownSession(viewer),
    myScore: given?.score ?? null,
    feedbackSent: given?.feedbackSent ?? false,
    results: viewer.role === "operator" ? results : null,
  };
}

/**
 * The rating every session asks of its audience. A person sees their own stars at once; the operators' counts,
 * and the person's other open pages, follow together on the room's broadcast cadence.
 */
export class LiveRoomRating {
  /** The people who rated since the last broadcast. */
  private readonly ratedBy = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly room: LiveRoomStore,
    private readonly store: LiveRatingStore,
    private readonly broadcast: LiveRoomBroadcast,
    /** Something waits for the durable copy. */
    private readonly changed: () => Promise<void>,
  ) {}

  async handle(
    viewer: LiveRoomParticipant,
    actor: Actor,
    session: LiveRoomSession,
    message: LiveRatingCommand,
    socket: WebSocket,
  ): Promise<Handled> {
    if (message.type === "rating.mode")
      return viewer.role === "operator" ? this.setMode(actor, message.mode) : REFUSALS.operatorOnly;
    if (ownSession(viewer)) return REFUSALS.ownSession;
    if (!liveRatingTakesScores(liveRatingPhase(Date.now(), session, this.store.timing()))) return REFUSALS.notOpen;
    return message.type === "rating.give"
      ? this.give(actor.userId, message.score, socket)
      : this.sendFeedback(actor.userId, message.answers, socket);
  }

  private async give(userId: string, score: LiveRatingScore, socket: WebSocket): Promise<Handled> {
    this.store.give(userId, score, nowIso());
    await this.rated(userId, socket);
    await this.changed();
  }

  private async sendFeedback(userId: string, answers: Record<string, string>, socket: WebSocket): Promise<Handled> {
    if (!this.store.given(userId)) return REFUSALS.rateFirst;
    const checked = liveRatingFeedbackSchema.safeParse(answers);
    if (!checked.success) return { code: "LIVE_RATING_FEEDBACK_REFUSED", message: checked.error.issues[0].message };
    this.store.saveFeedback(userId, checked.data, nowIso());
    await this.rated(userId, socket);
  }

  private async rated(userId: string, socket: WebSocket): Promise<void> {
    await this.send(socket, this.store.givenBy(userId));
    this.ratedBy.add(userId);
    this.timer ??= setTimeout(() => this.ctx.waitUntil(this.flush()), LIVE_INTERACTION_BROADCAST_MILLISECONDS);
  }

  private async flush(): Promise<void> {
    const people = new Set(this.ratedBy);
    this.clear();
    const sockets = this.ctx.getWebSockets().filter((socket) => {
      const viewer = socket.deserializeAttachment() as LiveRoomParticipant | null;
      return viewer?.role === "operator" || Boolean(viewer?.userId && people.has(viewer.userId));
    });
    if (sockets.length) await this.send(sockets);
  }

  /** Nothing waits to be told any more, as the room is erased. */
  clear(): void {
    this.ratedBy.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async setMode(actor: Actor, mode: LiveRatingMode): Promise<Handled> {
    if (this.store.timing().mode === mode) return;
    this.room.atomically(() => {
      this.store.saveMode(mode);
      this.room.recordStaffAction(actor.userId, "live_session.rating", { mode }, nowIso());
    });
    await this.send();
    await this.changed();
  }

  /** A room's studio loaded this session: it runs until the studio moves on. */
  async programEntered(roomId: string): Promise<void> {
    this.store.saveStudio(roomId, true, nowIso());
    await this.send();
  }

  /** A room's studio moved on from this session, which ends it near its scheduled end. */
  async programLeft(roomId: string): Promise<void> {
    this.store.saveStudio(roomId, false, nowIso());
    await this.send();
  }

  /** An anonymized person's stars and words leave the room, and its counts with them. */
  async forget(userId: string): Promise<void> {
    this.ratedBy.delete(userId);
    if (this.store.forget(userId)) await this.send(this.ctx.getWebSockets("operator"));
  }

  /**
   * The counts and what attendees wrote, for the event's ratings download. Anonymized people's words and stars
   * leave the room first, and the durable counts after it.
   */
  async download(db: DatabaseLike): Promise<LiveRoomRatings> {
    const erased = await anonymizedLiveParticipantIds(db, this.store.feedbackAuthors());
    for (const userId of erased) await this.forget(userId);
    if (erased.length) await this.changed();
    return { scores: this.store.results().scores, feedback: this.store.feedback() };
  }

  /** Each viewer receives the rating as they may see it; people who gave the same share one payload. */
  private async send(only?: WebSocket | WebSocket[], given = this.store.givenBy()): Promise<void> {
    if (Array.isArray(only) && !only.length) return;
    const results = this.store.results();
    const of = (viewer: LiveRoomParticipant) => (viewer.userId && given.get(viewer.userId)) || null;
    await this.broadcast.send(
      (viewer) => {
        const rating = projectLiveRating(this.store, viewer, of(viewer), results);
        return rating ? { type: "rating.changed", rating } : null;
      },
      (viewer) => `${viewer.role}:${ownSession(viewer)}:${JSON.stringify(of(viewer))}`,
      only,
    );
  }
}
