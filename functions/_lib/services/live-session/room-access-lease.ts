import { LIVE_ROOM_ACCESS_POLICY, LIVE_ROOM_JOIN_ROUND } from "../../../../assets/shared/live-session-policy";
import { AppError } from "../../errors";
import type { DatabaseLike, Env } from "../../types";
import { liveRoomAccessGrantSchema, type LiveRoomParticipant } from "./room-admission";
import { loadLiveRoomCommandRead } from "./room-command-read";
import {
  liveParticipantReadKey,
  liveRoomAccessScopeKey,
  runWithLiveRoomCommandRead,
  type LiveRoomAccessScope,
  type LiveRoomCommandRead,
  type LiveParticipantReadResult,
} from "./room-command-read-scope";
import { LIVE_PROGRAM_SOCKET_TAG } from "./room-program";
import { liveRoomRefusalCloseCode } from "../../../../assets/shared/schemas/live-session-room";
import { authorizeLiveRoomRecipients } from "./room-recipients";
import { closeLiveRoomSocket } from "./room-socket-close";
import type { LiveRoomSql } from "./room-sql";

type Room = LiveRoomAccessScope;
/** Everyone connected, or only the connections that have not been checked yet. */
type ReadScope = "all" | "unchecked";

/** What the room decided about someone asking to join: the participant with their lease, or the refusal. */
export type LiveRoomJoinDecision = { ok: true; participant: LiveRoomParticipant } | { ok: false; error: AppError };

interface PendingJoin {
  viewer: LiveRoomParticipant;
  settle(decision: LiveRoomJoinDecision): void;
  fail(error: unknown): void;
}

const checked = (socket: WebSocket) => Boolean((socket.deserializeAttachment() as LiveRoomParticipant).accessGrant);

