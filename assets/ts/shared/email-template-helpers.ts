import { eventVirtualRoomRoute } from "../../shared/event-participation-link";

export type TemplateHelperCategory = "Variables" | "Conditions" | "Buttons";

export interface TemplateHelperItem {
  category: TemplateHelperCategory;
  label: string;
  snippet: string;
  target?: "subject" | "body" | null;
}

// Default sample values used when no custom preview data is provided.
export const PREVIEW_DEFAULTS: Record<string, unknown> = {
  // Event
  eventName: "PKI Consortium Conference 2026",
  eventUrl: "https://pkic.org/events/2026/conference/",
  virtualRoomUrl: `https://pkic.org/portal/#${eventVirtualRoomRoute("conference")}`,
  eventTimezone: "America/New_York",
  eventStartsAt: "2026-10-01T09:00:00Z",
  eventEndsAt: "2026-10-03T17:00:00Z",
  presentationUploadDeadline: "September 24, 2026, 17:00 (America/New_York)",
  // Registrant
  firstName: "Jane",
  lastName: "Doe",
  email: "jane.doe@example.com",
  organizationName: "Example Corp",
  jobTitle: "Security Engineer",
  // Registration
  status: "registered",
  statusLabel: "Registered",
  registrationStatus: "registered",
  registrationStatusLabel: "Registered",
  isWaitlisted: true,
  hasDayWaitlist: true,
  hasActiveDayWaitlist: true,
  waitlistedDayCount: 1,
  attendanceType: "in_person",
  attendanceLabel: "In-person",
  manageUrl: "https://pkic.org/events/2026/conference/manage/?token=sample",
  myAgendaUrl: "https://pkic.org/portal/#/events/2026-conference/agenda",
  registrationUrl: "https://pkic.org/events/2026/conference/register/?invite=sample",
  invitationHeadline: "Join the people leading the PQC migration",
  invitationMessage: "Two days of **hands-on** sessions with the teams already migrating.",
  proposalUrl: "https://pkic.org/events/2026/conference/propose/?invite=sample",
  profileUrl: "https://pkic.org/events/2026/conference/speaker/manage/?token=sample",
  uploadUrl: "https://pkic.org/events/2026/conference/speaker/manage/?token=sample",
  finalStatus: "needs-work",
  decisionNote: "Please add concrete deployment constraints and success metrics.",
  acceptedTermsText: "I agree to the Code of Conduct.",
  waitlistOfferNotice: false,
  paymentDue: false,
  hasUnconfirmedVenueDay: true,
  hasWaitingVenueDay: true,
  hasOfferedVenueDay: false,
  hasExpiredVenueDay: false,
  // Day attendance
  dayAttendance: [
    {
      dayLabel: "Wednesday 1 October 2026",
      attendanceLabel: "In person",
      statusLabel: "Confirmed",
      statusNote: "confirmed",
    },
    {
      dayLabel: "Thursday 2 October 2026",
      attendanceLabel: "In person",
      statusLabel: "Waitlisted",
      statusNote: "waitlisted",
    },
  ],
  waitlistAlternatives: [
    { label: "Livestream Lounge", description: "Watch together at a partner venue", limited: true },
  ],
  // Custom answers
  customAnswerRows: [
    { label: "Session interests", displayValue: "Web PKI" },
    { label: "T-shirt size", displayValue: "M" },
  ],
  // Speaker / proposal
  proposalTitle: "Post-Quantum PKI in Practice",
  sessionTitle: "Post-Quantum PKI in Practice",
  promotionKitUrl: "https://example.org/portal/#/events/sample/promotion",
  proposalAbstract: "An exploration of PQC migration strategies for enterprise PKI.",
  speakerStatus: "accepted",
  speakerName: "Alex Example",
  declineReason: "I can no longer travel on those dates.",
  // Working group membership digest
  workingGroupName: "Post-Quantum Cryptography",
  recipientName: "Jane Doe",
  recipientRole: "chair",
  windowStart: "2026-09-21T00:00:00.000Z",
  windowEnd: "2026-09-28T00:00:00.000Z",
  joined: [{ name: "Sam Example", organizationName: "Example Corp" }],
  left: [{ name: "Robin Sample", organizationName: null }],
  hasJoined: true,
  hasLeft: true,
};

