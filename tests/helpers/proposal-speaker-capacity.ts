import { nowIso } from "../../functions/_lib/utils/time";
import type { DatabaseLike } from "../../functions/_lib/types";
import { signInProposer } from "./proposal-proof";
import { withIndependentCapacity } from "./independent-capacity";
import { ADMINISTRATOR_FIXTURE_USER_SQL, administratorGrants } from "./administrator";
import { env } from "cloudflare:workers";
import { queryAll, seedEventAndAdmin } from "./context";
import { callApi } from "./app";
import { createAdminSession } from "./auth";
import { seedWorkflowEmailTemplates } from "./event-workflow";
import { addProposalSpeaker } from "../../functions/_lib/services/proposals";
import { getEventBySlug } from "../../functions/_lib/services/events";
import {
  confirmRegistrationByToken,
  createRegistration as createRegistrationService,
} from "../../functions/_lib/services/registrations";
import { findOrCreateUser } from "../../functions/_lib/services/users";
import { issueDatabaseCapability } from "../../functions/_lib/services/capability-links";
import { createGroup } from "../../functions/_lib/services/groups";
import { fixtureDate } from "./fixture-calendar";

/** Keep mounted fixture effects inside the request lifetime before another test can reset its data. */
export function requestProposalSpeakerCapacity(request: Request): Promise<Response> {
  return callApi(env, request);
}

export async function setupProposalSpeakerCapacityWorkflow(): Promise<{
  eventId: string;
  adminUserId: string;
  adminSessionToken: string;
}> {
  const { eventId } = await seedEventAndAdmin(env.DB);
  const adminUser = (await queryAll<{ id: string; email: string }>(env.DB, ADMINISTRATOR_FIXTURE_USER_SQL))[0];
  const group = await createGroup(
    env.DB,
    { identityType: "user", id: adminUser.id, email: adminUser.email, grants: administratorGrants },
    {
      typeKey: "working_group",
      name: `Proposal speaker fixture ${crypto.randomUUID()}`,
      visibility: "authenticated",
      eligibilityMode: "open",
    },
  );
  await env.DB.prepare("UPDATE events SET owner_group_id = ? WHERE id = ?").bind(group.id, eventId).run();
  await seedWorkflowEmailTemplates(env.DB, adminUser.id);
  const adminSessionToken = await createAdminSession(env.DB, adminUser.id, "test-admin-token");
  return { eventId, adminUserId: adminUser.id, adminSessionToken };
}

export async function inviteSpeakerAndSubmitCapacityProposal(
  adminSessionToken: string,
  { speakerEmailVerified = true }: { speakerEmailVerified?: boolean } = {},
): Promise<{
  speakerManageToken: string;
  proposalId: string;
  coSpeakerUserId: string;
  proposalManageToken: string;
}> {
  const event = (
    await queryAll<{ id: string; owner_group_id: string }>(
      env.DB,
      "SELECT id, owner_group_id FROM events WHERE slug = 'pqc-2026' LIMIT 1",
    )
  )[0];
  const invitationBase = `/api/v1/groups/${event.owner_group_id}/events/${event.id}/invites/speakers`;
  const invites = [{ email: "speaker@example.test", firstName: "Speaker", lastName: "Test", sourceType: "direct" }];
  const previewResponse = await requestProposalSpeakerCapacity(
    new Request(`https://app.test${invitationBase}/preview`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminSessionToken}` },
      body: JSON.stringify({ invites }),
    }),
  );
  const preview = (await previewResponse.json()) as { previewToken: string; inviteDigest: string };
  const inviteResponse = await requestProposalSpeakerCapacity(
    new Request(`https://app.test${invitationBase}/bulk`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminSessionToken}` },
      body: JSON.stringify({ invites, previewToken: preview.previewToken, inviteDigest: preview.inviteDigest }),
    }),
  );
  if (inviteResponse.status !== 200) throw new Error(`Speaker invite failed: ${inviteResponse.status}`);
  await inviteResponse.json();
  const invite = (
    await queryAll<{ id: string }>(
      env.DB,
      "SELECT id FROM invites WHERE invitee_email = ? AND invite_type = 'speaker' ORDER BY created_at DESC LIMIT 1",
      "speaker@example.test",
    )
  )[0];
  const inviteToken = await issueDatabaseCapability({
    db: env.DB,
    signingSecret: env.INTERNAL_SIGNING_SECRET!,
    purpose: "invite",
    resourceId: invite.id,
  });
  const proposer = await signInProposer({ environment: env, email: "speaker@example.test" });
  const proposalResponse = await requestProposalSpeakerCapacity(
    new Request("https://app.test/api/v1/events/pqc-2026/proposals", {
      method: "POST",
      headers: { "content-type": "application/json", ...proposer.headers },
      body: JSON.stringify({
        inviteToken,
        ...withIndependentCapacity({ unaffiliatedAttestation: true }),
        proposer: {
          firstName: "Speaker",
          lastName: "Test",
          email: "speaker@example.test",
          actingIdentityId: null,
          bio: "Experienced speaker in post-quantum cryptography.",
        },
        proposal: {
          type: "talk",
          title: "Post-Quantum Migration Strategies",
          abstract:
            "A practical guide to migrating enterprise PKI to quantum-safe algorithms covering risk assessment, dual-stack rollout, and governance frameworks.",
        },
        consents: [{ termKey: "speaker-terms", version: "v1" }],
      }),
    }),
  );
  if (proposalResponse.status !== 200) {
    const errorBody = await proposalResponse.text();
    throw new Error(`Proposal submission failed: ${proposalResponse.status} ${errorBody}`);
  }
  const { proposalId, manageToken } = (await proposalResponse.json()) as { proposalId: string; manageToken: string };
  const [coSpeakerUser] = await queryAll<{ id: string }>(
    env.DB,
    "SELECT id FROM users WHERE email = 'cospeaker@example.test' LIMIT 1",
  );
  const user = coSpeakerUser
    ? { id: coSpeakerUser.id }
    : await findOrCreateUser(env.DB, {
        email: "cospeaker@example.test",
        firstName: "Co",
        lastName: "Speaker",
      });
  // Capacity fixtures describe an established participant; issue their invitation after mailbox proof.
  if (speakerEmailVerified)
    await env.DB.prepare(
      "UPDATE users SET email_verified_at=COALESCE(email_verified_at,?),email_verification_method='magic_link' WHERE id=?",
    )
      .bind(nowIso(), user.id)
      .run();
  const { manageToken: speakerManageToken } = await addProposalSpeaker(env.DB, {
    proposalId,
    userId: user.id,
    role: "co_speaker",
    invitedEmail: "cospeaker@example.test",
    signingSecret: env.INTERNAL_SIGNING_SECRET!,
  });
  return { speakerManageToken, proposalId, coSpeakerUserId: user.id, proposalManageToken: manageToken };
}

