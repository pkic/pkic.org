import { registerPromotionRoutes } from "./register-promotion-routes";
import { registerRecordingRoutes } from "./register-recording-routes";
import { SpeakerProfileReviewsGet, SpeakerProfileApprovalPost } from "./agenda/speaker-profiles";
import { registerScanningRoutes } from "./register-scanning-routes";
import { registerEventManagementAuthentication } from "./register-event-management-authentication";
import { AgendaRoomsOrderPost } from "./agenda/rooms";
import { LocationLiveStreamGet, LocationLiveStreamPut, VirtualRoomGet } from "./agenda/streams";
import { AgendaBreaksPost } from "./agenda/breaks";
import { LiveProgramGet, LiveProgramPost } from "./agenda/live-program";
import { LiveOverlayAccessPost } from "./agenda/live-overlays";
import { LiveRoomOutputsGet, LiveRoomOutputsPut } from "./agenda/live-room-outputs";
import { LivePollResultsGet } from "./agenda/live-poll-results";
import { SessionPopularityReportGet } from "./agenda/session-popularity-report";
import { LiveChatArchiveExportGet, LiveChatEraseDelete } from "./agenda/live-chat-archive";
import { LiveParticipationExportGet } from "./agenda/live-participation";
import { LiveQuestionsExportGet } from "./agenda/live-questions";
import { LiveRatingsExportGet } from "./agenda/live-ratings";
import { EventScreenPairingPost, EventScreensGet } from "./screens";
import { AgendaSponsorChoicesGet } from "./agenda/sponsors";
import { registerAgendaReadRoutes } from "./agenda/register-read-routes";
import sessionPresentationsRouter from "./agenda/session-presentations-router";
import { SessionTranscriptUpload } from "./agenda/session-transcripts";
import {
  AppearanceOverridesGet,
  AppearanceOverrideRequestPost,
  AppearanceOverrideReviewPost,
} from "./agenda/appearance-overrides";
import {
  AgendaTransferExportGet,
  AgendaTransferReviewPost,
  AgendaTransferApplyPost,
  AgendaTransferIdentitiesGet,
} from "./agenda/transfer";
import { SessionRoomRecommendationsGet } from "./room-recommendations";
import { SessionDemandReportGet, SessionDemandReportExportGet } from "./session-demand-report";
import {
  AgendaContentsGet,
  AgendaContentCreate,
  AgendaContentPatch,
  AgendaContentPlace,
  AgendaOccurrencePlace,
  AgendaContentCopy,
} from "./agenda/content";
import {
  SessionInvitationPut,
  SessionDelegationPut,
  SessionInviteesGet,
  SessionManagementInfoGet,
  ManagedSessionsGet,
} from "./session-management";
import { Hono } from "hono";
import { fromHono } from "chanfana";
import { methodNotAllowed } from "../../../../_lib/http";
import { EventFormsCreatePost, EventFormsListGet } from "./forms";
import { EventFormPlacementGet } from "./forms/placements";
import { EventsEventSlugInvitesPost } from "./invites";
import { EventInvitationDeclinePost, EventInvitationRemindersPost } from "./invitation-responses";
import { EventProposalsListGet, EventsEventSlugProposalsPost } from "./proposals";
import { EventsEventSlugRegistrationsPost } from "./registrations";
import { EventSpeakerInvitationsPost } from "./speakers/invitations";
import { EventProposalSpeakersListGet } from "./speakers";
import { TermsGet } from "./terms";
import { EventSponsorTiersGet, EventSponsorTiersPut } from "./sponsors/tiers";
import { EventDetailGet } from "./index";
import { EventSettingsPatch } from "./settings";
import { EventHeroImageGet, EventHeroImagePost, EventMotifGet } from "./images";
import {
  EventLiveOverlayLayoutDelete,
  EventLiveOverlayLayoutPut,
  EventLiveOverlayLayoutsGet,
  EventLiveOverlayPositionsDelete,
  EventLiveOverlayPositionsPut,
} from "./live-overlay-layouts";
import { EventLiveStudioSetupGet, EventLiveStudioSetupPut } from "./live-studio-setup";
import { EventDaysGet, EventDaysPut } from "./days";
import { registerTicketOrganizationRoutes } from "./ticket-organizations";
import { registerTicketRoutes } from "./tickets";
import { registerEventClassifierRoutes } from "./classifiers";
import { registerUnfinishedRegistrationRoutes } from "./unfinished-registrations";
import { EventTeamRoleCandidatesList, EventTeamRosterList, EventTeamRoleCreate, EventTeamRolesList } from "./roles";
import { EventTeamRoleDelete } from "./roles/[roleAssignmentId]";
import { EventPromotersList } from "./promoters";
import { EventPresentationArchiveGet } from "./presentations/archive";
import { EventAnalyticsGet } from "./analytics";
import {
  AgendaSettingsPost,
  AgendaRoomCreate,
  AgendaRoomUpdate,
  AgendaOccurrenceCreate,
  AgendaOccurrencePatch,
  AgendaSessionHistory,
  AgendaStaffing,
  AgendaAllocation,
  AgendaPublication,
  AgendaImport,
} from "./agenda";
import { EventAttendanceGet, SessionAttendancePeopleGet } from "./attendance";
import { registerSponsorLeadRoutes } from "./register-sponsor-lead-routes";
import { registerAttendanceRoutes } from "./register-attendance-routes";
import { AgendaScheduleReviewPost, AgendaScheduleApplyPost } from "./agenda/schedule";
import {
  EventWebPushConfigurationGet,
  EventWebPushStatusGet,
  EventWebPushRegisterPost,
  EventWebPushRevokeDelete,
} from "./web-push";
import {
  SessionParticipationPut,
  PersonalAgendaGet,
  PersonalAgendaProgramGet,
  SessionVirtualRoomGet,
  SessionParticipationReviewPut,
  SessionBookingsGet,
  SessionHoldPost,
  SessionHoldsGet,
  SessionHoldDelete,
} from "./participation";
import {
  EventBadgeCreate,
  EventBadgeCurrentPut,
  EventBadgeDelete,
  EventBadgeAttendeesGet,
  EventBadgesGet,
  EventBadgeGet,
  EventBadgePrint,
  EventBadgeLabel,
  EventBadgeLabelBatch,
  EventBadgePrintingGet,
} from "./badges";
import {
  AgendaCalendarRotatePost,
  AgendaCalendarCurrentGet,
  AgendaCalendarRevokeDelete,
  AgendaCalendarFeedGet,
  AgendaCalendarSettingsGet,
  AgendaCalendarSettingsPut,
} from "./agenda-calendar";
import emailRouter from "./email/router";
import proposals_Router from "./proposals/router";
import registrations_Router from "./registrations/router";
import eventForms_Router from "./forms/[formKey]/router";
import type { RequestDbContext } from "../../../../_lib/db/context";
import { publicReadRoute } from "../../../../_lib/cache/public-read";

