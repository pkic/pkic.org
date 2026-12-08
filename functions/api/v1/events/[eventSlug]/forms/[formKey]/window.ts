import {
  eventFormWindowReadResponseSchema,
  eventFormWindowResponseSchema,
} from "../../../../../../../assets/shared/schemas/event-surveys";
import {
  eventFormWindowGetRouteSchema,
  eventFormWindowPatchRouteSchema,
} from "../../../../../../../assets/shared/schemas/route-contracts-forms";
import type { AdminContext } from "../../../../../../_lib/db/context";
import { AppError } from "../../../../../../_lib/errors";
import { json } from "../../../../../../_lib/http";
import { openApiRoute } from "../../../../../../_lib/openapi/route";
import { findFormPlacement, updateManagedFormPlacement } from "../../../../../../_lib/services/forms";
import { guardedEventFormsDatabase, requireEventForm, requireEventFormsPermission } from "../authorization";

async function requireOwnWindow(db: Parameters<typeof requireEventForm>[0], eventId: string, formKey: string) {
  const { form } = await requireEventForm(db, eventId, formKey, { ownedOnly: true });
  const placement = await findFormPlacement(db, form.id, { contextType: "event", contextRef: eventId });
  if (!placement || placement.ownerGroupId !== null)
    throw new AppError(404, "FORM_PLACEMENT_NOT_FOUND", "Form placement not found");
  return { form, placement };
}

export const EventFormWindowGet = openApiRoute(eventFormWindowGetRouteSchema, async (c: AdminContext, data) => {
  const { db, event } = await requireEventFormsPermission(c, data.params.eventSlug, "events:read");
  const { placement } = await requireOwnWindow(db, event.id, data.params.formKey);
  return json(eventFormWindowReadResponseSchema.parse({ placement }));
});

/** When the event's own form accepts responses. A group's form is scheduled by that group. */
export const EventFormWindowPatch = openApiRoute(eventFormWindowPatchRouteSchema, async (c: AdminContext, data) => {
  const { actor, context, db, event } = await requireEventFormsPermission(c, data.params.eventSlug, "events:write");
  const { form, placement } = await requireOwnWindow(db, event.id, data.params.formKey);
  const updated = await updateManagedFormPlacement(
    guardedEventFormsDatabase(db, actor, context),
    actor.id,
    form.id,
    placement.id,
    data.body,
    { type: "event", id: event.id },
  );
  return json(eventFormWindowResponseSchema.parse({ success: true, placement: updated }));
});
