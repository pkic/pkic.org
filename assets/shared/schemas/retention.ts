import { authErrors, ok, requiresPermissions } from "./route-contract";
import { pendingWorkListQuerySchema, pendingWorkListResponseSchema } from "./pending-work";

/**
 * `retention_policies` records how long after an event its organizers and
 * sponsors can reach its attendees. Clearing data once that period ends is on
 * hold, so this domain only lists the events whose period has ended.
 */
export const retentionDueListQuerySchema = pendingWorkListQuerySchema;
export const retentionDueListResponseSchema = pendingWorkListResponseSchema;

export const retentionDueListRouteSchema = {
  tags: ["Retention"],
  ...requiresPermissions("retention:read"),
  summary: "List events whose retention period has ended",
  description:
    "Returns the events whose configured retention period has ended. Cleanup is on hold: their data is kept. Search, sorting, counting, and pagination run in D1.",
  request: { query: retentionDueListQuerySchema },
  responses: {
    ...ok("Due retention page.", retentionDueListResponseSchema),
    ...authErrors({ forbidden: "Requires retention:read." }),
  },
};
