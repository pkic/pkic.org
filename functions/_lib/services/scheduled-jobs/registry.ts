import { releaseUnpaidTickets } from "../event-tickets/unpaid-release";
import { readTicketPaymentDetails } from "../event-tickets/payment-details";
import { sendTicketPaymentReminders } from "../event-tickets/payment-emails";
import { closeUnpayableTicketCheckouts, processTicketRefunds, reconcileTicketRefunds } from "../event-tickets/refunds";
import { sendUnfinishedRegistrationReminders } from "../registrations/unfinished";
import { checkPendingPresentations } from "../classifiers/presentation-checks";
import { runScheduledEmailDelivery } from "../scheduled-email-delivery";
import { processPendingPromotionRenders } from "../event-agenda/promotion-render-jobs";
import { runOauthAuthorizationCompletions, earliestOauthCompletionDue } from "../oauth-authorizations/completion";
import { runSponsorLogoDueWork, earliestSponsorLogoDue } from "../sponsorship/logo-due-work";
import { reconcileEventSpeakingStanding } from "../member-standing/event-speaking";
import { awardCompletedChairTerms } from "../member-standing/chair-terms";
import { hasD1QueryCapacity } from "../../db/query-budget";
import { getRecordingAcquisitionConfiguration } from "../event-recordings/configuration";
import { dueRecordingAcquisitionIds } from "../event-recordings/acquisitions";
import { processRecordingAcquisition } from "../event-recordings/processor";
import {
  cleanupRecordingAcquisition,
  dueRecordingAcquisitionCleanupIds,
} from "../event-recordings/acquisition-cleanup";
import { recordingAcquisitionCleanupStorage } from "../event-recordings/acquisition-cleanup-storage";
import { runSitePublicationPipeline } from "../site-publication-runtime";
import { processPendingPromotionRecipients } from "../event-agenda/promotion-batch-dispatch";
import { listPromotionRenderingBacklog, retryPromotionBacklogItem } from "../event-agenda/promotion-backlog";
import { purgeExpiredPromotionFiles } from "../event-agenda/promotion-retention";
import { runAgendaParticipationDueWork } from "../event-participation/reconciliation";
import { runAgendaSessionReminders } from "../event-participation/reminders";
import { webPushConfiguration } from "../event-participation/web-push-configuration";
import { queueAgendaPushReminders } from "../event-participation/web-push-intents";
import { processAgendaPushOutbox } from "../event-participation/web-push-outbox";
import { runMembershipWorkflows } from "../membership/workflows/scheduled";
import { processMembershipFeeCheckouts } from "../membership/workflows/fee-checkout";
import { dispatchEventEmailCampaignPages, cleanExpiredCampaignSnapshots } from "../event-email-campaign/dispatch";
import { refreshMemberNews } from "../member-news/refresh";
import { stagePendingSpeakerKitEmails } from "../event-email-campaign/speaker-kit-staging";
import { getConfig } from "../../config";
import { runGoogleGroupsSyncPass } from "../membership/scheduled-jobs";
import { runOnHoldReminders } from "../membership/on-hold-reminders";
import { processLiveSessionErasures } from "../live-session/room-erasure";
import { runScheduledDueWork } from "../scheduled-due-work";
import { runSponsorshipDueWork } from "../sponsorship-scheduled-jobs";
import { runVotesDueWork } from "../votes-scheduled-jobs";
import { runWeeklyWgChairDigest } from "../wg-chair-digest";
import { runMeetingReminders } from "../event-series/reminders";
import { runAutomaticMeetingInvitations } from "../event-series/automatic-invitations";
import { issueContributorProfileAddresses } from "../people/profile-addresses";
import { resolveAppBaseUrl } from "../../config";
import { boundedNextRunAt, earliestSponsorshipRenewalDue, earliestVoteTransitionDue } from "./next-due";
import type { ScheduledJobDefinition } from "./types";
import { nowIso } from "../../utils/time";

