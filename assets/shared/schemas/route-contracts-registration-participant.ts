import { z } from "zod";
import { databaseIdSchema } from "./identifiers";
import { requiresSession } from "./route-contract";
import { jsonResponse, requiredJsonBody } from "./openapi";
import {
  registrationManageReadResponseSchema,
  registrationManageSchema,
  registrationManageUpdateResponseSchema,
} from "./registration";

const params = z.object({ registrationId: databaseIdSchema });

export const registrationParticipantReadRouteSchema = {
  ...requiresSession(),
  tags: ["Registrations"],
  summary: "Read a registration owned by the signed-in identity",
  request: { params },
  responses: {
    "200": jsonResponse("Registration details.", registrationManageReadResponseSchema),
    "404": { description: "Registration not found." },
  },
};

export const registrationParticipantUpdateRouteSchema = {
  ...requiresSession(),
  tags: ["Registrations"],
  summary: "Update a registration owned by the signed-in identity",
  request: { params, body: requiredJsonBody(registrationManageSchema) },
  responses: {
    "200": jsonResponse("Registration updated.", registrationManageUpdateResponseSchema),
    "400": { description: "Invalid registration update." },
    "404": { description: "Registration not found." },
    "409": { description: "Registration state or capacity changed concurrently." },
  },
};
