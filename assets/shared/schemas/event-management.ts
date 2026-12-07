import { EVENT_PHASES } from "../event-phase";
import { addPlacementIssues } from "./forms";
import { eventParticipationSchema } from "./event-participation";
import { z } from "zod";
import { httpOrSameOriginUrlSchema, httpUrlSchema } from "./urls";
import { proposalSessionTypesSchema } from "./proposal-management";
import { eventIdSchema, slugPattern, trimmedString, utcInstantSchema } from "./api-common";
import { eventPresentationSettingsSchema } from "../event-presentation-settings";
import { eventDayDateSchema } from "./event-read-models";
import {
  eventProfileKeySchema,
  eventRegistrationPolicySchema,
  eventSourceModeSchema,
  eventVisibilitySchema,
  timeZoneSchema,
} from "./event-series";
import { groupIdSchema, groupReferenceSchema } from "./groups";
import { databaseIdSchema } from "./identifiers";
import { linksSchema } from "./links";
import { listQuerySchema, paginatedResponseSchema } from "./pagination";
import { attendanceTypeSchema, registrationLifecycleStatusSchema } from "./registration";
import { eventAttendanceAccessModeSchema } from "../event-attendance-access";
import { eventBadgeTemplateSchema } from "./event-badge-template";
import { eventPromotionDesignSchema } from "./event-promotion-design";
import { countryCodeSchema } from "../countries";
import { eventCitySchema, eventPlaceSchema } from "../event-place";
import { eventAttendanceSettingsSchema } from "../attendance-attribution";
import { eventInvitationMessageSchema } from "./event-invitation-message";
import { eventLiveChatSettingsSchema } from "../live-chat-retention";
import { eventProductionPartnerCreditsSchema, eventProductionPartnersSchema } from "./event-production-partners";

/**
 * D1-backed event profile catalog projection. The key remains a validated
 * event-profile identifier, while presentation labels and availability are
 * owned by the catalog rather than duplicated in each client.
 */
export const eventProfileCatalogItemSchema = z.object({
  key: z.string().trim().min(1).max(80),
  label: trimmedString(1, 160),
  description: z.string().trim().max(500).nullable(),
  standaloneEligible: z.boolean(),
});
export type EventProfileCatalogItem = z.infer<typeof eventProfileCatalogItemSchema>;
export const eventProfileCatalogResponseSchema = z.object({
  profiles: z.array(eventProfileCatalogItemSchema).max(100),
});

/**
 * Settings that are stored in dedicated event columns or in the canonical
 * event settings JSON. Custom settings may not shadow them. Frontend routes
 * remain publication metadata for Hugo-authored events and are never a
 * generic portal-event setting.
 */
export const EVENT_MANAGED_SETTING_KEYS = [
  "agenda",
  "attendance",
  "badgeTemplate",
  "promotionDesign",
  "forms",
  "frontend",
  "heroImageUrl",
  "invitationMessage",
  "invitationReminders",
  "liveChat",
  "productionPartners",
  "proposal",
  "venue",
  "virtualUrl",
] as const;

const eventManagedSettingKeySet = new Set<string>(EVENT_MANAGED_SETTING_KEYS);
const unsafeObjectKeys = new Set(["__proto__", "constructor", "prototype"]);

export function isEventCustomSettingKey(key: string): boolean {
  return !eventManagedSettingKeySet.has(key) && !unsafeObjectKeys.has(key);
}

export const eventCustomSettingsSchema = z
  .record(z.string().trim().min(1).max(80), z.unknown())
  .refine((settings) => Object.keys(settings).length <= 100, "At most 100 custom settings are allowed")
  .superRefine((settings, ctx) => {
    for (const key of Object.keys(settings)) {
      if (!isEventCustomSettingKey(key)) {
        ctx.addIssue({ code: "custom", path: [key], message: `'${key}' is managed by a dedicated event setting` });
      }
    }
  });

/** Zero disables attendee peer invitations; positive values bound each registered participant. */
export const attendeeInviteLimitSchema = z.number().int().min(0).max(50);

/** Event-specific cadence for automatic attendee invitation reminders. */
export const eventInvitationRemindersSchema = z.object({
  intervalDays: z.number().int().min(1).max(90),
  maxReminders: z.number().int().min(0).max(24),
});

/**
 * Shared event configuration. Individual route families compose this base
 * with their own policy dialect rather than duplicating the common fields.
 */
export const eventProposalSubmissionWindowSchema = z
  .object({
    opensAt: utcInstantSchema.nullable(),
    closesAt: utcInstantSchema.nullable(),
  })
  .superRefine(addPlacementIssues);