/** Ten minutes covers the longest observed pass with room for a slow D1. */
const DEFAULT_LEASE_SECONDS = 600;
/** At most 2,000 personal outbox rows per scheduled invocation. */
const CAMPAIGN_PAGES_PER_PASS = 20;
/** One bounded transfer or verification step for each of two due acquisitions. */
const RECORDING_STEPS_PER_PASS = 2;
const RECORDING_CLEANUPS_PER_PASS = 2;
/** Each erasure is one room call and one D1 write. */
const LIVE_SESSION_ERASURES_PER_PASS = 20;
/** One atomic batch of public profile addresses per pass. */
const PROFILE_ADDRESSES_PER_PASS = 50;
/** Conservative capacity includes claim, progress, failure and terminalization commands. */
const RECORDING_STEP_QUERY_HEADROOM = 64;

/**
 * Reconciliation floors for the deadline-driven jobs. These are the longest a
 * job may sleep when it has computed no nearer wake; the computed wake keeps
 * them timely, so the floor no longer trades latency for cost.
 */
const SPONSORSHIP_INTERVAL_SECONDS = 86_400;
/**
 * Votes wake at their next real deadline, so this is only the reconciliation
 * floor. It stays short because a vote deadline is user-visible: the tally
 * should be frozen promptly after the window closes.
 */
const VOTES_INTERVAL_SECONDS = 900;

/**
 * Every recurring job the platform runs, keyed by the row in
 * `scheduled_jobs`. Cadence lives in that row rather than here, so changing
 * how often a job runs is a data change instead of a deployment.
 */
