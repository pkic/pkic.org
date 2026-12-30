import { buildEventEmailVariables } from "../../email/event-email-variables";
import {
  selectedOrAffiliationOrganizationNameSql,
  selectedOrAffiliationJobTitleSql,
} from "../identities/affiliation-projection";
import {
  personalPromotionImagePath,
  personalPromotionSharePath,
} from "../../../../assets/shared/personal-promotion-image";
import type { CountryCode } from "../../../../assets/shared/countries";
import type { EventRecord } from "../events";
import { batchFirst, batchRows } from "../../db/pagination";
import { AppError } from "../../errors";
import { prepareQueueEmailStatement } from "../../email/outbox";
import { emailPlainText } from "../../email/plain-text";
import { buildBadgeAttachment } from "../../email/attachments";
import {
  prepareAcceptedRegistrationTerms,
  decodeAcceptedRegistrationTerms,
  getCustomAnswerRows,
  type AcceptedRegistrationTermRow,
} from "../../utils/registration-email";
import { buildAttendanceEmailData, buildRegistrationEmailStatusData } from "../../utils/attendance";
import { buildRegistrationIcs, calendarConfirmedDays } from "../../utils/calendar";
import { generateSignedRsvpAddress } from "../../email/rsvp";
import { prepareRegistrationDayAttendance, type RegistrationDayAttendanceRow } from "../event-days";
import { prepareRegistrationDayWaitlist, type RegistrationDayWaitlistRow } from "./day-waitlist-queries";
import { prepareRegistrationByIdForEvent } from "./queries";
import type { DatabaseLike, StatementLike } from "../../types";
import type { UserProfilePatch } from "../users";
import { registrationRecipientEmailSql } from "./recipient-email";
import type { RegistrationRecord } from "./types";
import { registrationConfirmationUrl, registrationManagementEmailData } from "./capability-urls";
import { myAgendaPageUrl } from "../frontend-links";
import { formatCurrencyAmount } from "../../../../assets/shared/format-currency";
import { ticketPageUrl } from "../event-tickets/payment";
import { prepareTicketPaymentDue, type TicketPaymentDue } from "../event-tickets/registration-ticket";

interface UserRow {
  id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  organization_name: string | null;
  job_title: string | null;
}

export interface RegistrationStatusEmailEvent {
  id: string;
  source_mode?: "hugo" | "portal" | "integration" | null;
  slug: string;
  name: string;
  timezone: string;
  starts_at: string | null;
  ends_at: string | null;
  base_path: string | null;
  settings_json: string;
  /** Where the event takes place; the calendar invite falls back to it without a venue. */
  city?: string | null;
  country?: CountryCode | null;
  /** Whether the event has public pages; management always opens in the portal. */
  visibility: EventRecord["visibility"];
}

/** What an email says about a held day; a builder passing its own rows need not carry timestamps. */
type DayAttendanceForEmail = Array<{
  dayDate: string;
  attendanceType: string;
  label: string | null;
  optionLabel?: string | null;
  accessMode?: import("../../../../assets/shared/event-attendance-access").EventAttendanceAccessMode;
  waitlistAlternativeJson?: string | null;
  startsAt?: string | null;
  endsAt?: string | null;
}>;

interface RegistrationEmailOverrides {
  /** What the ticket owes once the write this email belongs to is made; undefined reads the stored ticket. */
  paymentDue?: TicketPaymentDue | null;
  registration?: RegistrationRecord;
  profilePatch?: UserProfilePatch;
  dayAttendance?: DayAttendanceForEmail;
  dayWaitlist?: RegistrationDayWaitlistRow[];
}

type RegistrationEmailContext = Awaited<ReturnType<typeof loadRegistrationEmailContext>>;

