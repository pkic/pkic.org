import { openApiRoute } from "../../../../../_lib/openapi/route";
import { json } from "../../../../../_lib/http";
import { requireEventPermission } from "../authorization";
import { uploadSessionTranscript } from "../../../../../_lib/services/event-agenda/session-transcripts";
import { sessionTranscriptUploadRouteSchema } from "../../../../../../assets/shared/schemas/route-contracts-session-transcripts";

export const SessionTranscriptUpload = openApiRoute(sessionTranscriptUploadRouteSchema, async (c, data) => {
  const { db, event, actor } = await requireEventPermission(c, data.params.eventSlug, "agenda:write");
  return json(
    await uploadSessionTranscript(
      db,
      { eventId: event.id, occurrenceId: data.params.occurrenceId, actor },
      data.body.markdown,
    ),
  );
});
