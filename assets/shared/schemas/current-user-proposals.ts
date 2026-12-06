/** Read-only ownership feed. Canonical event routes open session-owned records;
 * emailed capability tokens and URLs must never appear in this projection. */
import { z } from "zod";
import { booleanQueryFlagSchema, utcInstantSchema } from "./api-common";
import { eventSummarySchema } from "./event-read-models";
import { databaseIdSchema } from "./identifiers";
import { paginatedResponseSchema, listQuerySchema } from "./pagination";
import { proposalStatusSchema } from "./proposal-status";
import { proposalAccessSpeakerStatusSchema } from "./proposal-management";
import { presentationReviewStatusSchema } from "./presentation-versions";

/** "submitter" when the caller is the proposal's proposer_user_id, "speaker" for any other listed role. */
export const CURRENT_USER_PROPOSAL_ROLES = ["submitter", "speaker"] as const;
export const currentUserProposalRoleSchema = z.enum(CURRENT_USER_PROPOSAL_ROLES);
export type CurrentUserProposalRole = z.infer<typeof currentUserProposalRoleSchema>;

/**
 * Where the caller stands as a speaker, which decides their next presentation step:
 * confirm first, wait for the organizers to review a late response, or ask for a new invitation.
 */
export const CURRENT_USER_PRESENTATION_SPEAKER_STANDINGS = [
  "confirmed",
  "unconfirmed",
  "awaiting_review",
  "invitation_expired",
] as const;
export const currentUserPresentationSpeakerStandingSchema = z.enum(CURRENT_USER_PRESENTATION_SPEAKER_STANDINGS);

/**
 * The caller's presentation duty on an accepted proposal they speak on; absent before acceptance,
 * for a declined speaker, and for a submitter who is not a speaker.
 */
export const currentUserProposalPresentationSchema = z.object({
  speakerStanding: currentUserPresentationSpeakerStandingSchema,
  /** The event's session-type policy asks for a presentation. */
  required: z.boolean(),
  /** The proposal's upload deadline, or the event start when none is set. */
  dueAt: utcInstantSchema.nullable(),
  /** The proposal's own deadline has passed, so new uploads are refused. */
  uploadClosed: z.boolean(),
  /** When the current presentation version was uploaded; null when there is none. */
  uploadedAt: utcInstantSchema.nullable(),
  /** The latest review outcome of the current version; null before any review. */
  reviewStatus: presentationReviewStatusSchema.nullable(),
});
export type CurrentUserProposalPresentation = z.infer<typeof currentUserProposalPresentationSchema>;

export const currentUserProposalSchema = z.object({
  id: databaseIdSchema,
  event: eventSummarySchema,
  title: z.string(),
  status: proposalStatusSchema,
  role: currentUserProposalRoleSchema,
  speakerStatus: proposalAccessSpeakerStatusSchema.nullable().optional(),
  presentation: currentUserProposalPresentationSchema.nullable(),
  updatedAt: utcInstantSchema,
});
export type CurrentUserProposal = z.infer<typeof currentUserProposalSchema>;

export const currentUserProposalsListQuerySchema = listQuerySchema(["title", "updated_at", "status"] as const).extend({
  eventId: databaseIdSchema.optional(),
  /** Only proposals whose required presentation is still missing and not yet past due. */
  presentationDue: booleanQueryFlagSchema.optional(),
});
export type CurrentUserProposalsListQuery = z.infer<typeof currentUserProposalsListQuerySchema>;

export const currentUserProposalsListResponseSchema = paginatedResponseSchema("proposals", currentUserProposalSchema);
export type CurrentUserProposalsListResponse = z.infer<typeof currentUserProposalsListResponseSchema>;