async function loadRegistrationEmailContext(
  db: DatabaseLike,
  event: Pick<RegistrationStatusEmailEvent, "id" | "source_mode">,
  registrationId: string,
  overrides: RegistrationEmailOverrides = {},
): Promise<{
  registration: RegistrationRecord;
  user: UserRow;
  dayAttendance: DayAttendanceForEmail;
  dayWaitlist: RegistrationDayWaitlistRow[];
  customAnswerRows: Awaited<ReturnType<typeof getCustomAnswerRows>>;
  acceptedTermsText: string;
  paymentDue: TicketPaymentDue | null;
}> {
  const selectedIdentity = overrides.registration ? "(SELECT id FROM email_identity)" : "r.registration_identity_id";
  const [registrationResult, userResult, attendanceResult, waitlistResult, termsResult, paymentResult] = await db.batch(
    [
      prepareRegistrationByIdForEvent(db, event.id, registrationId),
      db
        .prepare(`WITH email_identity AS (SELECT ? AS id) SELECT u.id, ${registrationRecipientEmailSql(selectedIdentity)} AS email,
            u.first_name, u.last_name, ${selectedOrAffiliationOrganizationNameSql(selectedIdentity, "u.id")} AS organization_name, ${selectedOrAffiliationJobTitleSql(selectedIdentity, "u.id")} AS job_title
       FROM registrations r JOIN users u ON u.id = r.user_id
       WHERE r.id = ? AND r.event_id = ?`)
        .bind(overrides.registration?.registration_identity_id ?? null, registrationId, event.id),
      prepareRegistrationDayAttendance(db, registrationId),
      prepareRegistrationDayWaitlist(db, registrationId),
      prepareAcceptedRegistrationTerms(db, registrationId),
      prepareTicketPaymentDue(db, registrationId),
    ],
  );
  const registration = overrides.registration ?? batchFirst<RegistrationRecord>(registrationResult);
  if (!registration) throw new AppError(404, "REGISTRATION_NOT_FOUND", "Registration not found");
  const storedUser = batchFirst<UserRow>(userResult);
  if (!storedUser) throw new AppError(404, "USER_NOT_FOUND", "Associated user record is missing");
  const patch = overrides.profilePatch;
  const user: UserRow = {
    ...storedUser,
    first_name: patch?.firstName === undefined ? storedUser.first_name : (patch.firstName ?? null),
    last_name: patch?.lastName === undefined ? storedUser.last_name : (patch.lastName ?? null),
  };
  const dayAttendance = overrides.dayAttendance ?? batchRows<RegistrationDayAttendanceRow>(attendanceResult);
  const dayWaitlist = overrides.dayWaitlist ?? batchRows<RegistrationDayWaitlistRow>(waitlistResult);
  const acceptedTermsText = decodeAcceptedRegistrationTerms(batchRows<AcceptedRegistrationTermRow>(termsResult));
  const customAnswerRows = await getCustomAnswerRows(db, {
    sourceId: registration.id,
    event: { id: event.id, source_mode: event.source_mode ?? null },
    formPlacementId: registration.form_placement_id,
    answersJson: registration.custom_answers_json,
  });
  // A cancelled registration owes nothing, whatever its ticket still says in this write.
  const paymentDue =
    registration.status === "cancelled"
      ? null
      : overrides.paymentDue === undefined
        ? (batchFirst<TicketPaymentDue>(paymentResult) ?? null)
        : overrides.paymentDue;
  return { registration, user, dayAttendance, dayWaitlist, customAnswerRows, acceptedTermsText, paymentDue };
}

/** The fields of the shared registration details block (`{{> reg_details}}`), as every registration email shows it. */
function registrationDetailsData(context: RegistrationEmailContext, recipientEmail: string) {
  const { registration, user, dayAttendance, dayWaitlist, customAnswerRows, acceptedTermsText, paymentDue } = context;
  const attendanceData = buildAttendanceEmailData(
    dayAttendance,
    dayWaitlist,
    registration.status === "cancelled" ? "cancelled" : paymentDue ? "payment_required" : undefined,
  );
  return {
    // An unpaid ticket leaves the registration incomplete, and every email with these details says so.
    paymentDue: Boolean(paymentDue),
    // A payment that takes days is on its way: the email says so and asks for nothing.
    paymentProcessing: paymentDue?.processing === 1,
    payNow: Boolean(paymentDue) && paymentDue?.processing !== 1,
    ticketPrice: paymentDue ? formatCurrencyAmount(paymentDue.amount, paymentDue.currency) : "",
    firstName: user.first_name ?? "",
    lastName: user.last_name ?? "",
    email: recipientEmail,
    organizationName: emailPlainText(user.organization_name ?? ""),
    jobTitle: user.job_title ?? "",
    attendanceLabel: attendanceData.attendanceLabel,
    dayAttendance: attendanceData.dayAttendance,
    ...attendanceData.venueDayStanding,
    waitlistAlternatives: attendanceData.waitlistAlternatives,
    dayWaitlist,
    customAnswerRows,
    acceptedTermsText: acceptedTermsText || undefined,
  };
}