export const eventSettingsSchema = z.object({
  slug: z.string().trim().min(1).max(180).regex(slugPattern).optional(),
  confirmSlugChange: z.boolean().optional(),
  name: trimmedString(3, 180).optional(),
  timezone: timeZoneSchema.optional(),
  startsAt: utcInstantSchema.nullable().optional(),
  endsAt: utcInstantSchema.nullable().optional(),
  venue: trimmedString(2, 500).nullable().optional(),
  virtualUrl: httpUrlSchema.nullable().optional(),
  heroImageUrl: httpOrSameOriginUrlSchema.nullable().optional(),
  /** The event's own invitation wording; null restores the neutral default. */
  invitationMessage: eventInvitationMessageSchema.nullable().optional(),
  invitationReminders: eventInvitationRemindersSchema.nullable().optional(),
  city: eventCitySchema.nullable().optional(),
  country: countryCodeSchema.nullable().optional(),
  sessionTypes: proposalSessionTypesSchema.nullable().optional(),
  ...eventPresentationSettingsSchema.shape,
  registrationFormKey: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[a-z][a-z0-9-]*$/)
    .nullable()
    .optional(),
  proposalFormKey: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[a-z][a-z0-9-]*$/)
    .nullable()
    .optional(),
  registrationPolicy: eventRegistrationPolicySchema.optional(),
  visibility: eventVisibilitySchema.optional(),
  inviteLimitAttendee: attendeeInviteLimitSchema.optional(),
  settings: eventCustomSettingsSchema.optional(),
  badgeTemplate: eventBadgeTemplateSchema.nullable().optional(),
  promotionDesign: eventPromotionDesignSchema.nullable().optional(),
  /** How self check-ins are attributed to sessions; stored under `attendance` in the event settings. */
  attendance: eventAttendanceSettingsSchema.optional(),
  /** How long live rooms keep their attendee chat; stored under `liveChat` in the event settings. */
  liveChat: eventLiveChatSettingsSchema.optional(),
  /** Who helps produce the event and what each provides; null or an empty list removes them. */
  productionPartners: eventProductionPartnersSchema.nullable().optional(),
  userRetentionDays: z.number().int().positive().max(3650).optional(),
});
export type EventSettingsInput = z.infer<typeof eventSettingsSchema>;

/** Shared initial event identity and scheduling fields. */
export const eventCreateSchema = z.object({
  slug: z.string().trim().regex(slugPattern),
  name: trimmedString(3, 180),
  timezone: timeZoneSchema.default("UTC"),
  startsAt: utcInstantSchema.nullable().optional(),
  endsAt: utcInstantSchema.nullable().optional(),
  registrationMode: z.enum(["invite_only", "invite_or_open", "open"]).default("invite_or_open"),
  visibility: eventVisibilitySchema.default("invitation_only"),
  inviteLimitAttendee: attendeeInviteLimitSchema.default(5),
  venue: trimmedString(2, 500).nullable().optional(),
  virtualUrl: httpUrlSchema.nullable().optional(),
  city: eventSettingsSchema.shape.city,
  country: eventSettingsSchema.shape.country,
});
export type EventCreateInput = z.infer<typeof eventCreateSchema>;

/**
 * Canonical event fields shared by global management and group-context
 * projections. Context-specific contracts extend this base with ownership,
 * capabilities, and other view-specific data instead of copying the event
 * identity and scheduling shape.
 */
/** Whether the event's call for proposals takes submissions now, and the public form to submit through. */
export const eventProposalCallSchema = z.object({
  open: z.boolean(),
  path: z.string().nullable(),
  /** When an open call stops taking proposals; null when it is closed or has no end. */
  closesAt: utcInstantSchema.nullable(),
});
export type EventProposalCall = z.infer<typeof eventProposalCallSchema>;