export const SCHEDULED_JOB_DEFINITIONS: readonly ScheduledJobDefinition[] = [
  {
    key: "oauth_authorization_completions",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["access:grant", "access:revoke"],
    run: async ({ env, d1QueryBudget }) => ({
      summary: await runOauthAuthorizationCompletions(env, 5, d1QueryBudget),
      nextRunAt: boundedNextRunAt(await earliestOauthCompletionDue(env), 3600),
    }),
  },
  {
    key: "sponsor_logo_publication",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["sponsorships:write"],
    run: async ({ env, d1QueryBudget }) => ({
      summary: await runSponsorLogoDueWork(env.DB, nowIso(), 50, d1QueryBudget),
      nextRunAt: boundedNextRunAt(await earliestSponsorLogoDue(env.DB), 3600),
    }),
  },
  {
    key: "standing_event_speakers",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["membership:write", "agenda:write"],
    run: async ({ env }) => {
      await reconcileEventSpeakingStanding(env.DB, nowIso());
    },
  },
  {
    key: "standing_chair_terms",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["membership:write"],
    run: async ({ env }) => {
      await awardCompletedChairTerms(env.DB, nowIso());
    },
  },
  {
    key: "recording_acquisitions",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["events:manage"],
    run: async ({ env, d1QueryBudget }) => {
      const configuration = getRecordingAcquisitionConfiguration(env);
      const summary = {
        configuration: configuration ? "ready" : "unavailable",
        selected: 0,
        processed: 0,
        budgetLimited: false,
        skipped: 0,
        progress: 0,
        completed: 0,
        retrying: 0,
        failed: 0,
        lost_lease: 0,
        partsTransferred: 0,
        verifiedBytes: 0,
        cleanupSelected: 0,
        cleanupCompleted: 0,
      };
      if (!hasD1QueryCapacity(d1QueryBudget, RECORDING_STEP_QUERY_HEADROOM + 1))
        return { summary: { ...summary, budgetLimited: true } };
      const ids = configuration ? await dueRecordingAcquisitionIds(env.DB, RECORDING_STEPS_PER_PASS) : [];
      summary.selected = ids.length;
      for (const id of ids) {
        if (!hasD1QueryCapacity(d1QueryBudget, RECORDING_STEP_QUERY_HEADROOM)) {
          summary.budgetLimited = true;
          break;
        }
        if (!configuration) break;
        const result = await processRecordingAcquisition(env.DB, id, configuration);
        summary.processed++;
        summary[result.status]++;
        summary.partsTransferred += result.partsTransferred;
        summary.verifiedBytes += result.verifiedBytes;
      }
      if (env.SPEAKER_UPLOADS_BUCKET && hasD1QueryCapacity(d1QueryBudget, RECORDING_STEP_QUERY_HEADROOM + 1)) {
        const cleanupIds = await dueRecordingAcquisitionCleanupIds(env.DB, RECORDING_CLEANUPS_PER_PASS);
        summary.cleanupSelected = cleanupIds.length;
        const storage = recordingAcquisitionCleanupStorage(env.SPEAKER_UPLOADS_BUCKET);
        for (const id of cleanupIds) {
          if (!hasD1QueryCapacity(d1QueryBudget, RECORDING_STEP_QUERY_HEADROOM)) {
            summary.budgetLimited = true;
            break;
          }
          if (await cleanupRecordingAcquisition(env.DB, id, storage)) summary.cleanupCompleted++;
        }
      } else if (env.SPEAKER_UPLOADS_BUCKET) summary.budgetLimited = true;
      return { summary };
    },
  },
  {
    key: "site_publication",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["site:publish"],
    run: async ({ env }) => ({ summary: await runSitePublicationPipeline(env) }),
  },
  {
    key: "agenda_participation",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["agenda:write"],
    run: async ({ env }) => ({ summary: await runAgendaParticipationDueWork(env.DB, 10) }),
  },
  {
    key: "agenda_reminders",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["email:manage"],
    run: async ({ env }) => {
      const email = await runAgendaSessionReminders(env.DB, 100);
      if (!(await webPushConfiguration(env))) return { summary: email };
      const queued = await queueAgendaPushReminders(env.DB, 100);
      const push = await processAgendaPushOutbox(env.DB, env, 20);
      return { summary: { email, queued, push } };
    },
  },
  {
    key: "membership_workflows",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["membership:approve"],
    run: async ({ env, d1QueryBudget }) => runMembershipWorkflows(env.DB, resolveAppBaseUrl(env), d1QueryBudget),
  },
  {
    key: "membership_fee_checkouts",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["membership:approve"],
    run: async ({ env }) => ({ summary: await processMembershipFeeCheckouts(env.DB, env, resolveAppBaseUrl(env)) }),
  },
  {
    key: "event_ticket_payments",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["events:write"],
    run: async ({ env }) => ({
      summary: {
        reminders: await sendTicketPaymentReminders(env.DB, resolveAppBaseUrl(env)),
        released: await releaseUnpaidTickets(env.DB, resolveAppBaseUrl(env)),
        refunds: await processTicketRefunds(env.DB, env),
        refundTotals: await reconcileTicketRefunds(env.DB, env),
        checkouts: await closeUnpayableTicketCheckouts(env.DB, env),
        paymentDetails: await readTicketPaymentDetails(env.DB, env, {}),
      },
    }),
  },
  {
    key: "unfinished_registrations",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["events:write"],
    run: async ({ env }) => ({ summary: await sendUnfinishedRegistrationReminders(env.DB, resolveAppBaseUrl(env)) }),
  },
  {
    key: "presentation_checks",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["events:write"],
    run: async ({ env }) => ({ summary: await checkPendingPresentations(env) }),
  },
  {
    key: "event_email_campaigns",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["email:manage"],
    run: async ({ env }) => {
      const summary = await dispatchEventEmailCampaignPages(env.DB, CAMPAIGN_PAGES_PER_PASS);
      await cleanExpiredCampaignSnapshots(env.DB);
      return { summary };
    },
  },
  {
    key: "member_news_refresh",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["organizations:write"],
    run: async ({ env, d1QueryBudget }) => refreshMemberNews(env.DB, d1QueryBudget),
  },
  {
    key: "due_work",
    dedicatedInvocation: true,
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["email:manage"],
    run: async ({ env, d1QueryBudget }) => {
      await purgeExpiredPromotionFiles(env.DB, env);
      await runScheduledDueWork(env, { d1QueryBudget });
    },
  },
  {
    key: "email_outbox",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    dedicatedInvocation: true,
    requiredPermissions: ["email:manage"],
    run: async ({ env, d1QueryBudget }) => runScheduledEmailDelivery(env, d1QueryBudget),
  },
  {
    key: "promotion_rendering",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    dedicatedInvocation: true,
    requiredPermissions: ["agenda:write"],
    run: async ({ env }) => {
      const recipients = await processPendingPromotionRecipients(env.DB, 1);
      const renders = await processPendingPromotionRenders(env.DB, env, getConfig(env).scheduledRenderLimit);
      const emails = await stagePendingSpeakerKitEmails(env.DB);
      return {
        idle: !recipients.prepared && !recipients.failed && !renders.processed && !renders.failed && !emails.processed,
        summary: { recipients, renders, emails },
      };
    },
    backlog: listPromotionRenderingBacklog,
    retryBacklogItem: async (env, itemId) => {
      const outcome = await retryPromotionBacklogItem(env.DB, env, itemId);
      // A rendered file may be the last one an email waited for.
      if (outcome.finished) await stagePendingSpeakerKitEmails(env.DB);
      return outcome;
    },
  },
  {
    key: "on_hold_due_work",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["membership:write"],
    run: async ({ env, d1QueryBudget }) => {
      await runOnHoldReminders(env.DB, env, getConfig(env).scheduledOnHoldReminderLimit, d1QueryBudget);
    },
  },

  {
    key: "google_groups_sync",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["membership:write"],
    run: async ({ env, d1QueryBudget }) => {
      await runGoogleGroupsSyncPass(env.DB, env, getConfig(env).scheduledGoogleGroupsSyncLimit, d1QueryBudget);
    },
  },
  {
    key: "meeting_invitations",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["events:manage"],
    run: async ({ env, d1QueryBudget }) => {
      const reminders = await runMeetingReminders(env.DB, env, resolveAppBaseUrl(env), d1QueryBudget);
      const { queued } = await runAutomaticMeetingInvitations(
        env.DB,
        resolveAppBaseUrl(env),
        getConfig(env).scheduledMeetingInvitationLimit,
        d1QueryBudget,
        { signingSecret: env.INTERNAL_SIGNING_SECRET, rsvpEmail: env.RSVP_EMAIL },
      );
      return { summary: { queued, reminders: reminders.queued } };
    },
  },
  {
    key: "sponsorship_due_work",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["sponsorships:write"],
    run: async ({ env, d1QueryBudget }) => {
      await runSponsorshipDueWork(env.DB, env, getConfig(env).scheduledSponsorshipDueWorkLimit, d1QueryBudget);
      // Renewals are day-scale. Waking at the next actual due instant means the
      // daily reconciliation floor costs no timeliness.
      return {
        nextRunAt: boundedNextRunAt(await earliestSponsorshipRenewalDue(env.DB), SPONSORSHIP_INTERVAL_SECONDS),
      };
    },
  },
  {
    key: "votes_due_work",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["votes:manage"],
    run: async ({ env, d1QueryBudget }) => {
      const config = getConfig(env);
      await runVotesDueWork(
        env.DB,
        { ...env, SCHEDULED_VOTE_NOTIFICATION_LIMIT: String(config.scheduledVoteNotificationLimit) },
        config.scheduledVoteDueWorkLimit,
        d1QueryBudget,
      );
      return {
        nextRunAt: boundedNextRunAt(await earliestVoteTransitionDue(env.DB), VOTES_INTERVAL_SECONDS),
      };
    },
  },
  {
    key: "retention",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["retention:run", "users:anonymize"],
    // On hold until the retention policy is redesigned: an event's period must not clear accounts or registrations.
    run: async () => {},
  },

  {
    key: "live_session_erasures",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["users:anonymize"],
    run: async ({ env }) => ({
      summary: await processLiveSessionErasures(env.DB, env.LIVE_SESSION_ROOMS, LIVE_SESSION_ERASURES_PER_PASS),
    }),
  },

  {
    key: "person_profile_addresses",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["site:publish"],
    run: async ({ env }) => {
      const summary = await issueContributorProfileAddresses(env.DB, nowIso(), PROFILE_ADDRESSES_PER_PASS);
      // A full pass may leave more people waiting; the next pass follows at once.
      return summary.examined >= PROFILE_ADDRESSES_PER_PASS ? { summary, nextRunAt: nowIso() } : { summary };
    },
  },
  {
    key: "working_group_chair_digest",
    leaseSeconds: DEFAULT_LEASE_SECONDS,
    requiredPermissions: ["membership:write"],
    run: async ({ env }) => {
      await runWeeklyWgChairDigest(env.DB, env);
    },
  },
];
