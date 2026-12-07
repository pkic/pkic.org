import { liveQuestionsExportRouteSchema } from "../../../../../../assets/shared/schemas/event-live-questions";
import { csvResponse } from "../../../../../_lib/csv";
import { markResponseSensitive, type AdminContext } from "../../../../../_lib/db/context";
import { openApiRoute } from "../../../../../_lib/openapi/route";
import { exportEventLiveQuestions } from "../../../../../_lib/services/live-session/questions-export";
import { requireEventPermission } from "../authorization";

/** An organizer downloads the questions asked in the event's live sessions, with their answers. */
export const LiveQuestionsExportGet = openApiRoute(liveQuestionsExportRouteSchema, async (c: AdminContext, data) => {
  markResponseSensitive(c);
  const { db, event, actor } = await requireEventPermission(c, data.params.eventSlug, "events:write");
  return csvResponse(await exportEventLiveQuestions(db, actor, event.id), `${event.slug}-live-questions.csv`);
});