export const eventResourceCoreSchema = z.object({
  participation: eventParticipationSchema.optional(),
  /** Event detail only, like `participation`; lists leave it out rather than query each row. */
  proposalCall: eventProposalCallSchema.optional(),
  id: eventIdSchema,
  slug: z.string(),
  name: z.string(),
  /** Existing event hero used by bounded discovery cards. */
  heroImageUrl: httpOrSameOriginUrlSchema.nullable().optional(),
  /** The event's own invitation wording for invitation cards, dialogs and emails; null uses the default. */
  invitationMessage: eventInvitationMessageSchema.nullable().optional(),
  timezone: z.string(),
  startsAt: z.string().nullable(),
  endsAt: z.string().nullable(),
  profileKey: eventProfileKeySchema.nullable(),
  sourceMode: eventSourceModeSchema.nullable(),
  registrationPolicy: eventRegistrationPolicySchema,
  visibility: eventVisibilitySchema,
  inviteLimitAttendee: attendeeInviteLimitSchema,
  /** Where the event takes place; composed for display only through `formatEventPlace`. */
  ...eventPlaceSchema.shape,
  /** Exact persisted D1 revision; clients must return it unchanged for compare-and-set writes. */
  updatedAt: z.string().min(1).max(40),
});
export type EventResourceCore = z.infer<typeof eventResourceCoreSchema>;

/**
 * Per-day state of the viewer's own registration, keyed by the event day's
 * calendar date. Each selected day carries its configured session access.
 *
 * `attendanceType` is how the viewer asked to attend that day; `state` says
 * whether they hold it. An in-person day still waiting for, or offered, a
 * seat is `waitlisted`, so "in person" alone never implies a seat.
 */
export const eventViewerDayStateSchema = z.enum(["registered", "waitlisted", "expired"]);
export const eventViewerDaySchema = z.object({
  date: eventDayDateSchema,
  attendanceType: attendanceTypeSchema,
  accessMode: eventAttendanceAccessModeSchema,
  state: eventViewerDayStateSchema,
});
export type EventViewerDay = z.infer<typeof eventViewerDaySchema>;

/**
 * The caller's own standing for an event, derived from their registration.
 * `waitlisted` is true when at least one in-person day is still waiting for,
 * or offered, a seat (day waitlist rows are the sole authoritative waitlist
 * state, and an accepted offer holds its seat); `days` mirrors that per day.
 * The viewer is null for anonymous callers and callers without an active registration.
 */
export const eventViewerStateSchema = z.object({
  registrationStatus: registrationLifecycleStatusSchema,
  waitlisted: z.boolean(),
  days: z.array(eventViewerDaySchema).max(31),
  /**
   * The registration's ticket still waits for payment, so the registration is not complete.
   * Absent in an event a device stored before tickets existed, which owes nothing.
   */
  paymentDue: z.boolean().default(false),
  /** That payment was made by a method that takes days and is on its way, so nothing more is asked. */
  paymentProcessing: z.boolean().default(false),
  /** A payment adjustment suspends badge and check-in access until the organizers review it. */
  paymentUnderReview: z.boolean().default(false),
  /** Whether any of the viewer's verified addresses, primary or secondary, is a work address. */
  holdsWorkAddress: z.boolean(),
});
export type EventViewerState = z.infer<typeof eventViewerStateSchema>;

/** Public/member-safe event representation; management configuration is deliberately absent. */
export const eventScannerAccessSchema = z.object({
  canScan: z.boolean(),
  sponsors: z.array(z.object({ id: z.string(), name: z.string() })),
});

export const eventAudienceDetailSchema = eventResourceCoreSchema
  .omit({ sourceMode: true, inviteLimitAttendee: true, updatedAt: true })
  .extend({
    accessLevel: z.enum(["public", "participant"]),
    links: linksSchema,
    /** The public page path for this event, when the event has one. */
    basePath: z.string().nullable(),
    /** The event's own decorative artwork for the event app's header; null uses the default. */
    motifUrl: z.string().nullable().default(null),
    scannerAccess: eventScannerAccessSchema.optional(),
    /** Discovery only; each contact request independently checks the exact live sponsor scope. */
    sponsorLeadAccess: z.boolean(),
    viewer: eventViewerStateSchema.nullable(),
    registrationPath: z.string().nullable().optional(),
    /** The owning group, for the event's team only: its workspace opens this event to them as the group's guest. */
    ownerGroupId: groupIdSchema.nullable().optional(),
  });
export type EventAudienceDetail = z.infer<typeof eventAudienceDetailSchema>;

/**
 * Event-management list projection for a caller holding live event read
 * permission. It extends the same canonical core as every other event
 * projection and adds ownership, source, and bounded registration aggregates
 * instead of restating the event identity in a separate management contract.
 */
export const eventManagementSummarySchema = eventResourceCoreSchema.extend({
  ownerGroupId: groupIdSchema.nullable(),
  ownerGroupName: z.string().nullable(),
  ownerGroupTypeLabel: z.string().nullable().default(null),
  sourcePath: z.string().nullable(),
  basePath: z.string().nullable(),
  totalRegistrations: z.number().int().nonnegative(),
  confirmedRegistrations: z.number().int().nonnegative(),
  pendingInvites: z.number().int().nonnegative(),
});
export type EventManagementSummary = z.infer<typeof eventManagementSummarySchema>;

