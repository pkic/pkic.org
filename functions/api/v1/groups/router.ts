import { GroupEventRegistrationNotificationsCreate } from "./[groupId]/events/[eventId]/registration-notifications";
import {
  GroupMeetingAgendaGet,
  GroupMeetingAgendaSave,
  GroupMeetingAgendaPublish,
  GroupMeetingFormatsGet,
  GroupPublishedMeetingAgendaGet,
} from "./[groupId]/meetings/series/[seriesId]/agenda";
import {
  MailingListSyncGet,
  MailingListSyncUpdate,
  MailingListSyncRun,
} from "./[groupId]/mailing-lists/[listId]/synchronization";
import { Hono } from "hono";
import { fromHono } from "chanfana";
import type { RequestDbContext } from "../../../_lib/db/context";
import { GroupsCreate, GroupsList } from "./index";
import { GroupGet, GroupUpdate } from "./[groupId]";
import { GroupDirectoryGet } from "./[groupId]/directory";
import { publicReadRoute } from "../../../_lib/cache/public-read";
import { GroupTypesList } from "./types";
import { GroupCreationCapabilitiesGet } from "./creation-capabilities";
import { GroupJoin } from "./[groupId]/join";
import { GroupLeave } from "./[groupId]/leave";
import { GroupMembershipsList, GroupMemberAdd } from "./[groupId]/memberships/index";
import { GroupMembershipEnd, GroupMembershipUpdate } from "./[groupId]/memberships/[membershipId]";
import { GroupLeadershipAssign, GroupLeadershipList } from "./[groupId]/leadership/index";
import { GroupLeadershipCandidatesList } from "./[groupId]/leadership/candidates";
import { GroupLeadershipRevoke, GroupLeadershipUpdate } from "./[groupId]/leadership/[userRoleId]";
import { GroupCategoryRulesReplace } from "./[groupId]/category-rules";
import { GroupCategoryRulesGet } from "./[groupId]/category-rules-get";
import { GroupMailingListCreate, GroupMailingListSubscriptions } from "./[groupId]/mailing-lists/index";
import {
  GroupMailingListDelete,
  GroupMailingListGet,
  GroupMailingListPreferenceUpdate,
  GroupMailingListUpdate,
} from "./[groupId]/mailing-lists/[listId]";
import {
  GroupMailingListSubscriberUpdate,
  GroupMailingListSubscribersList,
} from "./[groupId]/mailing-lists/[listId]/subscribers";
import { GroupMailingListTransitionPost } from "./[groupId]/mailing-lists/[listId]/transitions";
import { GroupMailingListManagementList } from "./[groupId]/mailing-lists/management";
import { GroupAutomaticEnrollmentPreference } from "./[groupId]/automatic-enrollment";
import { GroupMeetingSeriesCreate, GroupMeetingSeriesList } from "./[groupId]/meetings/series/index";
import { GroupMeetingSeriesGet, GroupMeetingSeriesUpdate } from "./[groupId]/meetings/series/[seriesId]/index";
import { GroupMeetingSeriesCalendar } from "./[groupId]/meetings/series/[seriesId]/calendar";
import { GroupMeetingSeriesMaterialize } from "./[groupId]/meetings/series/[seriesId]/materialize";
import {
  GroupMeetingOccurrenceCreate,
  GroupMeetingOccurrencesList,
} from "./[groupId]/meetings/series/[seriesId]/occurrences/index";
import {
  GroupMeetingOccurrenceGet,
  GroupMeetingOccurrenceUpdate,
} from "./[groupId]/meetings/series/[seriesId]/occurrences/[occurrenceId]/index";
import { GroupMeetingSeriesCancel } from "./[groupId]/meetings/series/[seriesId]/cancel";
import {
  GroupMeetingGuestInvite,
  GroupMeetingGuestsList,
} from "./[groupId]/meetings/series/[seriesId]/occurrences/[occurrenceId]/guests/index";
import { GroupMeetingGuestRevoke } from "./[groupId]/meetings/series/[seriesId]/occurrences/[occurrenceId]/guests/[guestId]";
import {
  GroupMeetingParticipantInvitationsList,
  GroupMeetingParticipantInvitationsSend,
  GroupMeetingInvitationCandidates,
  GroupMeetingInvitationWithdraw,
} from "./[groupId]/meetings/series/[seriesId]/occurrences/[occurrenceId]/invitations/index";
import { GroupMeetingAttendanceList } from "./[groupId]/meetings/series/[seriesId]/occurrences/[occurrenceId]/attendance/index";
import { GroupMeetingAttendanceVerify } from "./[groupId]/meetings/series/[seriesId]/occurrences/[occurrenceId]/attendance/[confirmationId]";
import { GroupFormCreate, GroupFormsList } from "./[groupId]/forms/index";
import {
  GroupFormDefinitionGet,
  GroupFormDefinitionUpdate,
  GroupFormPlacementUpdate,
} from "./[groupId]/forms/[placementId]";
import { GroupFormSubmissionCreate, GroupFormSubmissionsList } from "./[groupId]/forms/[placementId]/submissions";
import { GroupFormSubmissionStats } from "./[groupId]/forms/[placementId]/submission-stats";
import { GroupEventsCreate, GroupEventsList } from "./[groupId]/events/index";
import { GroupEventProfilesList } from "./[groupId]/events/profiles";
import { GroupEventDetailGet, GroupEventSettingsPatch } from "./[groupId]/events/[eventId]";
import { GroupEventProposalsList } from "./[groupId]/events/[eventId]/proposals";
import {
  GroupEventRegistrationAdmissionCreate,
  GroupEventRegistrationCreate,
  GroupEventRegistrationDayAttendancePatch,
  GroupEventRegistrationManagerUpdate,
  GroupEventRegistrationPromotionsCreate,
  GroupEventRegistrationExportGet,
  GroupEventRegistrationDetailGet,
  GroupEventRegistrationsList,
} from "./[groupId]/events/[eventId]/registrations";
import { GroupEventBadgePrintPopulation } from "./[groupId]/events/[eventId]/registrations/badges";
import { GroupEventRegistrationConfigGet } from "./[groupId]/events/[eventId]/registration-config";
import { GroupEventDaysGet, GroupEventDaysPut } from "./[groupId]/events/[eventId]/days";
import { GroupEventTermsGet, GroupEventTermsPut } from "./[groupId]/events/[eventId]/terms";
import { GroupEventSponsorTiersGet, GroupEventSponsorTiersPut } from "./[groupId]/events/[eventId]/sponsors/tiers";
import {
  GroupEventRegistrationSettingsGet,
  GroupEventRegistrationSettingsPut,
} from "./[groupId]/events/[eventId]/registration-settings";
import {
  GroupEventFormCreate,
  GroupEventFormGet,
  GroupEventFormPlacementPatch,
  GroupEventFormPut,
  GroupEventFormsList,
} from "./[groupId]/events/[eventId]/forms";
import { registerGroupEventEmailCampaignRoutes } from "./register-group-event-email-campaign-routes";
import { registerGroupEventInviteRoutes } from "./register-group-event-invite-routes";
import { registerGroupResourceGrantRoutes } from "./register-group-resource-grant-routes";
import { GroupAuditLogList } from "./[groupId]/audit-log";
import { GroupStatsGet } from "./[groupId]/stats";
import { GroupUsersList } from "./[groupId]/users";
import { GroupVotesList } from "./[groupId]/votes/index";
import { GroupVoteGet } from "./[groupId]/votes/[voteId]/index";
import { GroupVoteBallotsPost } from "./[groupId]/votes/[voteId]/ballots";
import { GroupVoteResponsesPost } from "./[groupId]/votes/[voteId]/responses";
import { GroupVoteResultsGet } from "./[groupId]/votes/[voteId]/results";
import { GroupVoteCreate } from "./[groupId]/votes/create";
import { GroupVoteSettingsPatch } from "./[groupId]/votes/[voteId]/settings";
import { GroupVoteVisibilityPatch } from "./[groupId]/votes/[voteId]/visibility";
import { GroupVoteBallotAuditGet } from "./[groupId]/votes/[voteId]/ballot-audit";
import { GroupVoteStatisticsGet } from "./[groupId]/votes/[voteId]/statistics";
import { GroupVoteTransitionPost } from "./[groupId]/votes/[voteId]/transitions";
import { GroupVoteProposalCreate, GroupVoteProposalsList } from "./[groupId]/vote-proposals/index";
import { GroupVoteProposalDelete, GroupVoteProposalGet } from "./[groupId]/vote-proposals/[proposalId]/index";
import {
  GroupVoteProposalEndorseDelete,
  GroupVoteProposalEndorsePost,
} from "./[groupId]/vote-proposals/[proposalId]/endorsement";
import { GroupVoteProposalApprovePost } from "./[groupId]/vote-proposals/[proposalId]/approve";
import { GroupVoteProposalRejectPost } from "./[groupId]/vote-proposals/[proposalId]/reject";

