import { eventSlugParamsSchema } from "./api-common";
import { databaseIdSchema } from "./identifiers";
import { ok, authErrors, requiresPermissions } from "./route-contract";
import { sessionTranscriptUploadRequestSchema, sessionTranscriptVersionSchema } from "./session-transcripts";
import { z } from "zod";

const params = eventSlugParamsSchema.extend({ occurrenceId: databaseIdSchema });
export const sessionTranscriptUploadRouteSchema = {
  tags: ["Session transcripts"],
  ...requiresPermissions("agenda:write"),
  summary: "Store a reviewed session transcript as the session's next version",
  request: {
    params,
    body: { required: true, content: { "application/json": { schema: sessionTranscriptUploadRequestSchema } } },
  },
  responses: {
    ...authErrors({ notFound: "Session not found", badRequest: "Invalid transcript" }),
    ...ok("Stored transcript version", z.object({ version: sessionTranscriptVersionSchema })),
  },
};
