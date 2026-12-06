import { z } from "zod";
import { eventSlugParamsSchema, jsonErrorResponse } from "./api-common";
import { authErrors, requiresPermissions } from "./route-contract";

/** The largest participation download, in bytes. */
export const LIVE_PARTICIPATION_MAX_BYTES = 20 * 1024 * 1024;

export const liveParticipationExportRouteSchema = {
  ...requiresPermissions("events:write"),
  tags: ["Events"],
  summary: "Download who took part in each session's live room",
  request: { params: eventSlugParamsSchema },
  responses: {
    "200": {
      description:
        "One row per session and person the event's rooms still hold: chat messages, chat reactions, questions, question votes and poll answers, as counts",
      content: { "text/csv": { schema: z.string() } },
    },
    ...authErrors({ notFound: "Event unavailable" }),
    "413": jsonErrorResponse("The participation is larger than one download allows"),
  },
};
