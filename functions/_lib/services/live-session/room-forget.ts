import { nowIso } from "../../utils/time";
import type { LiveRoomAccessLease } from "./room-access-lease";
import type { LiveRoomParticipant } from "./room-admission";
import type { LiveRoomAnswers } from "./room-answers";
import type { LiveRoomAnswerStore } from "./room-answer-store";
import type { LiveRoomAuthors } from "./room-authors";
import type { LiveRoomBroadcast } from "./room-broadcast";
import type { LiveRoomChat } from "./room-chat";
import type { LiveRoomControls } from "./room-controls";
import type { LiveRoomGraphics } from "./room-graphics";
import type { LiveRoomModerationStore } from "./room-moderation-store";
import type { LivePollStore } from "./room-poll-store";
import type { LiveRoomPreparedQuestions } from "./room-prepared-questions";
import { LIVE_PROGRAM_SOCKET_TAG } from "./room-program";
import type { LiveRoomRating } from "./room-rating";
import type { LiveRoomStore } from "./room-store";

/** Who the room names when it clears something on a person's erasure rather than an operator's action. */
const ERASURE = { userId: "", name: "Privacy erasure" };

/** Every part of a room that holds something of a person, and what tells the others it is gone. */
interface LiveRoomHolders {
  ctx: DurableObjectState;
  access: LiveRoomAccessLease;
  answers: LiveRoomAnswers;
  answerStore: LiveRoomAnswerStore;
  authors: LiveRoomAuthors;
  broadcast: LiveRoomBroadcast;
  chat: LiveRoomChat;
  controls: LiveRoomControls;
  decisions: LiveRoomModerationStore;
  graphics: LiveRoomGraphics;
  pollStore: LivePollStore;
  preparedQuestions: LiveRoomPreparedQuestions;
  rating: LiveRoomRating;
  store: LiveRoomStore;
  /** One of the person's connections is ending. */
  left: (socket: WebSocket) => Promise<void>;
}

/**
 * A person's account was anonymized: their questions and rating leave the room, their votes and ballots are
 * withdrawn, and their open connections end. Safe to repeat; the caller retries until it returns.
 */
export async function forgetLiveParticipant(room: LiveRoomHolders, userId: string): Promise<void> {
  const { ctx, broadcast, store } = room;
  room.access.forget(userId);
  const at = nowIso();
  const changedThreads = room.answerStore.forget(userId);
  const { removed, recounted } = store.forgetQuestions(userId);
  const polls = room.pollStore.forget(userId);
  const session = store.session()?.session;
  if (session) await room.preparedQuestions.forget(session, userId);
  const chat = room.chat.forget(userId);
  room.decisions.forget(userId);
  await room.rating.forget(userId);
  room.authors.prune();
  for (const questionId of changedThreads) await room.answers.publish(questionId);
  for (const socket of ctx.getWebSockets()) {
    const viewer = socket.deserializeAttachment() as LiveRoomParticipant;
    if (viewer.userId !== userId) continue;
    if (!ctx.getTags(socket).includes(LIVE_PROGRAM_SOCKET_TAG)) await room.left(socket);
    try {
      socket.close(1008, "Access ended");
    } catch {
      // Already closed.
    }
  }
  for (const removal of chat) await broadcast.chatRemoved(removal);
  for (const questionId of removed) {
    await broadcast.all({ type: "question.removed", questionId });
    for (const message of room.controls.withdraw(ERASURE, "question", questionId, at)) await broadcast.all(message);
  }
  for (const questionId of recounted) await broadcast.question(questionId);
  for (const pollId of polls) await broadcast.poll(pollId);
  if (removed.length || recounted.length || chat.length) room.graphics.lists.due();
}