const app = new Hono<RequestDbContext>();
export const openapi = fromHono(app);

// The resolved active placement is intentionally public and must be mounted
// before the authenticated event-form management subtree.
openapi.get("/forms/placements/:purpose", EventFormPlacementGet);

registerEventManagementAuthentication(app);

openapi.get("/forms", EventFormsListGet);
openapi.post("/forms", EventFormsCreatePost);
openapi.route("/forms/:formKey", eventForms_Router);
openapi.post("/invites", EventsEventSlugInvitesPost);
openapi.post("/invites/:inviteId/decline", EventInvitationDeclinePost);
openapi.post("/invites/:inviteId/reminders", EventInvitationRemindersPost);
openapi.post("/proposals", EventsEventSlugProposalsPost);
openapi.get("/proposals", EventProposalsListGet);
openapi.post("/registrations", EventsEventSlugRegistrationsPost);
openapi.post("/speakers/invitations", EventSpeakerInvitationsPost);
openapi.get("/speakers", EventProposalSpeakersListGet);
openapi.get("/terms", TermsGet);
openapi.get("/sponsors/tiers", EventSponsorTiersGet);
openapi.put("/sponsors/tiers", EventSponsorTiersPut);
openapi.get("/team", EventTeamRosterList);
openapi.get("/roles", EventTeamRolesList);
openapi.get("/roles/candidates", EventTeamRoleCandidatesList);
openapi.post("/roles", EventTeamRoleCreate);
openapi.delete("/roles/:roleAssignmentId", EventTeamRoleDelete);
openapi.get("/promoters", EventPromotersList);
openapi.get("/presentations/archive", EventPresentationArchiveGet);
openapi.get("/analytics", EventAnalyticsGet);
registerRecordingRoutes(openapi);
registerAgendaReadRoutes(openapi);
openapi.post("/agenda/settings", AgendaSettingsPost);
openapi.get("/agenda/occurrences/:occurrenceId/room-recommendations", SessionRoomRecommendationsGet);
openapi.get("/agenda/reports/demand", SessionDemandReportGet);
openapi.get("/agenda/reports/demand/exports", SessionDemandReportExportGet);
openapi.get("/agenda/reports/popularity", SessionPopularityReportGet);
openapi.get("/agenda/chat/exports", LiveChatArchiveExportGet);
openapi.get("/agenda/participation/exports", LiveParticipationExportGet);
openapi.get("/agenda/questions/exports", LiveQuestionsExportGet);
openapi.get("/agenda/ratings/exports", LiveRatingsExportGet);
openapi.delete("/agenda/chat", LiveChatEraseDelete);
openapi.post("/agenda/rooms", AgendaRoomCreate);
openapi.post("/agenda/rooms/order", AgendaRoomsOrderPost);
openapi.put("/agenda/rooms/:roomId", AgendaRoomUpdate);
openapi.get("/agenda/rooms/:roomId/stream", LocationLiveStreamGet);
openapi.put("/agenda/rooms/:roomId/stream", LocationLiveStreamPut);
openapi.get("/agenda/streams", VirtualRoomGet);
openapi.post("/agenda/occurrences", AgendaOccurrenceCreate);
openapi.post("/agenda/breaks", AgendaBreaksPost);
openapi.get("/agenda/sponsors", AgendaSponsorChoicesGet);
openapi.patch("/agenda/occurrences/:occurrenceId", AgendaOccurrencePatch);
openapi.post("/agenda/occurrences/:occurrenceId/history", AgendaSessionHistory);
openapi.get("/agenda/occurrences/:occurrenceId/appearance-overrides", AppearanceOverridesGet);
openapi.post("/agenda/occurrences/:occurrenceId/appearance-overrides", AppearanceOverrideRequestPost);
openapi.post(
  "/agenda/occurrences/:occurrenceId/appearance-overrides/:requestId/decisions",
  AppearanceOverrideReviewPost,
);
openapi.route("/agenda/occurrences/:occurrenceId/materials/presentations", sessionPresentationsRouter);
openapi.post("/agenda/occurrences/:occurrenceId/materials/transcripts", SessionTranscriptUpload);

