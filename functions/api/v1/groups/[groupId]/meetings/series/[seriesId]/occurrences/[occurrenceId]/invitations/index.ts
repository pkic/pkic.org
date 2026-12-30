import { eventOccurrenceInvitationsResponseSchema } from "../../../../../../../../../../../assets/shared/schemas/event-series";
import {
  eventOccurrenceInvitationsSendRouteSchema,
  eventOccurrenceInvitationsListResponseSchema,
  eventOccurrenceInvitationsListRouteSchema,
  meetingInvitationCandidatesRouteSchema,
  meetingInvitationWithdrawRouteSchema,
} from "../../../../../../../../../../../assets/shared/schemas/meeting-invitations";
import { requireAdminFromRequest } from "../../../../../../../../../../_lib/auth/admin";
import { resolveAppBaseUrl } from "../../../../../../../../../../_lib/config";
import { requestDb, type AdminContext } from "../../../../../../../../../../_lib/db/context";
import { processPendingOutboxBackground } from "../../../../../../../../../../_lib/email/outbox";
import { json } from "../../../../../../../../../../_lib/http";
import { buildPageInfo } from "../../../../../../../../../../../assets/shared/schemas/pagination";
import { openApiRoute } from "../../../../../../../../../../_lib/openapi/route";
import {
  listOccurrenceInvitations,
  sendMeetingParticipantInvitations,
} from "../../../../../../../../../../_lib/services/event-series";

import {
  listMeetingInvitationCandidatesFromRequest,
  changeSelectedMeetingInvitationsFromRequest,
} from "../../../../../../../../../../_lib/services/event-series/selected-invitations";

export const GroupMeetingParticipantInvitationsList = openApiRoute(
  eventOccurrenceInvitationsListRouteSchema,
  async (c: AdminContext, data) => {
    const db = requestDb(c);
    const actor = await requireAdminFromRequest(db, c.req.raw, c.env);
    const { invitations, total } = await listOccurrenceInvitations(
      db,
      actor,
      data.params.groupId,
      data.params.seriesId,
      data.params.occurrenceId,
      data.query,
    );
    return json(
      eventOccurrenceInvitationsListResponseSchema.parse({
        invitations,
        page: buildPageInfo(data.query.limit, data.query.offset, total, invitations.length),
      }),
    );
  },
);

export const GroupMeetingParticipantInvitationsSend = openApiRoute(
  eventOccurrenceInvitationsSendRouteSchema,
  async (c: AdminContext, data) => {
    const db = requestDb(c);
    const invitations =
      "userIds" in data.body
        ? await changeSelectedMeetingInvitationsFromRequest(
            db,
            c.req.raw,
            c.env,
            data.params.groupId,
            data.params.seriesId,
            data.params.occurrenceId,
            resolveAppBaseUrl(c.env, c.req.raw),
            data.body,
            { signingSecret: c.env.INTERNAL_SIGNING_SECRET, rsvpEmail: c.env.RSVP_EMAIL },
          )
        : await sendMeetingParticipantInvitations(
            db,
            await requireAdminFromRequest(db, c.req.raw, c.env),
            data.params.groupId,
            data.params.seriesId,
            data.params.occurrenceId,
            resolveAppBaseUrl(c.env, c.req.raw),
            { signingSecret: c.env.INTERNAL_SIGNING_SECRET, rsvpEmail: c.env.RSVP_EMAIL },
          );
    /*
     * Keep existing bulk-send acceleration. Chosen invitations are queued atomically
     * and delivered by the existing scheduled outbox drain, which owns retries.
     */
    if (!("userIds" in data.body))
      c.executionCtx.waitUntil(processPendingOutboxBackground(db, c.env, invitations.recipientCount));
    return json(eventOccurrenceInvitationsResponseSchema.parse({ invitations }));
  },
);

export const GroupMeetingInvitationCandidates = openApiRoute(
  meetingInvitationCandidatesRouteSchema,
  async (c: AdminContext, data) => {
    const db = requestDb(c);
    return json(
      await listMeetingInvitationCandidatesFromRequest(
        db,
        c.req.raw,
        c.env,
        data.params.groupId,
        data.params.seriesId,
        data.params.occurrenceId,
        data.query,
      ),
    );
  },
);
export const GroupMeetingInvitationWithdraw = openApiRoute(
  meetingInvitationWithdrawRouteSchema,
  async (c: AdminContext, data) => {
    const db = requestDb(c);
    await changeSelectedMeetingInvitationsFromRequest(
      db,
      c.req.raw,
      c.env,
      data.params.groupId,
      data.params.seriesId,
      data.params.occurrenceId,
      resolveAppBaseUrl(c.env, c.req.raw),
      { invitationId: data.params.invitationId, expectedVersion: data.body.expectedVersion },
      { signingSecret: c.env.INTERNAL_SIGNING_SECRET, rsvpEmail: c.env.RSVP_EMAIL },
    );
    return json({ success: true });
  },
);