export const TEMPLATE_HELPERS: TemplateHelperItem[] = [
  // ── Variables ──────────────────────────────────────────────────────────────
  // Event
  { category: "Variables", label: "eventName", snippet: "{{eventName}}", target: "subject" },
  { category: "Variables", label: "eventUrl", snippet: "{{eventUrl}}", target: "body" },
  { category: "Variables", label: "virtualRoomUrl", snippet: "{{virtualRoomUrl}}", target: "body" },
  { category: "Variables", label: "eventTimezone", snippet: "{{eventTimezone}}", target: "body" },
  {
    category: "Variables",
    label: "presentationUploadDeadline",
    snippet: "{{#if presentationUploadDeadline}}Upload deadline: {{presentationUploadDeadline}}{{/if}}",
    target: "body",
  },
  // Registrant
  { category: "Variables", label: "firstName", snippet: "{{firstName}}" },
  { category: "Variables", label: "lastName", snippet: "{{lastName}}" },
  { category: "Variables", label: "email", snippet: "{{email}}" },
  { category: "Variables", label: "organizationName", snippet: "{{organizationName}}" },
  { category: "Variables", label: "jobTitle", snippet: "{{jobTitle}}" },
  // Registration
  { category: "Variables", label: "status", snippet: "{{status}}" },
  { category: "Variables", label: "statusLabel", snippet: "{{statusLabel}}" },
  { category: "Variables", label: "registrationStatus", snippet: "{{registrationStatus}}" },
  { category: "Variables", label: "registrationStatusLabel", snippet: "{{registrationStatusLabel}}" },
  { category: "Variables", label: "isWaitlisted", snippet: "{{isWaitlisted}}" },
  { category: "Variables", label: "hasActiveDayWaitlist", snippet: "{{hasActiveDayWaitlist}}" },
  { category: "Variables", label: "waitlistedDayCount", snippet: "{{waitlistedDayCount}}" },
  { category: "Variables", label: "attendanceType", snippet: "{{attendanceType}}" },
  { category: "Variables", label: "attendanceLabel", snippet: "{{attendanceLabel}}" },
  { category: "Variables", label: "manageUrl", snippet: "{{manageUrl}}" },
  { category: "Variables", label: "myAgendaUrl", snippet: "{{myAgendaUrl}}" },
  { category: "Variables", label: "registrationUrl", snippet: "{{registrationUrl}}" },
  { category: "Variables", label: "invitationHeadline", snippet: "{{invitationHeadline}}" },
  { category: "Variables", label: "invitationMessage", snippet: "{{invitationMessage}}" },
  { category: "Variables", label: "proposalUrl", snippet: "{{proposalUrl}}" },
  { category: "Variables", label: "profileUrl", snippet: "{{profileUrl}}" },
  { category: "Variables", label: "uploadUrl", snippet: "{{uploadUrl}}" },
  { category: "Variables", label: "acceptedTermsText", snippet: "{{acceptedTermsText}}" },
  // Speaker / proposal
  { category: "Variables", label: "proposalTitle", snippet: "{{proposalTitle}}" },
  { category: "Variables", label: "sessionTitle", snippet: "{{sessionTitle}}" },
  { category: "Variables", label: "promotionKitUrl", snippet: "{{promotionKitUrl}}" },
  { category: "Variables", label: "proposalAbstract", snippet: "{{proposalAbstract}}" },
  { category: "Variables", label: "speakerStatus", snippet: "{{speakerStatus}}" },
  { category: "Variables", label: "finalStatus", snippet: "{{finalStatus}}" },
  { category: "Variables", label: "decisionNote", snippet: "{{decisionNote}}" },

  // ── Conditions ────────────────────────────────────────────────────────────
  {
    category: "Conditions",
    label: "if firstName",
    snippet: "{{#if firstName}}{{firstName}}{{else}}Registrant{{/if}}",
    target: "body",
  },
  { category: "Conditions", label: "if eq status", snippet: '{{#if eq status "accepted"}}\n\n{{/if}}', target: "body" },
  {
    category: "Conditions",
    label: "if isWaitlisted",
    snippet: "{{#if isWaitlisted}}\n\n{{/if}}",
    target: "body",
  },
  {
    category: "Conditions",
    label: "if hasActiveDayWaitlist",
    snippet: "{{#if hasActiveDayWaitlist}}\n\n{{/if}}",
    target: "body",
  },
  {
    category: "Conditions",
    label: "if waitlistOfferNotice",
    snippet: "{{#if waitlistOfferNotice}}\n\n{{/if}}",
    target: "body",
  },
  {
    category: "Conditions",
    label: "if acceptedTermsText",
    snippet: "{{#if acceptedTermsText}}\n\n{{/if}}",
    target: "body",
  },
  { category: "Conditions", label: "else block", snippet: "{{#if condition}}\n\n{{else}}\n\n{{/if}}", target: "body" },
  { category: "Conditions", label: "unless", snippet: "{{#unless condition}}\n\n{{/unless}}", target: "body" },
  {
    category: "Conditions",
    label: "each customAnswerRows",
    snippet: "{{#each customAnswerRows}}\n**{{label}}:** {{displayValue}}\n{{/each}}",
    target: "body",
  },
  {
    category: "Conditions",
    label: "each dayAttendance",
    snippet:
      "{{#each dayAttendance}}\n- **{{dayLabel}}:** {{attendanceLabel}}{{#if statusNote}} — {{statusNote}}{{/if}}\n{{/each}}",
    target: "body",
  },

  // ── Buttons ───────────────────────────────────────────────────────────────
  {
    category: "Buttons",
    label: "Button",
    snippet: ":::button\n[Label →]({{url}})\n:::",
    target: "body",
  },
];
