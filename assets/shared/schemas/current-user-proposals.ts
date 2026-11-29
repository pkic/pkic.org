/** Read-only ownership feed. Canonical event routes open session-owned records;
 * emailed capability tokens and URLs must never appear in this projection. */
import { z } from "zod";
import { booleanQueryFlagSchema, utcInstantSchema } from "./api-common";
import { eventSummarySchema } from "./event-read-models";
import { databaseIdSchema } from "./identifiers";
import { paginatedResponseSchema, listQuerySchema } from "./pagination";
import { proposalStatusSchema } from "./proposal-status";
import { proposalAccessSpeakerStatusSchema } from "./proposal-management";

/** "submitter" when the caller is the proposal's proposer_user_id, "speaker" for any other listed role. */
export const CURRENT_USER_PROPOSAL_ROLES = ["submitter", "speaker"] as const;
export const currentUserProposalRoleSchema = z.enum(CURRENT_USER_PROPOSAL_ROLES);
export type CurrentUserProposalRole = z.infer<typeof currentUserProposalRoleSchema>;

/**
 * The caller's presentation duty on an accepted proposal they speak on; absent before acceptance,
 * for a declined speaker, and for a submitter who is not a speaker.
 */
export const currentUserProposalPresentationSchema = z.object({
  /** The event's session-type policy asks for a presentation. */
  required: z.boolean(),
  /** The proposal's upload deadline, or the event start when none is set. */
  dueAt: utcInstantSchema.nullable(),
  /** When the current presentation version was uploaded; null when there is none. */
  uploadedAt: utcInstantSchema.nullable(),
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
