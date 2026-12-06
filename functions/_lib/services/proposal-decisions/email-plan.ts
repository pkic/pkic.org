import { buildEventEmailVariables } from "../../email/event-email-variables";
import { effectivePresentationDeadline } from "../../../../assets/shared/event-presentation-settings";
import type { ProposalDecisionStatus } from "../../../../assets/shared/schemas/proposal-status";
import { first } from "../../db/queries";
import { emailInstant, emailMarkdownText, emailPlainText } from "../../email/plain-text";
import { AppError } from "../../errors";
import type { AuthAdmin, DatabaseLike } from "../../types";
import { speakerParticipationPageUrl } from "../frontend-links";
import { listProposalSpeakersWithStatus, type ProposalSpeakerWithUser } from "../proposal-speakers";
import { eventSessionTypeRequiresPresentation } from "../event-presentation";
import type { ProposalDecisionEmailMessage, ProposalDecisionEmailPlan } from "./types";
import { assertProposalDecisionStateAllowed, assertProposalFinalizeAccess } from "./context";
import { snapshotProposalDecisionSpeaker } from "./snapshot";
import { parseJsonSafe } from "../../utils/json";

interface EventEmailSource {
  id: string;
  name: string;
  slug: string;
  base_path: string | null;
  starts_at: string | null;
  timezone: string;
  settings_json: string;
}

type ProposalEmailSource = ProposalDecisionEmailPlan["proposal"];

function recipientLabel(speaker: ProposalSpeakerWithUser): string {
  const name = [speaker.first_name, speaker.last_name].filter(Boolean).join(" ").trim();
  return name || speaker.email;
}

export async function buildProposalDecisionEmailPlan(
  db: DatabaseLike,
  payload: {
    proposalId: string;
    actor: AuthAdmin;
    finalStatus: ProposalDecisionStatus;
    decisionNote?: string;
    presentationDeadline?: string;
  },
  options: {
    appBaseUrl: string;
    resolveSpeakerManageUrl: (speaker: ProposalSpeakerWithUser, event: EventEmailSource) => Promise<string>;
    resolveProposalManageUrl: (event: EventEmailSource, proposalId: string) => Promise<string>;
  },
): Promise<ProposalDecisionEmailPlan> {
  const proposal = await first<ProposalEmailSource>(
    db,
    `SELECT sp.id, sp.title, sp.event_id, sp.proposer_user_id, sp.presentation_deadline,
            sp.proposal_type, sp.status, sp.updated_at,
            pd.id AS current_decision_id, pd.final_status AS current_decision_status
     FROM session_proposals sp
     LEFT JOIN proposal_decisions pd ON pd.proposal_id = sp.id
     WHERE sp.id = ? AND sp.deleted_at IS NULL`,
    [payload.proposalId],
  );
  if (!proposal) throw new AppError(404, "PROPOSAL_NOT_FOUND", "Proposal not found");
  assertProposalDecisionStateAllowed(proposal, payload.finalStatus);
  await assertProposalFinalizeAccess(db, proposal.event_id, payload.actor);

  const event = await first<EventEmailSource>(
    db,
    "SELECT id, name, slug, base_path, starts_at, timezone, settings_json FROM events WHERE id = ?",
    [proposal.event_id],
  );
  if (!event) throw new AppError(409, "PROPOSAL_EVENT_NOT_FOUND", "The proposal event no longer exists");
  const speakers = await listProposalSpeakersWithStatus(db, payload.proposalId);

  const messages: ProposalDecisionEmailMessage[] = [];
  const presentationReminderUserIds = new Set<string>();
  const proposalManageUrl = await options.resolveProposalManageUrl(event, proposal.id);
  const requiresPresentation = eventSessionTypeRequiresPresentation(event.settings_json, proposal.proposal_type);
  const presentationDueAt = effectivePresentationDeadline(
    payload.presentationDeadline ?? proposal.presentation_deadline,
    parseJsonSafe(event.settings_json, {}),
  );

  for (const speaker of speakers) {
    if (speaker.user_id === proposal.proposer_user_id) {
      messages.push({
        id: `proposal-decision:${speaker.user_id}`,
        templateKey: "proposal_decision",
        recipientEmail: speaker.recipient_email,
        recipientUserId: speaker.user_id,
        recipientLabel: recipientLabel(speaker),
        fallbackSubject: `Proposal update: ${proposal.title}`,
        data: {
          ...buildEventEmailVariables(event, options.appBaseUrl),
          proposalId: proposal.id,
          speakerUserId: speaker.user_id,
          eventName: event.name,
          firstName: emailPlainText(speaker.first_name ?? ""),
          lastName: emailPlainText(speaker.last_name ?? ""),
          proposalTitle: emailPlainText(proposal.title),
          manageUrl: proposalManageUrl,
          finalStatus: payload.finalStatus,
          decisionNote: emailMarkdownText(payload.decisionNote ?? ""),
        },
      });
    }

    if (payload.finalStatus !== "accepted" || speaker.status === "declined") continue;
    const speakerCapabilityUrl = await options.resolveSpeakerManageUrl(speaker, event);
    const manageUrl = speakerParticipationPageUrl(options.appBaseUrl, event, proposal.id, speaker.user_id);
    const eventVariables = buildEventEmailVariables(event, options.appBaseUrl);
    messages.push({
      id: `speaker-profile:${speaker.user_id}`,
      templateKey: "speaker_profile_request",
      recipientEmail: speaker.recipient_email,
      recipientUserId: speaker.user_id,
      recipientLabel: recipientLabel(speaker),
      fallbackSubject: `Action required: complete your speaker profile — ${event.name}`,
      data: {
        __speakerCapabilityUrl: speakerCapabilityUrl,
        ...eventVariables,
        proposalId: proposal.id,
        speakerUserId: speaker.user_id,
        firstName: emailPlainText(speaker.first_name ?? ""),
        proposalTitle: emailPlainText(proposal.title),
        profileUrl: manageUrl,
        hasHeadshot: speaker.headshot_r2_key ? "true" : "",
        hasBio: speaker.biography ? "true" : "",
      },
    });

    if (!requiresPresentation) continue;
    messages.push({
      id: `presentation-upload:${speaker.user_id}`,
      templateKey: "presentation_upload_request",
      recipientEmail: speaker.recipient_email,
      recipientUserId: speaker.user_id,
      recipientLabel: recipientLabel(speaker),
      fallbackSubject: `Please upload your presentation — ${event.name}`,
      data: {
        __speakerCapabilityUrl: speakerCapabilityUrl,
        ...eventVariables,
        proposalId: proposal.id,
        speakerUserId: speaker.user_id,
        firstName: emailPlainText(speaker.first_name ?? ""),
        proposalTitle: emailPlainText(proposal.title),
        uploadUrl: manageUrl,
        deadline: presentationDueAt ? emailInstant(presentationDueAt, event.timezone) : "",
        isOverdue: presentationDueAt ? Date.parse(presentationDueAt) < Date.now() : false,
      },
    });
    presentationReminderUserIds.add(speaker.user_id);
  }

  return {
    proposal,
    eventSnapshot: {
      name: event.name,
      slug: event.slug,
      basePath: event.base_path,
      startsAt: event.starts_at,
      settingsJson: event.settings_json,
    },
    speakerSnapshot: speakers.map(snapshotProposalDecisionSpeaker),
    messages,
    presentationReminderUserIds: [...presentationReminderUserIds],
  };
}
