import { buildPageInfo } from "../../../../../../../assets/shared/schemas/pagination";
import { formCommentsResponseSchema } from "../../../../../../../assets/shared/schemas/form-management";
import { eventFormCommentsRouteSchema } from "../../../../../../../assets/shared/schemas/route-contracts-forms";
import type { AdminContext } from "../../../../../../_lib/db/context";
import { json } from "../../../../../../_lib/http";
import { openApiRoute } from "../../../../../../_lib/openapi/route";
import { listEventFormComments } from "../../../../../../_lib/services/form-submissions";
import { requireEventForm, requireEventFormsPermission } from "../authorization";

export const EventFormCommentsGet = openApiRoute(eventFormCommentsRouteSchema, async (c: AdminContext, data) => {
  const { db, event } = await requireEventFormsPermission(c, data.params.eventSlug, "events:read");
  await requireEventForm(db, event.id, data.params.formKey);
  const { field, limit, offset } = data.query;
  const { comments, total } = await listEventFormComments(
    db,
    { formKey: data.params.formKey, eventSlug: event.slug },
    field,
    { limit, offset },
  );
  return json(
    formCommentsResponseSchema.parse({ comments, page: buildPageInfo(limit, offset, total, comments.length) }),
  );
});
