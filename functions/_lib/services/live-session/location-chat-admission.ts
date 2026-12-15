import { z } from "zod";
import { liveLocationChatDayAt } from "../../../../assets/shared/live-location-chat";
import { liveLocationChatScopeSchema } from "../../../../assets/shared/schemas/live-location-chat";
import type { DatabaseLike } from "../../types";
import type { UserSessionTokenClaims } from "../../auth/user-session-token";
import {
  prepareLiveLocationChatRead,
  type LiveLocationChatRecord,
  type LiveLocationChatRow,
} from "./location-chat-read";

/**
 * What the Worker tells a location's chat about a signed-in socket it has not admitted, through the room
 * binding only: whose sign-in token it verified, and the location's day and sessions it read to find the
 * chat. The chat decides the person in its own access read, shared by everyone joining at that moment.
 */
export const LIVE_LOCATION_CHAT_JOIN_HEADER = "x-pkic-live-location-chat-join";

export const liveLocationChatJoinSchema = z
  .object({
    eventId: z.string().min(1).max(200),
    scope: liveLocationChatScopeSchema,
    /** Verified nonsecret claims, accepted only from the Worker through its private binding. */
    sessionClaims: z.custom<UserSessionTokenClaims>((value) => typeof value === "object" && value !== null),
    readBookmark: z.string().min(1).max(1024).optional(),
  })
  .strict();
export type LiveLocationChatJoin = z.infer<typeof liveLocationChatJoinSchema>;

/**
 * The location's chat for the day a socket joins at `now`: the one open now, else the next, else the last.
 * It is the same for every caller and names the chat's room; who may join is the chat's own decision.
 */
export async function readLiveLocationChat(
  db: DatabaseLike,
  eventId: string,
  roomId: string,
  now = Date.now(),
): Promise<LiveLocationChatRecord> {
  const read = prepareLiveLocationChatRead(db, eventId, roomId);
  const rows = (await read.statement.all<LiveLocationChatRow>()).results ?? [];
  return read.decode(rows, (days) => liveLocationChatDayAt(days, now));
}

/** The scope a chat stores and sends, from the record its admission read. */
export function liveLocationChatScope(record: LiveLocationChatRecord) {
  return liveLocationChatScopeSchema.parse({
    eventName: record.eventName,
    roomId: record.roomId,
    day: record.day,
    timeZone: record.timeZone,
    sessions: record.sessions.map(({ occurrenceId, title, startAt, endAt }) => ({
      occurrenceId,
      title,
      startAt,
      endAt,
    })),
  });
}