openapi.post("/agenda/schedule/reviews", AgendaScheduleReviewPost);
openapi.post("/agenda/schedule", AgendaScheduleApplyPost);
openapi.post("/agenda/staffing", AgendaStaffing);
openapi.post("/agenda/allocations", AgendaAllocation);
openapi.post("/agenda/publications", AgendaPublication);
openapi.post("/agenda/imports", AgendaImport);
openapi.get("/agenda/transfers/exports", AgendaTransferExportGet);
openapi.post("/agenda/transfers/reviews", AgendaTransferReviewPost);
openapi.post("/agenda/transfers", AgendaTransferApplyPost);
openapi.get("/agenda/transfers/identities", AgendaTransferIdentitiesGet);
openapi.get("/speakers/profiles", SpeakerProfileReviewsGet);
openapi.post("/speakers/profiles/reviews", SpeakerProfileApprovalPost);
registerScanningRoutes(openapi);
openapi.get("/calendar/settings", AgendaCalendarSettingsGet);
openapi.put("/calendar/settings", AgendaCalendarSettingsPut);
openapi.post("/calendar/subscriptions", AgendaCalendarRotatePost);
openapi.delete("/calendar/subscriptions", AgendaCalendarRevokeDelete);
openapi.get("/calendar/subscriptions/current", AgendaCalendarCurrentGet);
openapi.get("/calendar/subscriptions/:token/calendar.ics", AgendaCalendarFeedGet);
registerPromotionRoutes(openapi);
openapi.get("/agenda/contents", AgendaContentsGet);
openapi.post("/agenda/contents", AgendaContentCreate);
openapi.post("/agenda/contents/copy", AgendaContentCopy);
openapi.patch("/agenda/contents/:contentId", AgendaContentPatch);
openapi.post("/agenda/contents/:contentId/placements", AgendaContentPlace);
openapi.post("/agenda/occurrences/:occurrenceId/placements", AgendaOccurrencePlace);
openapi.post("/agenda/occurrences/:occurrenceId/holds", SessionHoldPost);
openapi.get("/agenda/occurrences/:occurrenceId/holds", SessionHoldsGet);
openapi.delete("/agenda/occurrences/:occurrenceId/holds/:holdId", SessionHoldDelete);
openapi.get("/badges/attendees", EventBadgeAttendeesGet);
openapi.get("/badges", EventBadgesGet);
openapi.get("/badges/printing", EventBadgePrintingGet);
openapi.post("/badges/labels", EventBadgeLabel);
openapi.post("/badges/labels/batches", EventBadgeLabelBatch);
openapi.put("/badges/current", EventBadgeCurrentPut);
openapi.get("/badges/:badgeId", EventBadgeGet);
openapi.post("/badges", EventBadgeCreate);
openapi.delete("/badges/:badgeId", EventBadgeDelete);
openapi.post("/badges/:badgeId/print", EventBadgePrint);
openapi.get("/agenda/occurrences/:occurrenceId/participation", SessionBookingsGet);
openapi.get("/agenda/occurrences/:occurrenceId/attendance", SessionAttendancePeopleGet);
openapi.put("/agenda/occurrences/:occurrenceId/participation", SessionParticipationPut);
openapi.put("/agenda/occurrences/:occurrenceId/participation/:userId", SessionParticipationReviewPut);
openapi.get("/agenda/participation", PersonalAgendaGet);
openapi.get("/agenda/participation/program", PersonalAgendaProgramGet);
openapi.get("/agenda/occurrences/:occurrenceId/virtual-room", SessionVirtualRoomGet);
// The room's socket itself (GET …/live with Upgrade: websocket) is dispatched before this router; see live-session-socket.
openapi.post("/agenda/rooms/:roomId/live/overlays", LiveOverlayAccessPost);
openapi.get("/agenda/rooms/:roomId/live/outputs", LiveRoomOutputsGet);
openapi.put("/agenda/rooms/:roomId/live/outputs", LiveRoomOutputsPut);
openapi.get("/agenda/rooms/:roomId/live/program", LiveProgramGet);
openapi.post("/agenda/rooms/:roomId/live/program", LiveProgramPost);
openapi.get("/agenda/occurrences/:occurrenceId/live/polls", LivePollResultsGet);
openapi.get("/screens", EventScreensGet);
openapi.post("/screens", EventScreenPairingPost);
openapi.get("/agenda/managed-sessions", ManagedSessionsGet);
openapi.put("/agenda/occurrences/:occurrenceId/invitations", SessionInvitationPut);
openapi.put("/agenda/occurrences/:occurrenceId/delegation", SessionDelegationPut);
openapi.get("/agenda/occurrences/:occurrenceId/invitees", SessionInviteesGet);
openapi.get("/agenda/occurrences/:occurrenceId/management", SessionManagementInfoGet);
openapi.get("/attendance", EventAttendanceGet);
registerAttendanceRoutes(openapi);
openapi.get("/push/config", EventWebPushConfigurationGet);
openapi.get("/push/devices/:deviceId", EventWebPushStatusGet);
openapi.post("/push/devices", EventWebPushRegisterPost);
openapi.delete("/push/devices/:deviceId", EventWebPushRevokeDelete);
registerSponsorLeadRoutes(openapi);
openapi.route("/email", emailRouter);
openapi.route("/proposals", proposals_Router);
// Before the registration router, whose `:registrationId` would take this path.
registerUnfinishedRegistrationRoutes(openapi);
openapi.route("/registrations", registrations_Router);
openapi.get("/days", EventDaysGet);
openapi.put("/days", EventDaysPut);
registerTicketRoutes(openapi);
registerTicketOrganizationRoutes(openapi);
registerEventClassifierRoutes(openapi);
openapi.post("/images/hero", EventHeroImagePost);
openapi.get("/images/motif", EventMotifGet);
openapi.get("/images/:file", EventHeroImageGet);
openapi.patch("/settings", EventSettingsPatch);
openapi.get("/settings/live/layouts", EventLiveOverlayLayoutsGet);
openapi.put("/settings/live/layouts/:layoutSlug", EventLiveOverlayLayoutPut);
openapi.delete("/settings/live/layouts/:layoutSlug", EventLiveOverlayLayoutDelete);
openapi.put("/settings/live/positions", EventLiveOverlayPositionsPut);
openapi.delete("/settings/live/positions", EventLiveOverlayPositionsDelete);
openapi.get("/settings/live/studio", EventLiveStudioSetupGet);
openapi.put("/settings/live/studio", EventLiveStudioSetupPut);
openapi.get("/", publicReadRoute(EventDetailGet));
app.all("/registrations", () => methodNotAllowed(["GET", "POST"]));

export default openapi;