export async function seedAcceptedSpeakerRegistration(input: {
  eventId: string;
  proposalId: string;
  speakerUserId: string;
}): Promise<string> {
  const event = await getEventBySlug(env.DB, "pqc-2026");
  await env.DB.prepare(
    `INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
     VALUES ('speaker-capacity-day', ?, '${fixtureDate("2026-12-01")}', 'Day 1', 1, 0, datetime('now'), datetime('now'))`,
  )
    .bind(input.eventId)
    .run();
  const holder = await findOrCreateUser(env.DB, {
    email: "speaker-capacity-holder@example.test",
    firstName: "Capacity",
    lastName: "Holder",
  });
  const holderRegistration = await createRegistrationService(env.DB, {
    event,
    userId: holder.id,
    dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
    sourceType: "direct",
    confirmationTtlHours: 48,
    signingSecret: env.INTERNAL_SIGNING_SECRET!,
  });
  await confirmRegistrationByToken(env.DB, {
    token: holderRegistration.confirmationToken as string,
    waitlistClaimWindowHours: 24,
    signingSecret: env.INTERNAL_SIGNING_SECRET!,
  });
  await env.DB.prepare("UPDATE session_proposals SET status = 'accepted', updated_at = datetime('now') WHERE id = ?")
    .bind(input.proposalId)
    .run();
  const speakerRegistration = await createRegistrationService(env.DB, {
    event,
    userId: input.speakerUserId,
    dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
    sourceType: "direct",
    confirmationTtlHours: 48,
    signingSecret: env.INTERNAL_SIGNING_SECRET!,
  });
  await confirmRegistrationByToken(env.DB, {
    token: speakerRegistration.confirmationToken as string,
    waitlistClaimWindowHours: 24,
    signingSecret: env.INTERNAL_SIGNING_SECRET!,
  });
  return speakerRegistration.registration.id;
}

export async function seedPendingSpeakerRegistration(input: {
  eventId: string;
  speakerUserId: string;
}): Promise<string> {
  const event = await getEventBySlug(env.DB, "pqc-2026");
  await env.DB.prepare(
    `INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
     VALUES ('speaker-capacity-day', ?, '${fixtureDate("2026-12-01")}', 'Day 1', 1, 0, datetime('now'), datetime('now'))`,
  )
    .bind(input.eventId)
    .run();
  const holder = await findOrCreateUser(env.DB, {
    email: "speaker-capacity-holder@example.test",
    firstName: "Capacity",
    lastName: "Holder",
  });
  const holderRegistration = await createRegistrationService(env.DB, {
    event,
    userId: holder.id,
    dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
    sourceType: "direct",
    confirmationTtlHours: 48,
    signingSecret: env.INTERNAL_SIGNING_SECRET!,
  });
  await confirmRegistrationByToken(env.DB, {
    token: holderRegistration.confirmationToken as string,
    waitlistClaimWindowHours: 24,
    signingSecret: env.INTERNAL_SIGNING_SECRET!,
  });
  const speakerRegistration = await createRegistrationService(env.DB, {
    event,
    userId: input.speakerUserId,
    dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "in_person" }],
    sourceType: "direct",
    confirmationTtlHours: 48,
    signingSecret: env.INTERNAL_SIGNING_SECRET!,
  });
  await confirmRegistrationByToken(env.DB, {
    token: speakerRegistration.confirmationToken as string,
    waitlistClaimWindowHours: 24,
    signingSecret: env.INTERNAL_SIGNING_SECRET!,
  });
  return speakerRegistration.registration.id;
}

export function raceBeforeFirstBatch(action: () => Promise<void>): DatabaseLike {
  const baseDb: DatabaseLike = env.DB;
  let raced = false;
  return {
    prepare: (query) => baseDb.prepare(query),
    async batch(statements) {
      if (!raced) {
        raced = true;
        await action();
      }
      return baseDb.batch(statements);
    },
  };
}
