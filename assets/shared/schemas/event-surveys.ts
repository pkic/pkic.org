import { z } from "zod";
import { registrationManageTokenParamsSchema, successResponseSchema } from "./api-common";
import { formAnswerKeySchema } from "./form-management";
import { addPlacementIssues, formFieldDefinitionSchema, formPlacementSchema, formSubmissionWindowShape } from "./forms";
import { jsonResponse, requiredJsonBody } from "./openapi";
import { publicOperation } from "./route-contract";

/** A survey as the person holding its personal link sees it; nothing in it says who they are. */
export const eventSurveyResponseSchema = z.object({
  event: z.object({ name: z.string(), path: z.string() }),
  survey: z.object({
    title: z.string(),
    description: z.string().nullable(),
    fields: z.array(formFieldDefinitionSchema),
  }),
  window: z.object({
    state: z.enum(["scheduled", "open", "closed"]),
    opensAt: z.string().nullable(),
    closesAt: z.string().nullable(),
  }),
  /** Whether this person answered before; `answers` is then what they sent, and otherwise what their registration says. */
  answered: z.boolean(),
  answers: z.record(z.string(), z.unknown()),
  /** Per question, the choices this person made when registering. */
  firstOptions: z.record(z.string(), z.array(z.string())),
});
export type EventSurveyResponse = z.infer<typeof eventSurveyResponseSchema>;

export const eventSurveyAnswersSchema = z.strictObject({
  answers: z.record(formAnswerKeySchema, z.unknown()),
});

const surveyLinkErrors = {
  "404": { description: "The link does not open a survey." },
  "410": { description: "The link has expired." },
};

export const eventSurveyGetRouteSchema = {
  ...publicOperation(),
  tags: ["Registrations"],
  summary: "Open an event survey from a personal link",
  request: { params: registrationManageTokenParamsSchema },
  responses: {
    "200": jsonResponse("The survey and the answers so far.", eventSurveyResponseSchema),
    ...surveyLinkErrors,
  },
};

export const eventSurveyPutRouteSchema = {
  ...publicOperation(),
  tags: ["Registrations"],
  summary: "Save the one response a personal survey link gives",
  request: { params: registrationManageTokenParamsSchema, body: requiredJsonBody(eventSurveyAnswersSchema) },
  responses: {
    "200": jsonResponse("Answers saved.", successResponseSchema),
    ...surveyLinkErrors,
    "409": { description: "The survey is not open, or changed while it was being answered." },
    "422": { description: "An answer is missing or not accepted." },
  },
};

/** When an event's own form accepts responses. */
export const eventFormWindowUpdateSchema = z.strictObject(formSubmissionWindowShape).superRefine(addPlacementIssues);
export const eventFormWindowReadResponseSchema = z.object({ placement: formPlacementSchema });
export const eventFormWindowResponseSchema = successResponseSchema.extend({ placement: formPlacementSchema });
