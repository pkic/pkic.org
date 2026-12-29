import { z } from "zod";
import { successResponseSchema, utcInstantSchema } from "./api-common";
import { databaseIdSchema } from "./identifiers";
import { ok, publicOperation, requiresSession } from "./route-contract";

export const deviceCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .transform((value) => value.replace(/[ -]/g, ""))
  .pipe(z.string().regex(/^[A-HJ-NP-Z2-9]{8}$/, "Enter the eight-character code shown on your other device"));
export const deviceLookupSchema = z.object({ code: deviceCodeSchema }).strict();
export const deviceDecisionSchema = deviceLookupSchema.extend({
  decision: z.enum(["approve", "decline"]),
  expectedSessionId: databaseIdSchema,
});
export const deviceParamsSchema = z.object({ id: databaseIdSchema });
export const deviceRequestResponseSchema = successResponseSchema.extend({
  code: deviceCodeSchema,
  expiresAt: utcInstantSchema,
});
export const devicePreviewResponseSchema = successResponseSchema.extend({
  id: databaseIdSchema,
  device: z.string(),
  expiresAt: utcInstantSchema,
  account: z.email(),
  approvingSessionId: databaseIdSchema,
});
export const deviceStatusResponseSchema = successResponseSchema.extend({
  status: z.enum(["pending", "approved", "declined", "expired", "consumed"]),
});
export const ownedDeviceResponseSchema = devicePreviewResponseSchema.extend({ active: z.boolean() });
const tags = ["Authentication"];
export const deviceCreateRouteSchema = {
  ...publicOperation(),
  tags,
  summary: "Request sign-in from another device",
  responses: ok("A short-lived code; only this browser can collect approval.", deviceRequestResponseSchema),
};
export const devicePreviewRouteSchema = {
  ...requiresSession(),
  tags,
  summary: "Review a device sign-in request",
  request: { body: { content: { "application/json": { schema: deviceLookupSchema } }, required: true } },
  responses: ok("Device and approving account, requiring explicit confirmation.", devicePreviewResponseSchema),
};
export const deviceDecisionRouteSchema = {
  ...requiresSession(),
  tags,
  summary: "Approve or decline a device sign-in",
  request: {
    params: deviceParamsSchema,
    body: { content: { "application/json": { schema: deviceDecisionSchema } }, required: true },
  },
  responses: ok("Decision recorded once.", successResponseSchema),
};
export const deviceCollectRouteSchema = {
  ...publicOperation(),
  tags,
  summary: "Collect device approval in the requesting browser",
  responses: ok("Approval status; an approved request establishes a session cookie once.", deviceStatusResponseSchema),
};
export const deviceCancelRouteSchema = {
  ...publicOperation(),
  tags,
  summary: "Cancel this browser's device request",
  responses: ok("Request canceled.", successResponseSchema),
};
export const deviceRevokeRouteSchema = {
  ...requiresSession(),
  tags,
  summary: "End an approved device session",
  request: { params: deviceParamsSchema },
  responses: ok("The account's approved session has ended.", successResponseSchema),
};
export const deviceReadRouteSchema = {
  ...requiresSession(),
  tags,
  summary: "Recover an owned device's sign-in controls",
  request: { params: deviceParamsSchema },
  responses: ok("The approving account's device and current session state.", ownedDeviceResponseSchema),
};