export const EVENT_LIST_SORT_COLUMNS = ["name", "starts_at", "ends_at"] as const;
/**
 * Management callers may additionally sort by the registration aggregate.
 * The query contract accepts the superset because the caller's scope is only
 * known after authentication; the service rejects a management-only sort for
 * an audience caller rather than silently ignoring it.
 */
export const EVENT_MANAGEMENT_LIST_SORT_COLUMNS = [
  ...EVENT_LIST_SORT_COLUMNS,
  "registration_mode",
  "total_registrations",
] as const;
export const eventsListQuerySchema = listQuerySchema(EVENT_MANAGEMENT_LIST_SORT_COLUMNS).extend({
  visibility: eventVisibilitySchema.optional(),
  kind: z.enum(["standalone", "series"]).optional(),
  phase: z.enum(EVENT_PHASES).optional(),
  from: utcInstantSchema.optional(),
  to: utcInstantSchema.optional(),
  /**
   * The signed-in reader's open attendee invitations. `open`: events not yet
   * ended that invite the reader, who has not registered or declined; Home
   * shows one invitation card per event from it. `none`: every other event,
   * so a list beside those cards does not repeat them.
   */
  invitation: z.enum(["open", "none"]).optional(),
});
export type EventsListQuery = z.infer<typeof eventsListQuerySchema>;
/**
 * Scope-appropriate list payload. The management projection is attempted
 * first; audience rows fall through to the reduced public/member projection.
 * This mirrors `eventDetailResponseSchema`, so list and detail expose the same
 * two scopes through one contract each.
 */
export const eventsManagementListResponseSchema = paginatedResponseSchema("events", eventManagementSummarySchema);
export const eventsAudienceListResponseSchema = paginatedResponseSchema("events", eventAudienceDetailSchema);
export const eventsListResponseSchema = z.union([eventsManagementListResponseSchema, eventsAudienceListResponseSchema]);

export const eventManagementCapabilitySchema = z.enum(["read", "write", "manage"]);
export type EventManagementCapability = z.infer<typeof eventManagementCapabilitySchema>;

/** Full event-management read model for an authenticated event-scoped actor. */
export const eventDetailSchema = eventResourceCoreSchema.extend({
  scannerAccess: eventScannerAccessSchema.optional(),
  ownerGroupId: groupIdSchema.nullable(),
  seriesId: databaseIdSchema.nullable(),
  /** The public page path for this event, when the event has one. */
  basePath: z.string().nullable(),
  /** The event's own decorative artwork for the event app's header; null uses the default. */
  motifUrl: z.string().nullable().default(null),
  userRetentionDays: z.number().int().positive().nullable(),
  venue: z.string().nullable(),
  virtualUrl: httpUrlSchema.nullable(),
  heroImageUrl: httpOrSameOriginUrlSchema.nullable(),
  sessionTypes: proposalSessionTypesSchema.nullable(),
  links: linksSchema,
  /** Where a person registers, when the event's registration flow is open; never the event's base page. */
  registrationPath: z.string().nullable(),
  /** The stored production partners with each organization's current name, website and logo. */
  productionPartners: eventProductionPartnerCreditsSchema.default([]),
  settings: z.record(z.string(), z.unknown()),
  /** Effective deployment fallback when this event has no invitation reminder schedule. */
  inheritedInvitationReminders: z.object({ intervalDays: z.number().int(), maxReminders: z.number().int() }).optional(),
  capabilities: z.array(eventManagementCapabilitySchema).max(3),
});
export type EventDetail = z.infer<typeof eventDetailSchema>;
/** The selected group supplies its existing resource-management authority. */
export const eventDetailQuerySchema = z.object({ groupId: groupReferenceSchema.optional() });
export const eventManagementDetailResponseSchema = z.object({ event: eventDetailSchema });
export const eventDetailResponseSchema = z.object({ event: z.union([eventDetailSchema, eventAudienceDetailSchema]) });

/** Direct event updates always use optimistic concurrency. */
export const eventSettingsUpdateSchema = eventSettingsSchema.extend({
  proposalSubmissionWindow: eventProposalSubmissionWindowSchema.optional(),
  expectedUpdatedAt: z.string().min(1).max(40),
});
export type EventSettingsUpdateInput = z.infer<typeof eventSettingsUpdateSchema>;