/** The registration details block for one registration, for an email that is not about the registration itself. */
export async function registrationDetailsEmailData(
  db: DatabaseLike,
  event: Pick<RegistrationStatusEmailEvent, "id" | "source_mode">,
  registrationId: string,
) {
  const context = await loadRegistrationEmailContext(db, event, registrationId);
  return registrationDetailsData(context, context.user.email);
}

export interface RegistrationStatusEmailParams extends RegistrationEmailOverrides {
  event: RegistrationStatusEmailEvent;
  registrationId: string;
  appBaseUrl: string;
  templateKey: string;
  subject: string;
  noticeKind?: "status_update" | "waitlist_offer" | "admin_admit";
  /** The registration was cancelled because its ticket was not paid within the event's hold period. */
  unpaidRelease?: boolean;
  /** Override only for a deliberately selected pending/bounce fallback address. */
  recipientEmailOverride?: string;
  /** Stable operation identity for notification enqueueing across retried promotion batches. */
  outboxId?: string;
  idempotencyKey?: string;
}

export async function prepareRegistrationStatusEmail(
  db: DatabaseLike,
  params: RegistrationStatusEmailParams,
): Promise<{ outboxId: string; statement: StatementLike; manageUrl: string }> {
  const context = await loadRegistrationEmailContext(db, params.event, params.registrationId, params);
  const { registration, user, dayWaitlist } = context;
  const details = registrationDetailsData(context, params.recipientEmailOverride ?? user.email);
  const statusData = buildRegistrationEmailStatusData(registration.status, dayWaitlist);
  const recipientEmail = params.recipientEmailOverride ?? user.email;
  const managementEmailData = await registrationManagementEmailData(
    params.appBaseUrl,
    params.event,
    registration,
    recipientEmail,
  );
  const { manageUrl } = managementEmailData;
  const prepared = prepareQueueEmailStatement(db, {
    outboxId: params.outboxId,
    idempotencyKey: params.idempotencyKey,
    eventId: params.event.id,
    baseUrl: params.appBaseUrl,
    templateKey: params.templateKey,
    recipientEmail,
    recipientUserId: user.id,
    messageType: "transactional",
    subject: params.subject,
    data: {
      ...buildEventEmailVariables(params.event, params.appBaseUrl),
      ...details,
      attendanceSummary: details.dayAttendance.length
        ? details.dayAttendance
            .map((day) => `${day.dayLabel}: ${day.attendanceLabel}${day.statusNote ? ` — ${day.statusNote}` : ""}`)
            .join("; ")
        : details.attendanceLabel,
      ...statusData,
      ...managementEmailData,
      paymentUrl: ticketPageUrl(params.appBaseUrl, params.event.slug),
      myAgendaUrl: myAgendaPageUrl(params.appBaseUrl, params.event),
      shareUrl: null,
      waitlistOfferNotice: params.noticeKind === "waitlist_offer",
      adminAdmitNotice: params.noticeKind === "admin_admit",
      unpaidRelease: params.unpaidRelease === true,
    },
  });
  return { outboxId: prepared.id, statement: prepared.statement, manageUrl };
}

export async function queueRegistrationStatusEmail(
  db: DatabaseLike,
  params: RegistrationStatusEmailParams,
): Promise<{ outboxId: string; manageUrl: string }> {
  const prepared = await prepareRegistrationStatusEmail(db, params);
  await db.batch([prepared.statement]);
  return { outboxId: prepared.outboxId, manageUrl: prepared.manageUrl };
}