/** Connection leases survive hibernation in socket attachments; only the alarm refreshes D1 access. */
export class LiveRoomAccessLease {
  private readonly admitting = new WeakSet<WebSocket>();
  private refreshing: { scope: ReadScope; done: Promise<void> } | undefined;
  /** When to try again after a due refresh threw: it may already have renewed the grants it read. */
  private retryAt: number | null = null;
  private readonly scopes = new Set<LiveRoomCommandRead>();
  private readonly joining: PendingJoin[] = [];
  private joinsRunning = false;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Pick<Env, "DB" | "LIVE_SESSION_ROOMS">,
    private readonly sql: LiveRoomSql,
    private readonly room: () => Room | null,
    private readonly candidates: () => string[],
    private readonly onErased: (userId: string) => Promise<void>,
    /** The people D1 was asked about and those of them blocked for the whole event. */
    /** `readAt` is when the D1 read began; decisions this room made after it win. */
    private readonly onEventBlocks: (
      checked: readonly string[],
      blocked: ReadonlySet<string>,
      readAt: number,
    ) => Promise<void>,
  ) {}

  private sockets(): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter(
        (socket) => socket.readyState === WebSocket.OPEN && !this.ctx.getTags(socket).includes(LIVE_PROGRAM_SOCKET_TAG),
      );
  }

  private erased(): Set<string> {
    return new Set(
      this.sql.rows<{ user_id: string }>("SELECT user_id FROM room_access_erasures").map((row) => row.user_id),
    );
  }

  /** Privacy erasure takes effect locally even if a background D1 read is already in flight. */
  forget(userId: string): void {
    this.sql.exec("INSERT OR IGNORE INTO room_access_erasures(user_id) VALUES(?)", userId);
    for (const scope of this.scopes) scope.erased.add(userId);
  }

  nextRefreshAt(): number | null {
    const sockets = this.sockets();
    if (!sockets.length) return null;
    return Math.min(
      ...(this.retryAt === null ? [] : [this.retryAt]),
      ...sockets.map((socket) => {
        const grant = liveRoomAccessGrantSchema.safeParse(
          (socket.deserializeAttachment() as LiveRoomParticipant).accessGrant,
        );
        return grant.success
          ? Date.parse(grant.data.checkedAt) + LIVE_ROOM_ACCESS_POLICY.refreshMilliseconds
          : Date.now();
      }),
    );
  }

  /**
   * Decides a signed-in person's join from D1 before their socket exists: that the sign-in is still valid,
   * their role, and their access to this room. Everyone who asks while a read is in flight shares the next
   * one, so a room whose pages all return together costs a few reads, not one per page. The decision
   * carries the lease, so the socket it opens needs no second read. A join whose record was read `from`
   * another D1 session than the room's is decided alone from that session, so both reads agree.
   */
  join(room: Room, viewer: LiveRoomParticipant, from: DatabaseLike | null = null): Promise<LiveRoomJoinDecision> {
    if (from) return this.decide(room, [viewer], from).then(([decision]) => decision);
    return new Promise((settle, fail) => {
      this.joining.push({ viewer, settle, fail });
      if (!this.joinsRunning) void this.runJoins(room);
    });
  }

  private async runJoins(room: Room): Promise<void> {
    this.joinsRunning = true;
    try {
      while (this.joining.length) {
        const round = this.joining.splice(0, LIVE_ROOM_JOIN_ROUND);
        try {
          const decisions = await this.decide(
            room,
            round.map((join) => join.viewer),
          );
          round.forEach((join, index) => join.settle(decisions[index]));
        } catch (error) {
          for (const join of round) join.fail(error);
        }
      }
    } finally {
      this.joinsRunning = false;
    }
  }

  private async decide(
    room: Room,
    viewers: LiveRoomParticipant[],
    db: DatabaseLike = this.env.DB,
  ): Promise<LiveRoomJoinDecision[]> {
    const checkedAt = Date.now();
    const present = this.sockets().map((socket) => (socket.deserializeAttachment() as LiveRoomParticipant).userId);
    const joiners = viewers.map((viewer) => viewer.userId);
    const candidates = [
      ...new Set([...this.candidates(), ...[...present, ...joiners].filter((id): id is string => Boolean(id))]),
    ];
    const read = await loadLiveRoomCommandRead(db, this.env.LIVE_SESSION_ROOMS, room, viewers, viewers, candidates, {
      joining: true,
    });
    if (checkedAt + LIVE_ROOM_ACCESS_POLICY.leaseMilliseconds <= Date.now())
      throw new AppError(503, "LIVE_ROOM_ACCESS_EXPIRED", "Room access could not refresh in time.");
    const newlyErased = this.absorbErasures(read);
    const decisions = viewers.map((viewer): LiveRoomJoinDecision => {
      const key = liveParticipantReadKey(viewer);
      const result = read.participants.get(key);
      if (!result)
        return { ok: false, error: new AppError(401, "AUTH_REQUIRED", "Sign in again to join this session.") };
      if (!result.ok) return result;
      return {
        ok: true,
        participant: {
          ...result.participant,
          accessGrant: {
            key: liveParticipantReadKey(result.participant),
            checkedAt: new Date(checkedAt).toISOString(),
            credentialExpiresAt: new Date(result.expiresAt).toISOString(),
            author: read.authors.get(key) ?? { affiliation: null, roles: [] },
          },
        },
      };
    });
    for (const userId of newlyErased) await this.onErased(userId);
    await this.onEventBlocks(candidates, read.eventBlocked ?? new Set(), checkedAt);
    return decisions;
  }

  /** Takes a read's erasures into the room and refuses the erased in it; returns the ones new to the room. */
  private absorbErasures(read: LiveRoomCommandRead): string[] {
    const previous = this.erased();
    const newlyErased = [...read.erased].filter((id) => !previous.has(id));
    for (const userId of read.erased) this.forget(userId);
    for (const userId of this.erased()) read.erased.add(userId);
    for (const [key, result] of read.participants) {
      if (result.ok && result.participant.userId && read.erased.has(result.participant.userId))
        read.participants.set(key, {
          ok: false,
          error: new AppError(401, "AUTH_INVALID", "This account is no longer active."),
        });
    }
    return newlyErased;
  }

  async admit(socket: WebSocket): Promise<void> {
    this.admitting.add(socket);
    try {
      // A join checks only who is joining; the alarm keeps everyone else's access current.
      await this.renew("unchecked");
    } catch (error) {
      closeLiveRoomSocket(socket, 1011, "Room admission unavailable");
      throw error;
    } finally {
      this.admitting.delete(socket);
    }
  }

  authorize(sockets: WebSocket[]): Promise<WebSocket[]> {
    return Promise.resolve(this.eligible(sockets));
  }

  eligible(sockets: WebSocket[]): WebSocket[] {
    const erased = this.erased();
    return sockets.filter((socket) => {
      if (socket.readyState !== WebSocket.OPEN || this.admitting.has(socket)) return false;
      const result = this.result(socket.deserializeAttachment() as LiveRoomParticipant, erased, Date.now());
      if (result.ok) return true;
      closeLiveRoomSocket(socket, liveRoomRefusalCloseCode(result.error.status), result.error.code);
      return false;
    });
  }

  private result(viewer: LiveRoomParticipant, erased: Set<string>, now: number): LiveParticipantReadResult {
    const parsed = liveRoomAccessGrantSchema.safeParse(viewer.accessGrant);
    if (viewer.userId && erased.has(viewer.userId))
      return { ok: false, error: new AppError(401, "AUTH_INVALID", "This account is no longer active.") };
    if (parsed.success && Date.parse(parsed.data.credentialExpiresAt) <= now)
      return { ok: false, error: new AppError(401, "AUTH_EXPIRED", "Your session expired. Sign in again.") };
    if (
      !parsed.success ||
      parsed.data.key !== liveParticipantReadKey(viewer) ||
      Date.parse(parsed.data.checkedAt) + LIVE_ROOM_ACCESS_POLICY.leaseMilliseconds <= now
    )
      return {
        ok: false,
        error: new AppError(503, "LIVE_ROOM_ACCESS_EXPIRED", "Reconnect to refresh your room access."),
      };
    return { ok: true, participant: viewer, expiresAt: Date.parse(parsed.data.credentialExpiresAt) };
  }

  /** Refreshes everyone's access now, whenever it was last read. */
  refresh(): Promise<void> {
    return this.renew("all");
  }

  /**
   * The room alarm also fires for graphics, copies and releases: it reads access only once that is due.
   * A refresh that failed part-way is due again after the retry delay, not at once: every join schedules
   * the alarm for the next refresh, and a failing D1 must not be read again on each of them.
   */
  async refreshDue(): Promise<void> {
    const at = this.nextRefreshAt();
    if (at === null || at > Date.now()) return;
    this.retryAt = Date.now() + LIVE_ROOM_ACCESS_POLICY.retryMilliseconds;
    await this.refresh();
    this.retryAt = null;
  }

  /** Admission and the single room alarm own reads; overlapping ones share one in-flight read. */
  private async renew(scope: ReadScope): Promise<void> {
    const running = this.refreshing;
    if (running) {
      await running.done;
      // A read as wide as this one covers it, unless a socket admitted meanwhile still needs its own basis.
      if ((scope === "unchecked" || running.scope === "all") && this.sockets().every(checked)) return;
      return this.renew(scope);
    }
    const done = this.read(scope);
    this.refreshing = { scope, done };
    try {
      await done;
    } finally {
      this.refreshing = undefined;
    }
  }

  private async read(scope: ReadScope): Promise<void> {
    const room = this.room(),
      connected = this.sockets(),
      sockets = scope === "all" ? connected : connected.filter((socket) => !checked(socket));
    if (!room || !sockets.length) return;
    const checkedAt = Date.now();
    const viewers = sockets.map((socket) => socket.deserializeAttachment() as LiveRoomParticipant);
    // Everyone in the room and every author is checked for erasure on each read, so a joiner never sees what an
    // erased account posted or did; only the joiners' own access is read again.
    const present = connected.map((socket) => (socket.deserializeAttachment() as LiveRoomParticipant).userId);
    const candidates = [...new Set([...this.candidates(), ...present.filter((id): id is string => Boolean(id))])];
    const read = await loadLiveRoomCommandRead(
      this.env.DB,
      this.env.LIVE_SESSION_ROOMS,
      room,
      viewers,
      viewers,
      candidates,
    );
    if (checkedAt + LIVE_ROOM_ACCESS_POLICY.leaseMilliseconds <= Date.now())
      throw new AppError(503, "LIVE_ROOM_ACCESS_EXPIRED", "Room access could not refresh in time.");
    const newlyErased = this.absorbErasures(read);
    const eligible = await runWithLiveRoomCommandRead(read, () => authorizeLiveRoomRecipients(this.env, room, sockets));
    for (const socket of eligible) {
      const participant = socket.deserializeAttachment() as LiveRoomParticipant;
      const key = liveParticipantReadKey(participant),
        result = read.participants.get(key);
      if (!result?.ok) continue;
      socket.serializeAttachment({
        ...participant,
        accessGrant: {
          key,
          checkedAt: new Date(checkedAt).toISOString(),
          credentialExpiresAt: new Date(result.expiresAt).toISOString(),
          author: read.authors.get(key) ?? { affiliation: null, roles: [] },
        },
      });
    }
    for (const userId of newlyErased) await this.onErased(userId);
    await this.onEventBlocks(candidates, read.eventBlocked ?? new Set(), checkedAt);
  }

  /** Never await D1 on a message or broadcast. A missing/expired lease refuses access until readmission. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const room = this.room();
    if (!room) return work();
    const erased = this.erased();
    const read: LiveRoomCommandRead = {
      active: true,
      eventId: room.eventId,
      scopeKey: liveRoomAccessScopeKey(room),
      participants: new Map(),
      authors: new Map(),
      erased,
      erasureCandidates: new Set([...this.candidates(), ...erased]),
    };
    const now = Date.now();
    for (const socket of this.sockets()) {
      const viewer = socket.deserializeAttachment() as LiveRoomParticipant;
      const key = liveParticipantReadKey(viewer);
      const result = this.result(viewer, erased, now);
      if (result.ok && viewer.accessGrant) read.authors.set(key, viewer.accessGrant.author);
      read.participants.set(key, result);
      if (viewer.userId) read.erasureCandidates.add(viewer.userId);
    }
    this.scopes.add(read);
    try {
      return await runWithLiveRoomCommandRead(read, work);
    } finally {
      this.scopes.delete(read);
    }
  }
}