const app = new Hono<RequestDbContext>();
export const openapi = fromHono(app);

openapi.get("/types", GroupTypesList);
openapi.get("/creation-capabilities", GroupCreationCapabilitiesGet);
openapi.get("/", GroupsList);
openapi.post("/", GroupsCreate);
openapi.get("/:groupId", GroupGet);
openapi.get("/:groupId/directory", publicReadRoute(GroupDirectoryGet));
openapi.patch("/:groupId", GroupUpdate);
openapi.post("/:groupId/join", GroupJoin);
openapi.post("/:groupId/leave", GroupLeave);
openapi.get("/:groupId/memberships", GroupMembershipsList);
openapi.post("/:groupId/memberships/:userId", GroupMemberAdd);
openapi.patch("/:groupId/memberships/:membershipId", GroupMembershipUpdate);
openapi.delete("/:groupId/memberships/:membershipId", GroupMembershipEnd);
openapi.get("/:groupId/leadership/candidates", GroupLeadershipCandidatesList);
openapi.get("/:groupId/leadership", GroupLeadershipList);
openapi.post("/:groupId/leadership", GroupLeadershipAssign);
openapi.patch("/:groupId/leadership/:userRoleId", GroupLeadershipUpdate);
openapi.delete("/:groupId/leadership/:userRoleId", GroupLeadershipRevoke);
openapi.put("/:groupId/category-rules", GroupCategoryRulesReplace);
openapi.get("/:groupId/category-rules", GroupCategoryRulesGet);
openapi.get("/:groupId/mailing-lists/:listId/synchronization", MailingListSyncGet);
openapi.patch("/:groupId/mailing-lists/:listId/synchronization", MailingListSyncUpdate);
openapi.post("/:groupId/mailing-lists/:listId/synchronization/runs", MailingListSyncRun);
openapi.get("/:groupId/mailing-lists", GroupMailingListSubscriptions);
openapi.get("/:groupId/mailing-lists/management", GroupMailingListManagementList);
openapi.post("/:groupId/mailing-lists", GroupMailingListCreate);
openapi.put("/:groupId/mailing-lists/:listId/subscription", GroupMailingListPreferenceUpdate);
openapi.put("/:groupId/mailing-lists/:listId/subscribers/:userId", GroupMailingListSubscriberUpdate);
openapi.get("/:groupId/mailing-lists/:listId/subscribers", GroupMailingListSubscribersList);
openapi.post("/:groupId/mailing-lists/:listId/transitions", GroupMailingListTransitionPost);
openapi.get("/:groupId/mailing-lists/:listId", GroupMailingListGet);
openapi.patch("/:groupId/mailing-lists/:listId", GroupMailingListUpdate);
openapi.delete("/:groupId/mailing-lists/:listId", GroupMailingListDelete);
openapi.put("/:groupId/automatic-enrollment", GroupAutomaticEnrollmentPreference);
openapi.get("/:groupId/audit-log", GroupAuditLogList);
openapi.get("/:groupId/stats", GroupStatsGet);
openapi.get("/:groupId/users", GroupUsersList);
openapi.get("/:groupId/forms", GroupFormsList);
openapi.post("/:groupId/forms", GroupFormCreate);
openapi.get("/:groupId/forms/:placementId", GroupFormDefinitionGet);
openapi.patch("/:groupId/forms/:placementId", GroupFormPlacementUpdate);
openapi.patch("/:groupId/forms/:placementId/definition", GroupFormDefinitionUpdate);
openapi.get("/:groupId/forms/:placementId/submissions", GroupFormSubmissionsList);
openapi.post("/:groupId/forms/:placementId/submissions", GroupFormSubmissionCreate);
openapi.get("/:groupId/forms/:placementId/submissions/stats", GroupFormSubmissionStats);
openapi.get("/:groupId/events", GroupEventsList);
openapi.post("/:groupId/events", GroupEventsCreate);
openapi.get("/:groupId/events/profiles", GroupEventProfilesList);
openapi.get("/:groupId/events/:eventId", GroupEventDetailGet);
openapi.patch("/:groupId/events/:eventId/settings", GroupEventSettingsPatch);
registerGroupEventEmailCampaignRoutes(openapi);
openapi.get("/:groupId/events/:eventId/proposals", GroupEventProposalsList);
openapi.get("/:groupId/events/:eventId/registrations", GroupEventRegistrationsList);
openapi.get("/:groupId/events/:eventId/registrations/badges/population", GroupEventBadgePrintPopulation);
openapi.post("/:groupId/events/:eventId/registrations/promotions", GroupEventRegistrationPromotionsCreate);
openapi.get("/:groupId/events/:eventId/registrations/exports", GroupEventRegistrationExportGet);
openapi.get("/:groupId/events/:eventId/registrations/:registrationId", GroupEventRegistrationDetailGet);
openapi.patch("/:groupId/events/:eventId/registrations/:registrationId", GroupEventRegistrationManagerUpdate);
openapi.post(
  "/:groupId/events/:eventId/registrations/:registrationId/notifications",
  GroupEventRegistrationNotificationsCreate,
);
openapi.patch(
  "/:groupId/events/:eventId/registrations/:registrationId/day-attendance",
  GroupEventRegistrationDayAttendancePatch,
);
openapi.post(
  "/:groupId/events/:eventId/registrations/:registrationId/admissions",
  GroupEventRegistrationAdmissionCreate,
);
openapi.get("/:groupId/events/:eventId/registration-config", GroupEventRegistrationConfigGet);
openapi.get("/:groupId/events/:eventId/days", GroupEventDaysGet);
openapi.put("/:groupId/events/:eventId/days", GroupEventDaysPut);
openapi.get("/:groupId/events/:eventId/terms", GroupEventTermsGet);
openapi.put("/:groupId/events/:eventId/terms", GroupEventTermsPut);
openapi.get("/:groupId/events/:eventId/sponsors/tiers", GroupEventSponsorTiersGet);
openapi.put("/:groupId/events/:eventId/sponsors/tiers", GroupEventSponsorTiersPut);
openapi.get("/:groupId/events/:eventId/registration-settings", GroupEventRegistrationSettingsGet);
openapi.put("/:groupId/events/:eventId/registration-settings", GroupEventRegistrationSettingsPut);
openapi.get("/:groupId/events/:eventId/forms/:purpose/available", GroupEventFormsList);
openapi.get("/:groupId/events/:eventId/forms/:purpose", GroupEventFormGet);
openapi.put("/:groupId/events/:eventId/forms/:purpose", GroupEventFormPut);
// The window the placed form accepts responses in — placement policy, not
// which form is placed, which is what the PUT above replaces (#38).
openapi.patch("/:groupId/events/:eventId/forms/:purpose", GroupEventFormPlacementPatch);
openapi.post("/:groupId/events/:eventId/forms/:purpose", GroupEventFormCreate);
openapi.get("/:groupId/votes", GroupVotesList);
openapi.post("/:groupId/votes", GroupVoteCreate);
openapi.get("/:groupId/votes/:voteId", GroupVoteGet);
openapi.patch("/:groupId/votes/:voteId", GroupVoteSettingsPatch);
openapi.patch("/:groupId/votes/:voteId/visibility", GroupVoteVisibilityPatch);
openapi.get("/:groupId/votes/:voteId/ballots", GroupVoteBallotAuditGet);
openapi.post("/:groupId/votes/:voteId/ballots", GroupVoteBallotsPost);
openapi.post("/:groupId/votes/:voteId/responses", GroupVoteResponsesPost);
openapi.get("/:groupId/votes/:voteId/results", GroupVoteResultsGet);
openapi.get("/:groupId/votes/:voteId/statistics", GroupVoteStatisticsGet);
openapi.post("/:groupId/votes/:voteId/transitions", GroupVoteTransitionPost);
openapi.get("/:groupId/vote-proposals", GroupVoteProposalsList);
openapi.post("/:groupId/vote-proposals", GroupVoteProposalCreate);
openapi.get("/:groupId/vote-proposals/:proposalId", GroupVoteProposalGet);
openapi.delete("/:groupId/vote-proposals/:proposalId", GroupVoteProposalDelete);
openapi.post("/:groupId/vote-proposals/:proposalId/endorsement", GroupVoteProposalEndorsePost);
openapi.delete("/:groupId/vote-proposals/:proposalId/endorsement", GroupVoteProposalEndorseDelete);
openapi.post("/:groupId/vote-proposals/:proposalId/approve", GroupVoteProposalApprovePost);
openapi.post("/:groupId/vote-proposals/:proposalId/reject", GroupVoteProposalRejectPost);
openapi.post("/:groupId/events/:eventId/registrations", GroupEventRegistrationCreate);
registerGroupEventInviteRoutes(openapi);
openapi.get("/:groupId/meetings/formats", GroupMeetingFormatsGet);
openapi.get(
  "/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId/agenda/published",
  GroupPublishedMeetingAgendaGet,
);
openapi.get("/:groupId/meetings/series/:seriesId/agenda", GroupMeetingAgendaGet);
openapi.post("/:groupId/meetings/series/:seriesId/agenda", GroupMeetingAgendaSave);
openapi.post(
  "/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId/agenda/publications",
  GroupMeetingAgendaPublish,
);
openapi.get("/:groupId/meetings/series", GroupMeetingSeriesList);
openapi.post("/:groupId/meetings/series", GroupMeetingSeriesCreate);
openapi.get("/:groupId/meetings/series/:seriesId", GroupMeetingSeriesGet);
openapi.patch("/:groupId/meetings/series/:seriesId", GroupMeetingSeriesUpdate);
openapi.get("/:groupId/meetings/series/:seriesId/calendar.ics", GroupMeetingSeriesCalendar);
openapi.post("/:groupId/meetings/series/:seriesId/materialize", GroupMeetingSeriesMaterialize);
openapi.post("/:groupId/meetings/series/:seriesId/cancel", GroupMeetingSeriesCancel);
openapi.get("/:groupId/meetings/series/:seriesId/occurrences", GroupMeetingOccurrencesList);
openapi.post("/:groupId/meetings/series/:seriesId/occurrences", GroupMeetingOccurrenceCreate);
openapi.get("/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId", GroupMeetingOccurrenceGet);
openapi.patch("/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId", GroupMeetingOccurrenceUpdate);
openapi.get("/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId/guests", GroupMeetingGuestsList);
openapi.post("/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId/guests", GroupMeetingGuestInvite);
openapi.delete(
  "/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId/guests/:guestId",
  GroupMeetingGuestRevoke,
);
openapi.get(
  "/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId/invitations",
  GroupMeetingParticipantInvitationsList,
);
openapi.post(
  "/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId/invitations",
  GroupMeetingParticipantInvitationsSend,
);
openapi.get(
  "/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId/invitations/candidates",
  GroupMeetingInvitationCandidates,
);
openapi.post(
  "/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId/invitations/:invitationId/withdrawal",
  GroupMeetingInvitationWithdraw,
);
openapi.get("/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId/attendance", GroupMeetingAttendanceList);
openapi.put(
  "/:groupId/meetings/series/:seriesId/occurrences/:occurrenceId/attendance/:confirmationId",
  GroupMeetingAttendanceVerify,
);
registerGroupResourceGrantRoutes(openapi);

export default openapi;