export interface RegistrationConfirmedEmailParams extends RegistrationEmailOverrides {
  event: RegistrationStatusEmailEvent;
  registrationId: string;
  appBaseUrl: string;
  recipientEmailOverride?: string;
  referralCode?: string | null;
  internalSigningSecret?: string;
  rsvpEmail?: string;
  outboxId?: string;
  idempotencyKey?: string;
}

/** Canonical confirmed-registration email, calendar, badge, and share payload. */
export async function prepareRegistrationConfirmedEmail(
  db: DatabaseLike,
  params: RegistrationConfirmedEmailParams,
): Promise<{ outboxId: string; statement: StatementLike; manageUrl: string }> {
  const context = await loadRegistrationEmailContext(db, params.event, params.registrationId, params);
  const { registration, user, dayAttendance, dayWaitlist } = context;
  const recipientEmail = params.recipientEmailOverride ?? user.email;
  const statusData = buildRegistrationEmailStatusData(registration.status, dayWaitlist);
  const managementEmailData = await registrationManagementEmailData(
    params.appBaseUrl,
    params.event,
    registration,
    recipientEmail,
  );
  const { manageUrl } = managementEmailData;
  const rsvpAddress = params.internalSigningSecret
    ? await generateSignedRsvpAddress(registration.id, params.internalSigningSecret, params.rsvpEmail)
    : undefined;
  const calendar = await buildRegistrationIcs(
    params.event,
    registration.id,
    manageUrl,
    calendarConfirmedDays(dayAttendance, dayWaitlist),
    params.appBaseUrl,
    rsvpAddress,
    recipientEmail,
    params.internalSigningSecret,
  );
  const shareUrl = params.referralCode
    ? `${params.appBaseUrl}${personalPromotionSharePath(params.referralCode)}`
    : null;
  const prepared = prepareQueueEmailStatement(db, {
    outboxId: params.outboxId,
    idempotencyKey: params.idempotencyKey,
    eventId: params.event.id,
    baseUrl: params.appBaseUrl,
    templateKey: "registration_confirmed",
    recipientEmail,
    recipientUserId: user.id,
    messageType: "transactional",
    subject: `Registration confirmed for ${params.event.name}`,
    attachments: params.referralCode
      ? [
          buildBadgeAttachment({
            badgeCode: params.referralCode,
            badgeType: "attendee",
            firstName: user.first_name ?? "",
            lastName: user.last_name ?? "",
          }),
        ]
      : undefined,
    data: {
      hasCalendarInvite: calendar.files.length > 0,
      ...buildEventEmailVariables(params.event, params.appBaseUrl),
      ...registrationDetailsData(context, recipientEmail),
      ...statusData,
      registrationId: registration.id,
      ...managementEmailData,
      paymentUrl: ticketPageUrl(params.appBaseUrl, params.event.slug),
      myAgendaUrl: myAgendaPageUrl(params.appBaseUrl, params.event),
      shareUrl,
      ...(shareUrl && params.referralCode
        ? {
            badgeImageUrl: `${params.appBaseUrl}${personalPromotionImagePath(params.referralCode)}`,
            linkedinShareUrl: `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(shareUrl)}`,
            twitterShareUrl: `https://twitter.com/intent/tweet?text=${encodeURIComponent(`I just registered for ${params.event.name} — join me! ${shareUrl}`)}`,
            blueskyShareUrl: `https://bsky.app/intent/compose?text=${encodeURIComponent(`I just registered for ${params.event.name} — join me!\n${shareUrl}`)}`,
            redditShareUrl: `https://www.reddit.com/submit?url=${encodeURIComponent(shareUrl)}&title=${encodeURIComponent(`Join me at ${params.event.name}`)}`,
          }
        : {}),
    },
    bounceAddress: rsvpAddress,
    calendar: {
      registrationId: registration.id,
      eventId: params.event.id,
      icsUid: calendar.uid,
      icsFiles: calendar.files,
      inlineContent: calendar.inlineContent,
    },
  });
  return { outboxId: prepared.id, statement: prepared.statement, manageUrl };
}

