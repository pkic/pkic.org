import { z } from "zod";
import { authErrors, ok, requiresPermissions } from "./route-contract";
import {
  booleanQueryFlagSchema,
  emailMessageTypeSchema,
  normalizedEmailSchema,
  successResponseSchema,
} from "./api-common";
import { databaseIdSchema } from "./identifiers";
import { listQuerySchema, paginatedResponseSchema } from "./pagination";

export const emailOutboxStatusSchema = z.enum([
  "queued",
  "sending",
  "sent",
  "delivered",
  "delivery_unknown",
  "failed",
  "retrying",
  "bounced",
  "cancelled",
]);

/**
 * What a request that sends one message right away can truthfully report:
 * the provider accepted it (`sent`), or it is not out yet and stays in the
 * outbox, which retries it on its own schedule (`delayed`).
 */
export const immediateEmailDeliverySchema = z.enum(["sent", "delayed"]);
export type ImmediateEmailDelivery = z.infer<typeof immediateEmailDeliverySchema>;

/**
 * The template key recorded for an outbox row that carries its own message.
 *
 * A row keyed this way resolves no stored template: its own subject and the
 * direct body queued with it are delivered exactly as written. `usesDirectBody`
 * on an outbox row reports the same thing to a reader of the queue.
 */
export const DIRECT_EMAIL_TEMPLATE_KEY = "__direct__";

/** Campaign rows already queued with a campaign UUID and recipient address remain readable and actionable. */
const legacyCampaignOutboxIdSchema = z
  .string()
  .max(291)
  .refine((id) => {
    const separator = id.indexOf(":");
    return (
      separator > 0 &&
      z.uuid().safeParse(id.slice(0, separator)).success &&
      normalizedEmailSchema.safeParse(id.slice(separator + 1)).success
    );
  });

export const emailOutboxIdSchema = z.union([databaseIdSchema, legacyCampaignOutboxIdSchema]);

export const EMAIL_OUTBOX_SORT_COLUMNS = ["recipient", "template", "status", "sendAfter", "createdAt"] as const;

export const emailOutboxQuerySchema = listQuerySchema(EMAIL_OUTBOX_SORT_COLUMNS).extend({
  status: emailOutboxStatusSchema.optional(),
  messageType: emailMessageTypeSchema.optional(),
  dueNow: booleanQueryFlagSchema.default(false),
});
export type EmailOutboxQuery = z.infer<typeof emailOutboxQuerySchema>;

export const emailOutboxProcessSchema = z.object({
  limit: z.number().int().positive().max(500).default(20),
  ids: z.array(emailOutboxIdSchema).min(1).max(100).optional(),
});

export const emailDeliveryProviderSchema = z.enum(["sendgrid", "cloudflare"]);
export type EmailDeliveryProvider = z.infer<typeof emailDeliveryProviderSchema>;

export const emailOutboxResetFailedSchema = z.object({
  ids: z.array(emailOutboxIdSchema).min(1).max(100),
  provider: emailDeliveryProviderSchema.optional(),
});

export const emailOutboxProcessResponseSchema = successResponseSchema.extend({
  processed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative().optional(),
});

export const emailOutboxResetFailedResponseSchema = successResponseSchema.extend({
  reset: z.number().int().nonnegative(),
  processed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});
export type EmailOutboxProcessResponse = z.infer<typeof emailOutboxProcessResponseSchema>;
export type EmailOutboxResetFailedResponse = z.infer<typeof emailOutboxResetFailedResponseSchema>;

export const emailOutboxRowSchema = z.object({
  id: emailOutboxIdSchema,
  eventSlug: z.string().nullable(),
  eventName: z.string().nullable(),
  templateKey: z.string(),
  templateVersion: z.number().nullable(),
  recipientEmail: z.string(),
  recipientName: z.string().nullable(),
  subject: z.string(),
  messageType: emailMessageTypeSchema,
  provider: z.string(),
  providerMessageId: z.string().nullable(),
  status: emailOutboxStatusSchema,
  attempts: z.number(),
  sendAfter: z.string(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  sentAt: z.string().nullable(),
  bccRecipientCount: z.number(),
  hasCalendarInvite: z.boolean(),
  hasBadgeAttachment: z.boolean(),
  usesDirectBody: z.boolean(),
  hasCustomText: z.boolean(),
});

export const emailOutboxResponseSchema = paginatedResponseSchema("outbox", emailOutboxRowSchema);

export type EmailOutboxRow = z.infer<typeof emailOutboxRowSchema>;
export type EmailOutboxResponse = z.infer<typeof emailOutboxResponseSchema>;
export type EmailOutboxStatus = z.infer<typeof emailOutboxStatusSchema>;

export const emailOutboxProcessRouteSchema = {
  tags: ["Email"],
  "x-pkic-auth": { required: true, scopes: ["email:read", "email:manage"] },
  summary: "Process a bounded email-outbox selection",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: emailOutboxProcessSchema } },
    },
  },
  responses: {
    "200": {
      description: "Bounded outbox processing result.",
      content: { "application/json": { schema: emailOutboxProcessResponseSchema } },
    },
    "401": { description: "Staff session required." },
    "403": { description: "email:read and email:manage permissions required." },
    "409": { description: "Authorization changed while processing." },
  },
};

export const emailOutboxResetFailedRouteSchema = {
  tags: ["Email"],
  "x-pkic-auth": { required: true, scopes: ["email:read", "email:manage"] },
  summary: "Reset and process selected failed email-outbox rows",
  description:
    "Retries selected failed or delivery-unknown messages. Selecting a provider also allows retrying bounced messages and messages already waiting for a retry. Cloudflare retries only transactional messages.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: emailOutboxResetFailedSchema } },
    },
  },
  responses: {
    "200": {
      description: "Selected reset and processing result.",
      content: { "application/json": { schema: emailOutboxResetFailedResponseSchema } },
    },
    "401": { description: "Staff session required." },
    "403": { description: "email:read and email:manage permissions required." },
    "409": { description: "Authorization changed or the selected provider is unavailable." },
  },
};

export const emailOutboxDetailResponseSchema = z.object({
  message: emailOutboxRowSchema.extend({
    bodyContent: z.string().nullable(),
    customText: z.string().nullable(),
    /** The attached files: their names as sent, or before sending the planned files, without extensions yet. */
    attachments: z.array(z.object({ name: z.string() })),
    attachmentNamesFinal: z.boolean(),
  }),
});
export const emailOutboxDetailRouteSchema = {
  tags: ["Email"],
  ...requiresPermissions("email:read"),
  summary: "Read email delivery details",
  request: { params: z.object({ id: emailOutboxIdSchema }) },
  responses: {
    ...ok("Email delivery details.", emailOutboxDetailResponseSchema),
    ...authErrors({ notFound: "Email message not found." }),
  },
};
