import {
  eventSurveyGetRouteSchema,
  eventSurveyPutRouteSchema,
  eventSurveyResponseSchema,
} from "../../../../../../assets/shared/schemas/event-surveys";
import { requestDb, type AdminContext } from "../../../../../_lib/db/context";
import { json } from "../../../../../_lib/http";
import { openApiRoute } from "../../../../../_lib/openapi/route";
import { requireInternalSecret } from "../../../../../_lib/request";
import { readEventSurvey, saveEventSurveyAnswers } from "../../../../../_lib/services/event-surveys/respond";

/** The link is the credential and the answers are the person's own, so neither response is cached. */
function markSensitive(c: AdminContext): void {
  c.set?.("sensitive", true);
}

export const RegistrationSurveyGet = openApiRoute(
  eventSurveyGetRouteSchema,
  async (c: AdminContext, data) =>
    json(
      eventSurveyResponseSchema.parse(
        await readEventSurvey(requestDb(c), requireInternalSecret(c.env), data.params.token),
      ),
    ),
  markSensitive,
);

export const RegistrationSurveyPut = openApiRoute(
  eventSurveyPutRouteSchema,
  async (c: AdminContext, data) => {
    await saveEventSurveyAnswers(requestDb(c), requireInternalSecret(c.env), data.params.token, data.body.answers);
    return json({ success: true });
  },
  markSensitive,
);
