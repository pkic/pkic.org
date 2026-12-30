import { liveRatingsExportRouteSchema } from "../../../../../../assets/shared/schemas/event-live-ratings";
import { csvResponse } from "../../../../../_lib/csv";
import { markResponseSensitive, type AdminContext } from "../../../../../_lib/db/context";
import { openApiRoute } from "../../../../../_lib/openapi/route";
import { exportEventLiveRatings } from "../../../../../_lib/services/live-session/ratings-export";
import { requireEventPermission } from "../authorization";

/** An organizer downloads how attendees rated each live session, with the comments the rooms still hold. */
export const LiveRatingsExportGet = openApiRoute(liveRatingsExportRouteSchema, async (c: AdminContext, data) => {
  markResponseSensitive(c);
  const { db, event, actor } = await requireEventPermission(c, data.params.eventSlug, "events:write");
  return csvResponse(await exportEventLiveRatings(db, c.env, actor, event.id), `${event.slug}-live-ratings.csv`);
});
