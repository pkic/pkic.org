import { liveParticipationExportRouteSchema } from "../../../../../../assets/shared/schemas/event-live-participation";
import { csvResponse } from "../../../../../_lib/csv";
import { markResponseSensitive, type AdminContext } from "../../../../../_lib/db/context";
import { openApiRoute } from "../../../../../_lib/openapi/route";
import { exportEventLiveParticipation } from "../../../../../_lib/services/live-session/participation-export";
import { requireEventPermission } from "../authorization";

/** An organizer downloads who took part in each session's live room, while the rooms still hold it. */
export const LiveParticipationExportGet = openApiRoute(
  liveParticipationExportRouteSchema,
  async (c: AdminContext, data) => {
    markResponseSensitive(c);
    const { db, event, actor } = await requireEventPermission(c, data.params.eventSlug, "events:write");
    return csvResponse(
      await exportEventLiveParticipation(db, c.env, actor, event.id),
      `${event.slug}-live-participation.csv`,
    );
  },
);
