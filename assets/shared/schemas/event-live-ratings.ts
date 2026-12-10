import { z } from "zod";
import { eventSlugParamsSchema, jsonErrorResponse } from "./api-common";
import { authErrors, requiresPermissions } from "./route-contract";

/** The largest ratings download, in bytes. */
export const LIVE_RATINGS_MAX_BYTES = 20 * 1024 * 1024;

export const liveRatingsExportRouteSchema = {
  ...requiresPermissions("events:write"),
  tags: ["Events"],
  summary: "Download how attendees rated each live session, with what they wrote",
  request: { params: eventSlugParamsSchema },
  responses: {
    "200": {
      description:
        "One row per rated session with its counts and average, each followed by one row per comment its room still holds; no comment names its author",
      content: { "text/csv": { schema: z.string() } },
    },
    ...authErrors({ notFound: "Event unavailable" }),
    "413": jsonErrorResponse("The ratings are larger than one download allows"),
  },
};