export interface RegistrationConfirmationEmailParams extends RegistrationEmailOverrides {
  event: RegistrationStatusEmailEvent;
  registrationId: string;
  appBaseUrl: string;
  recipientEmail?: string;
  confirmationTtlHours: number;
  subject?: string;
  kind?: "registration" | "email_change_confirmation";
  currentEmail?: string;
  newEmail?: string;
  outboxId?: string;
  idempotencyKey?: string;
}

export async function prepareRegistrationConfirmationEmail(
  db: DatabaseLike,
  params: RegistrationConfirmationEmailParams,
): Promise<{ outboxId: string; statement: StatementLike; confirmationUrl: string }> {
  const context = await loadRegistrationEmailContext(db, params.event, params.registrationId, params);
  const { registration, user, dayWaitlist } = context;
  const recipientEmail = params.recipientEmail ?? user.email;
  const statusData = buildRegistrationEmailStatusData("pending_email_confirmation", dayWaitlist);
  const kind = params.kind ?? "registration";
  const confirmationUrl = await registrationConfirmationUrl(
    params.appBaseUrl,
    params.event,
    registration,
    params.confirmationTtlHours,
  );
  const prepared = prepareQueueEmailStatement(db, {
    outboxId: params.outboxId,
    idempotencyKey: params.idempotencyKey,
    eventId: params.event.id,
    baseUrl: params.appBaseUrl,
    templateKey: kind === "registration" ? "registration_confirm_email" : "registration_email_change",
    recipientEmail,
    recipientUserId: user.id,
    messageType: "transactional",
    subject:
      params.subject ??
      (kind === "email_change_confirmation"
        ? `Confirm your new email address for ${params.event.name}`
        : `Confirm your email address for ${params.event.name}`),
    capabilityLinkValues: [confirmationUrl],
    data: {
      ...buildEventEmailVariables(params.event, params.appBaseUrl),
      ...registrationDetailsData(context, recipientEmail),
      ...statusData,
      registrationId: registration.id,
      paymentUrl: ticketPageUrl(params.appBaseUrl, params.event.slug),
      confirmationUrl,
      emailChangeConfirmation: kind === "email_change_confirmation",
      currentEmail: params.currentEmail,
      newEmail: params.newEmail,
      manageUrl: `${params.appBaseUrl}/events/${params.event.slug}/manage`,
      shareUrl: null,
    },
  });
  return { outboxId: prepared.id, statement: prepared.statement, confirmationUrl };
}

export interface RegistrationEmailChangeNoticeParams extends RegistrationEmailOverrides {
  event: RegistrationStatusEmailEvent;
  registrationId: string;
  appBaseUrl: string;
  currentEmail: string;
  newEmail: string;
}

/** Queues a non-authorizing security alert to the former login address. */
export async function prepareRegistrationEmailChangeNotice(
  db: DatabaseLike,
  params: RegistrationEmailChangeNoticeParams,
): Promise<{ outboxId: string; statement: StatementLike }> {
  const { user } = await loadRegistrationEmailContext(db, params.event, params.registrationId, params);
  const prepared = prepareQueueEmailStatement(db, {
    eventId: params.event.id,
    baseUrl: params.appBaseUrl,
    templateKey: "registration_email_change_notice",
    recipientEmail: params.currentEmail,
    recipientUserId: user.id,
    messageType: "transactional",
    subject: "Your account email change was requested",
    data: {
      ...buildEventEmailVariables(params.event, params.appBaseUrl),
      firstName: user.first_name ?? "",
      lastName: user.last_name ?? "",
      currentEmail: params.currentEmail,
      newEmail: params.newEmail,
      contactUrl: `${params.appBaseUrl}/contact/`,
    },
  });
  return { outboxId: prepared.id, statement: prepared.statement };
}

export async function queueRegistrationConfirmationEmail(
  db: DatabaseLike,
  params: RegistrationConfirmationEmailParams,
): Promise<{ outboxId: string; confirmationUrl: string }> {
  const prepared = await prepareRegistrationConfirmationEmail(db, params);
  await db.batch([prepared.statement]);
  return { outboxId: prepared.outboxId, confirmationUrl: prepared.confirmationUrl };
}
