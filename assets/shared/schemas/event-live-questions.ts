import { z } from "zod";
import { eventSlugParamsSchema, jsonErrorResponse } from "./api-common";
import { authErrors, requiresPermissions } from "./route-contract";

/** The largest question download, in bytes. */
export const LIVE_QUESTIONS_MAX_BYTES = 20 * 1024 * 1024;

/** The most questions and answers one download reads. */
export const LIVE_QUESTIONS_MAX_ROWS = 20_000;

export const liveQuestionsExportRouteSchema = {
  ...requiresPermissions("events:write"),
  tags: ["Events"],
  summary: "Download the questions asked in each live session, with their answers",
  request: { params: eventSlugParamsSchema },
  responses: {
    "200": {
      description:
        "One row per question, each followed by one row per written answer; the author of an anonymous question is not named",
      content: { "text/csv": { schema: z.string() } },
    },
    ...authErrors({ notFound: "Event unavailable" }),
    "413": jsonErrorResponse("The questions are larger than one download allows"),
  },
};
