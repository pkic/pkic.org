import { z } from "zod";
import { AppError } from "../../errors";
import { utcInstantSchema } from "../../../../assets/shared/schemas/api-common";
import { liveAuthorStampSchema } from "../../../../assets/shared/schemas/live-session-author";
import type { UserSessionTokenClaims } from "../../auth/user-session-token";
import { databaseIdSchema } from "../../../../assets/shared/schemas/identifiers";
import {
  liveOverlayViewSchema,
  liveRoomRoleSchema,
  liveRoomSessionSchema,
} from "../../../../assets/shared/schemas/live-session-room";

/**
 * What the Worker tells a room about a socket it has already admitted. The
 * room accepts admission metadata only through its binding and validates
 * live access before protected delivery.
 */
export const LIVE_ROOM_ADMISSION_HEADER = "x-pkic-live-room-admission";

export const liveRoomParticipantSchema = z
  .object({
    role: liveRoomRoleSchema,
    userId: databaseIdSchema.nullable(),
    name: z.string().min(1).max(200).nullable(),
    /** An operator who also manages the event: the chat policy's organizer. */
    organizer: z.boolean().optional(),
    /** An operator who also runs the studio: only they use the control desk, its screens and what is on air. */
    studio: z.boolean().optional(),
    /** The person's profile photo, which a question they ask by name may show. */
    photoUrl: z.string().min(1).max(500).nullable().optional(),
    /** The identity the person acts as now, whose title and organization label what they write. */
    actingIdentityId: databaseIdSchema.nullable().optional(),
    /** Verified nonsecret claims, accepted only from the Worker through its private binding. */
    sessionClaims: z.custom<UserSessionTokenClaims>().optional(),
    overlayRoomId: databaseIdSchema.optional(),
    overlayExpiresAt: z.number().int().positive().optional(),
    /** The output a read-only source draws; only the stage display receives what Preview lines up next. */
    overlayOutput: liveOverlayViewSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.role === "overlay" && (!value.overlayRoomId || value.overlayExpiresAt === undefined))
      context.addIssue({
        code: "custom",
        message: "Read-only sources require admitted physical-room access and expiry.",
      });
    if (value.role !== "overlay" && value.overlayOutput !== undefined)
      context.addIssue({ code: "custom", message: "Only read-only sources draw an output." });
  });
/** Server-owned connection lease; never accepted in the admission header. */
export const liveRoomAccessGrantSchema = z
  .object({
    key: z.string(),
    checkedAt: utcInstantSchema,
    credentialExpiresAt: utcInstantSchema,
    author: liveAuthorStampSchema,
  })
  .strict();

export type LiveRoomParticipant = z.infer<typeof liveRoomParticipantSchema> & {
  accessGrant?: z.infer<typeof liveRoomAccessGrantSchema>;
  /** Server-owned occurrence grants for a location chat, populated by the access lease. */
  locationOccurrenceIds?: readonly string[];
  /** Server-owned subscription, persisted with this socket through hibernation. Never accepted in admission input. */
  questionThreadId?: string;
  /** Latest server-received watch request, so a slower authorization cannot restore an older thread. */
  questionThreadRequestId?: string;
};

export const liveRoomAdmissionSchema = z
  .object({
    eventId: z.string().min(1).max(200),
    session: liveRoomSessionSchema,
    roomIds: z.array(databaseIdSchema).optional(),
    participant: liveRoomParticipantSchema,
    readBookmark: z.string().min(1).max(1024).optional(),
  })
  .strict();
export type LiveRoomAdmissionMessage = z.infer<typeof liveRoomAdmissionSchema>;

/**
 * What the Worker tells a room about a signed-in socket it has not admitted: whose sign-in token it
 * verified, and for which session. The room decides the rest (that the sign-in is still valid, the
 * person's role and their access) in its own access read, shared by everyone joining at that moment.
 */
export const LIVE_ROOM_JOIN_HEADER = "x-pkic-live-room-join";
export const liveRoomJoinSchema = z
  .object({
    eventId: z.string().min(1).max(200),
    occurrenceId: databaseIdSchema,
    /** Verified nonsecret claims, accepted only from the Worker through its private binding. */
    sessionClaims: z.custom<UserSessionTokenClaims>((value) => typeof value === "object" && value !== null),
    /** How current the Worker's own reads were, so the room does not read an older agenda than the Worker saw. */
    readBookmark: z.string().min(1).max(1024).optional(),
  })
  .strict();

/** A join the room refused: the Worker closes the caller's socket with this refusal. */
export const LIVE_ROOM_REFUSAL_HEADER = "x-pkic-live-room-refusal";
export const liveRoomRefusalSchema = z
  .object({
    status: z.number().int().min(400).max(499),
    code: z.string().min(1).max(100),
    message: z.string().max(500),
  })
  .strict();

/** The answer of a room that refused a join; any fault on our side is thrown instead. */
export function liveRoomRefusalResponse(error: unknown): Response {
  if (!(error instanceof AppError) || error.status < 400 || error.status >= 500) throw error;
  const refusal = liveRoomRefusalSchema.parse({ status: error.status, code: error.code, message: error.message });
  return Response.json(refusal, { status: error.status, headers: { [LIVE_ROOM_REFUSAL_HEADER]: "1" } });
}

/** A room's answer to a join: the socket it opened, or its refusal thrown for the Worker to close with. */
export async function liveRoomJoinAnswer(answer: Response): Promise<Response> {
  if (!answer.headers.has(LIVE_ROOM_REFUSAL_HEADER)) return answer;
  const refusal = liveRoomRefusalSchema.parse(await answer.json());
  throw new AppError(refusal.status, refusal.code, refusal.message);
}

/** One room per agenda occurrence of one event. */
export function liveRoomName(eventId: string, occurrenceId: string): string {
  return `${eventId}:${occurrenceId}`;
}

/** One chat per location and event day; it lives in the room class beside the sessions' rooms. */
export function liveLocationChatName(eventId: string, roomId: string, day: string): string {
  return `chat:${eventId}:${roomId}:${day}`;
}

/** Preserve server-owned connection metadata when fresh canonical admission replaces an attachment. */
export function preserveLiveRoomAttachmentState(
  participant: LiveRoomParticipant,
  attachment: LiveRoomParticipant,
): LiveRoomParticipant {
  return {
    ...participant,
    accessGrant: attachment.accessGrant,
    questionThreadId: attachment.questionThreadId,
    questionThreadRequestId: attachment.questionThreadRequestId,
  };
}
