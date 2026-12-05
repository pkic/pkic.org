import { createExecutionContext, env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import app, { callApi } from "./helpers/app";
import { isAppError } from "../functions/_lib/errors";
import {
  groupVoteDetailResponseSchema,
  groupVoteResultsResponseSchema,
  groupVotesListResponseSchema,
} from "../assets/shared/schemas/group-votes";
import { publicVotesListResponseSchema } from "../assets/shared/schemas/votes";
import {
  groupVoteBallotsAuditResponseSchema,
  groupVoteLifecycleTransitionResponseSchema,
  groupVoteMutationResponseSchema,
} from "../assets/shared/schemas/group-vote-management";
import {
  groupVoteProposalApproveResponseSchema,
  groupVoteProposalCreateResponseSchema,
  groupVoteProposalDetailResponseSchema,
  groupVoteProposalEndorseResponseSchema,
  groupVoteProposalRejectResponseSchema,
  groupVoteProposalsListResponseSchema,
} from "../assets/shared/schemas/group-vote-proposals";
import { buildOffsetPageSql } from "../functions/_lib/db/pagination";
import type { DatabaseLike } from "../functions/_lib/types";
import { activeGroupMembershipAuthorizationEvidence } from "../functions/_lib/services/groups/access";
import {
  ACTIVE_VOTER_MEMBERSHIP_SQL,
  activeVoterMembershipBindings,
} from "../functions/_lib/services/votes/voter-eligibility";
import {
  approveVoteProposal,
  buildGroupVoteProposalsPageQuery,
  buildGroupVotesPageQuery,
  closeDueVotes,
  computeMotionResult,
  createVoteDirect,
  endorseVoteProposal,
  getVoteProposalDetailForMember,
  getVoteResultsForMember,
  listBallotsForManager,
  listVisibleVotesForMember,
  listVoteProposals,
  rejectVoteProposal,
  submitBallot,
  submitVoteProposal,
  tallyElectionRound,
  transitionManagedVote,
  updateVoteVisibility,
  updateVoteSettings,
} from "../functions/_lib/services/votes";
import { hasVoteManagementAuthorization } from "../functions/_lib/services/votes/vote-access";
import { createAdminSession, createMemberSession } from "./helpers/auth";
import { gateNextBatch, gateNextRun } from "./helpers/d1-batch-gate";
import { queryAll } from "./helpers/context";
import { grantGroupLeadershipCapacity } from "./helpers/group-leadership";
import { addRepresentative, insertUser } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";
import {
  TEST_GROUPS,
  authorizedRequest,
  createCanonicalVote,
  createMultiOrganizationUser,
  createOrganizationCapacity,
  joinVotingGroup,
  resolveAuthMember,
  seedVotingAdmin,
} from "./helpers/voting";
import { fixtureDate } from "./helpers/fixture-calendar";

async function call(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return app.fetch(authorizedRequest(token, path, init), env, createExecutionContext());
}

async function callWithDb(db: DatabaseLike, token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return app.fetch(authorizedRequest(token, path, init), { ...env, DB: db }, createExecutionContext());
}

async function callAnonymous(path: string): Promise<Response> {
  return app.fetch(new Request(new URL(path, "https://app.test")), env, createExecutionContext());
}

async function assignGroupRole(
  userId: string,
  groupId: string,
  roleId: "role-group_lead" | "role-group_deputy_lead" = "role-group_lead",
): Promise<{ roleId: string; memberId: string }> {
  const granted = await grantGroupLeadershipCapacity(env.DB, groupId, userId, { roleId });
  return { roleId: granted.roleAssignmentId, memberId: granted.memberId };
}

describe("canonical group voting", () => {
  let admin: Awaited<ReturnType<typeof seedVotingAdmin>>["admin"];
  let adminToken: string;

  beforeEach(async () => {
    await resetDb();
    await env.DB.prepare("UPDATE groups SET min_endorsers_for_ballot = 0 WHERE id IN (?, ?, ?)")
      .bind(TEST_GROUPS.allMembers, TEST_GROUPS.pqc, TEST_GROUPS.cm)
      .run();
    ({ admin, adminToken } = await seedVotingAdmin(env.DB));
  });

  it("creates a vote with one canonical owner group and explicit electorate", async () => {
    const response = await call(adminToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes`, {
      method: "POST",
      body: JSON.stringify({
        title: "Canonical architecture vote",
        voteType: "motion",
        electorateMode: "per_member",
        thresholdType: "simple_majority",
        closesAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      vote: { ownerGroupId: string; ownerGroupName: string; electorateMode: string; status: string };
    };
    expect(body.vote).toMatchObject({
      ownerGroupId: TEST_GROUPS.pqc,
      ownerGroupName: "Post-Quantum Cryptography Working Group",
      electorateMode: "per_member",
      status: "open",
    });
  });

  it("lets effective group leadership create only for its managed group", async () => {
    const leaderId = await insertUser(env.DB, "vote-leader@example.test");
    const leadership = await assignGroupRole(leaderId, TEST_GROUPS.pqc);
    const leaderToken = await createAdminSession(
      env.DB,
      leaderId,
      "vote-leader-session",
      undefined,
      leadership.memberId,
    );
    const body = {
      title: "Leadership vote",
      voteType: "motion",
      electorateMode: "per_person",
      thresholdType: "simple_majority",
      closesAt: new Date(Date.now() + 60_000).toISOString(),
    };
    expect(
      (
        await call(leaderToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes`, {
          method: "POST",
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(leaderToken, `/api/v1/groups/${TEST_GROUPS.cm}/votes`, {
          method: "POST",
          body: JSON.stringify({ ...body, title: "Wrong group" }),
        })
      ).status,
    ).toBe(403);
  });

  it("uses the selected group as the immutable vote-management boundary", async () => {
    const leaderId = await insertUser(env.DB, "selected-group-vote-manager@example.test");
    const leadership = await assignGroupRole(leaderId, TEST_GROUPS.pqc);
    await assignGroupRole(leaderId, TEST_GROUPS.cm);
    const leader = {
      identityType: "user" as const,
      id: leaderId,
      email: "selected-group-vote-manager@example.test",
      role: "user",
      memberId: leadership.memberId,
    };
    const leaderToken = await createAdminSession(
      env.DB,
      leaderId,
      `selected-vote-manager-${crypto.randomUUID()}`,
      undefined,
      leadership.memberId,
    );
    const createdResponse = await call(leaderToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes`, {
      method: "POST",
      body: JSON.stringify({
        title: "Selected-group managed vote",
        voteType: "motion",
        ownerGroupId: TEST_GROUPS.cm,
        electorateMode: "per_member",
        thresholdType: "simple_majority",
        closesAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    });
    expect(createdResponse.status, await createdResponse.clone().text()).toBe(200);
    const created = groupVoteMutationResponseSchema.parse(await createdResponse.json()).vote;
    expect(created.ownerGroupId).toBe(TEST_GROUPS.pqc);

    await expect(
      updateVoteSettings(env.DB, leader, created.id, { title: "Wrong context" }, TEST_GROUPS.cm),
    ).rejects.toSatisfy((error: unknown) => isAppError(error) && error.code === "VOTE_MANAGEMENT_CHANGED");
    expect(
      (
        await call(leaderToken, `/api/v1/groups/${TEST_GROUPS.cm}/votes/${created.id}`, {
          method: "PATCH",
          body: JSON.stringify({ title: "Still wrong context" }),
        })
      ).status,
    ).toBe(403);

    await env.DB.prepare(
      "INSERT INTO vote_group_grants (vote_id, group_id, capability, created_at) VALUES (?, ?, 'manage', datetime('now'))",
    )
      .bind(created.id, TEST_GROUPS.cm)
      .run();
    const updatedResponse = await call(leaderToken, `/api/v1/groups/${TEST_GROUPS.cm}/votes/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "Managed through explicit sharing" }),
    });
    expect(updatedResponse.status, await updatedResponse.clone().text()).toBe(200);
    expect(groupVoteMutationResponseSchema.parse(await updatedResponse.json()).vote.title).toBe(
      "Managed through explicit sharing",
    );

    const participant = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.cm, participant.userId, [participant.memberId]);
    const memberToken = await createMemberSession(
      env.DB,
      participant.userId,
      `selected-vote-member-${crypto.randomUUID()}`,
    );
    expect(
      (
        await call(memberToken, `/api/v1/groups/${TEST_GROUPS.cm}/votes/${created.id}/visibility`, {
          method: "PATCH",
          body: JSON.stringify({ visibility: "public" }),
        })
      ).status,
    ).toBe(403);
  });

  it("keeps owner-scoped vote permission distinct from grantee-group management", async () => {
    const vote = await createCanonicalVote(env.DB, admin, { title: "Owner permission boundary" });
    const managerId = await insertUser(env.DB, "owner-vote-permission@example.test");
    const actor = {
      identityType: "user" as const,
      id: managerId,
      email: "owner-vote-permission@example.test",
      role: "user",
    };
    const permissionId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO permission_grants
             (id, user_id, permission, context_type, context_id, granted_by_user_id, created_at)
           VALUES (?, ?, 'votes:manage', 'group', ?, ?, datetime('now'))`,
      ).bind(permissionId, managerId, TEST_GROUPS.pqc, admin.id),
      env.DB.prepare(
        `INSERT INTO vote_group_grants (vote_id, group_id, capability, created_at)
           VALUES (?, ?, 'manage', datetime('now'))`,
      ).bind(vote.id, TEST_GROUPS.cm),
    ]);

    expect(await hasVoteManagementAuthorization(env.DB, actor, vote.id, TEST_GROUPS.pqc)).toBe(true);
    expect(await hasVoteManagementAuthorization(env.DB, actor, vote.id, TEST_GROUPS.cm)).toBe(false);
    expect(await hasVoteManagementAuthorization(env.DB, actor, vote.id)).toBe(true);

    const gate = gateNextBatch(env.DB);
    const pending = updateVoteSettings(gate.db, actor, vote.id, { title: "Must not commit" }, TEST_GROUPS.pqc);
    await gate.reached;
    await env.DB.prepare("UPDATE permission_grants SET revoked_at = datetime('now') WHERE id = ?")
      .bind(permissionId)
      .run();
    gate.release();
    await expect(pending).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === "VOTE_MANAGEMENT_CHANGED",
    );
    expect(await queryAll(env.DB, "SELECT title FROM votes WHERE id = ?", vote.id)).toEqual([
      { title: "Owner permission boundary" },
    ]);
  });

  it("lists identifiable ballots newest first by default", async () => {
    const vote = await createCanonicalVote(env.DB, admin, { title: "Ordered ballot audit" });
    const earlier = await createOrganizationCapacity(env.DB);
    const later = await createOrganizationCapacity(env.DB);
    for (const capacity of [earlier, later]) {
      await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
      await submitBallot(
        env.DB,
        await resolveAuthMember(env.DB, capacity.userId),
        vote.id,
        capacity.memberId,
        "in_favor",
        null,
      );
    }
    await env.DB.prepare("UPDATE vote_ballots SET submitted_at = ? WHERE vote_id = ? AND member_id = ?")
      .bind("2026-01-01T00:00:00.000Z", vote.id, earlier.memberId)
      .run();
    await env.DB.prepare("UPDATE vote_ballots SET submitted_at = ? WHERE vote_id = ? AND member_id = ?")
      .bind("2026-01-02T00:00:00.000Z", vote.id, later.memberId)
      .run();

    const response = await call(adminToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}/ballots`);
    expect(response.status, await response.clone().text()).toBe(200);
    const { ballots } = groupVoteBallotsAuditResponseSchema.parse(await response.json());
    expect(ballots.map((ballot) => ballot.memberId)).toEqual([later.memberId, earlier.memberId]);
    // People and organizations by name, not by identifier.
    for (const ballot of ballots) {
      expect(ballot.voterName).not.toBe(ballot.userId);
      expect(ballot.memberName).toEqual(expect.any(String));
    }
  });

  it("searches and sorts the ballot audit by the choice it shows", async () => {
    const election = await createCanonicalVote(env.DB, admin, {
      title: "Audited election",
      voteType: "election",
      candidates: [{ name: "Zelda Zimmer" }, { name: "Aaron Abel" }],
    });
    const candidates = await queryAll<{ id: string; candidate_name: string }>(
      env.DB,
      "SELECT id, candidate_name FROM vote_candidates WHERE vote_id = ?",
      [election.id],
    );
    const candidateId = (name: string) => candidates.find((candidate) => candidate.candidate_name === name)!.id;
    for (const name of ["Zelda Zimmer", "Aaron Abel"]) {
      const capacity = await createOrganizationCapacity(env.DB);
      await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
      await submitBallot(
        env.DB,
        await resolveAuthMember(env.DB, capacity.userId),
        election.id,
        capacity.memberId,
        candidateId(name),
        null,
      );
    }
    const audit = async (query: string) => {
      const response = await callApi(
        env,
        authorizedRequest(adminToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${election.id}/ballots?${query}`),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return groupVoteBallotsAuditResponseSchema
        .parse(await response.json())
        .ballots.map((ballot) => ballot.candidateName);
    };
    expect(await audit("q=Zelda")).toEqual(["Zelda Zimmer"]);
    expect(await audit("sort=choice")).toEqual(["Aaron Abel", "Zelda Zimmer"]);
    expect(await audit("sort=-choice")).toEqual(["Zelda Zimmer", "Aaron Abel"]);

    const motion = await createCanonicalVote(env.DB, admin, { title: "Audited motion" });
    const voter = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, voter.userId, [voter.memberId]);
    await submitBallot(
      env.DB,
      await resolveAuthMember(env.DB, voter.userId),
      motion.id,
      voter.memberId,
      "in_favor",
      null,
    );
    const found = await call(adminToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${motion.id}/ballots?q=In%20favor`);
    expect(groupVoteBallotsAuditResponseSchema.parse(await found.json()).ballots).toHaveLength(1);
  });

  it("keeps identifiable ballots behind exact selected-group management", async () => {
    const vote = await createCanonicalVote(env.DB, admin, { title: "Audited group vote" });
    const capacity = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    await submitBallot(
      env.DB,
      await resolveAuthMember(env.DB, capacity.userId),
      vote.id,
      capacity.memberId,
      "in_favor",
      null,
    );

    const response = await call(adminToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}/ballots?limit=1`);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(groupVoteBallotsAuditResponseSchema.parse(await response.json())).toMatchObject({
      ballots: [{ userId: capacity.userId, memberId: capacity.memberId, choice: "in_favor" }],
      page: { total: 1, hasMore: false },
    });
    expect((await call(adminToken, `/api/v1/groups/${TEST_GROUPS.cm}/votes/${vote.id}/ballots`)).status).toBe(403);

    const managerId = await insertUser(env.DB, "revoked-ballot-auditor@example.test");
    const leadership = await assignGroupRole(managerId, TEST_GROUPS.cm);
    const manager = {
      identityType: "user" as const,
      id: managerId,
      email: "revoked-ballot-auditor@example.test",
      role: "user",
      memberId: leadership.memberId,
    };
    await env.DB.prepare(
      "INSERT INTO vote_group_grants (vote_id, group_id, capability, created_at) VALUES (?, ?, 'manage', datetime('now'))",
    )
      .bind(vote.id, TEST_GROUPS.cm)
      .run();
    const gate = gateNextBatch(env.DB);
    const pending = listBallotsForManager(gate.db, manager, vote.id, { limit: 20, offset: 0 }, TEST_GROUPS.cm);
    await gate.reached;
    await env.DB.prepare("DELETE FROM vote_group_grants WHERE vote_id = ? AND group_id = ? AND capability = 'manage'")
      .bind(vote.id, TEST_GROUPS.cm)
      .run();
    gate.release();
    await expect(pending).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === "VOTE_MANAGEMENT_CHANGED",
    );
  });

  it("correlates a live manage grant with authority over that same grantee group", async () => {
    const vote = await createCanonicalVote(env.DB, admin, { title: "Correlated management vote" });
    const managerId = await insertUser(env.DB, "correlated-vote-manager@example.test");
    const leadership = await assignGroupRole(managerId, TEST_GROUPS.cm);
    const actor = {
      identityType: "user" as const,
      id: managerId,
      email: "correlated-vote-manager@example.test",
      role: "user",
      memberId: leadership.memberId,
    };
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO vote_group_grants (vote_id, group_id, capability, created_at) VALUES (?, ?, 'manage', datetime('now'))",
      ).bind(vote.id, TEST_GROUPS.cm),
      env.DB.prepare(
        "INSERT INTO vote_group_grants (vote_id, group_id, capability, created_at) VALUES (?, ?, 'manage', datetime('now'))",
      ).bind(vote.id, TEST_GROUPS.allMembers),
    ]);

    const gate = gateNextBatch(env.DB);
    const pending = updateVoteVisibility(gate.db, actor, vote.id, { visibility: "public" });
    await gate.reached;
    await env.DB.prepare("DELETE FROM vote_group_grants WHERE vote_id = ? AND group_id = ? AND capability = 'manage'")
      .bind(vote.id, TEST_GROUPS.cm)
      .run();
    gate.release();

    await expect(pending).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === "VOTE_MANAGEMENT_CHANGED",
    );
    expect(await queryAll(env.DB, "SELECT visibility FROM votes WHERE id = ?", vote.id)).toEqual([
      { visibility: "private" },
    ]);
  });

  it("rechecks vote creation permission inside the D1 batch", async () => {
    const leaderId = await insertUser(env.DB, "revoked-vote-leader@example.test");
    const leadership = await assignGroupRole(leaderId, TEST_GROUPS.pqc);
    const actor = {
      identityType: "user" as const,
      id: leaderId,
      email: "revoked-vote-leader@example.test",
      role: "user",
      memberId: leadership.memberId,
    };
    const gate = gateNextBatch(env.DB);
    const pending = createVoteDirect(gate.db, actor, {
      title: "Must roll back after revocation",
      voteType: "motion",
      ownerGroupId: TEST_GROUPS.pqc,
      electorateMode: "per_person",
      thresholdType: "simple_majority",
      closesAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await gate.reached;
    await env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE id = ?")
      .bind(leadership.roleId)
      .run();
    gate.release();
    await expect(pending).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === "VOTE_CREATE_AUTHORIZATION_CHANGED",
    );
    expect(await queryAll(env.DB, "SELECT id FROM votes WHERE title = 'Must roll back after revocation'")).toHaveLength(
      0,
    );
  });

  it("rolls back the whole aggregate when a candidate insert fails", async () => {
    await env.DB.prepare(
      `CREATE TRIGGER test_reject_vote_candidate BEFORE INSERT ON vote_candidates
       BEGIN SELECT RAISE(ABORT, 'candidate rejected by test'); END`,
    ).run();
    await expect(
      createCanonicalVote(env.DB, admin, {
        title: "Atomic election",
        voteType: "election",
        thresholdType: "simple_majority",
        candidates: [{ name: "Alice" }, { name: "Bob" }],
      }),
    ).rejects.toThrow("candidate rejected by test");
    expect(await queryAll(env.DB, "SELECT id FROM votes WHERE title = 'Atomic election'")).toHaveLength(0);
    expect(await queryAll(env.DB, "SELECT id FROM vote_candidates")).toHaveLength(0);
    await env.DB.prepare("DROP TRIGGER test_reject_vote_candidate").run();
  });

  it("keeps separate ballots for every represented Member and lets any current representative update one", async () => {
    const capacityA = await createOrganizationCapacity(env.DB, { organizationName: "Organization A" });
    const capacityB = await createOrganizationCapacity(env.DB, {
      userId: capacityA.userId,
      category: "B",
      organizationName: "Organization B",
    });
    const secondRepresentativeId = await insertUser(env.DB, "second-representative@example.test");
    const secondRepresentativeIdentityId = await addRepresentative(env.DB, capacityA.memberId, secondRepresentativeId);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacityA.userId, [capacityA.memberId, capacityB.memberId]);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, secondRepresentativeId, [capacityA.memberId]);
    const vote = await createCanonicalVote(env.DB, admin);
    const firstRepresentativeA = await resolveAuthMember(
      env.DB,
      capacityA.userId,
      crypto.randomUUID(),
      capacityA.identityId,
    );
    const firstRepresentativeB = await resolveAuthMember(
      env.DB,
      capacityA.userId,
      crypto.randomUUID(),
      capacityB.identityId,
    );
    const secondRepresentative = await resolveAuthMember(
      env.DB,
      secondRepresentativeId,
      crypto.randomUUID(),
      secondRepresentativeIdentityId,
    );

    await submitBallot(env.DB, firstRepresentativeA, vote.id, capacityA.memberId, "in_favor", null);
    await submitBallot(env.DB, firstRepresentativeB, vote.id, capacityB.memberId, "opposed", null);
    // Without naming the ballot it replaces, a colleague cannot overwrite the recorded one.
    await expect(
      submitBallot(env.DB, secondRepresentative, vote.id, capacityA.memberId, "abstain", null),
    ).rejects.toMatchObject({ code: "BALLOT_CHANGED" });
    const [recorded] = await queryAll<{ updated_at: string }>(
      env.DB,
      "SELECT updated_at FROM vote_ballots WHERE vote_id = ? AND member_id = ?",
      [vote.id, capacityA.memberId],
    );
    await submitBallot(env.DB, secondRepresentative, vote.id, capacityA.memberId, "abstain", null, undefined, {
      replacesBallotCastAt: recorded.updated_at,
    });

    expect(
      await queryAll<{ member_id: string; user_id: string; choice: string }>(
        env.DB,
        "SELECT member_id, user_id, choice FROM vote_ballots WHERE vote_id = ? ORDER BY member_id",
        vote.id,
      ),
    ).toEqual(
      [
        { member_id: capacityA.memberId, user_id: secondRepresentativeId, choice: "abstain" },
        { member_id: capacityB.memberId, user_id: capacityA.userId, choice: "opposed" },
      ].sort((left, right) => left.member_id.localeCompare(right.member_id)),
    );
  });

  it("refuses to replace a Member ballot the representative has not seen", async () => {
    const capacity = await createOrganizationCapacity(env.DB, { organizationName: "Organization A" });
    const colleagueId = await insertUser(env.DB, "colleague@example.test");
    const colleagueIdentityId = await addRepresentative(env.DB, capacity.memberId, colleagueId);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, colleagueId, [capacity.memberId]);
    const vote = await createCanonicalVote(env.DB, admin);
    const first = await resolveAuthMember(env.DB, capacity.userId, crypto.randomUUID(), capacity.identityId);
    const colleague = await resolveAuthMember(env.DB, colleagueId, crypto.randomUUID(), colleagueIdentityId);

    await submitBallot(env.DB, first, vote.id, capacity.memberId, "opposed", null, undefined, {
      replacesBallotCastAt: null,
    });
    const [{ updated_at: castAt }] = await queryAll<{ updated_at: string }>(
      env.DB,
      "SELECT updated_at FROM vote_ballots WHERE vote_id = ? AND member_id = ?",
      [vote.id, capacity.memberId],
    );

    await expect(
      submitBallot(env.DB, colleague, vote.id, capacity.memberId, "in_favor", null, undefined, {
        replacesBallotCastAt: null,
      }),
    ).rejects.toMatchObject({ code: "BALLOT_CHANGED" });
    await submitBallot(env.DB, colleague, vote.id, capacity.memberId, "in_favor", null, undefined, {
      replacesBallotCastAt: castAt,
    });

    expect(
      await queryAll<{ user_id: string; choice: string }>(
        env.DB,
        "SELECT user_id, choice FROM vote_ballots WHERE vote_id = ? AND member_id = ?",
        [vote.id, capacity.memberId],
      ),
    ).toEqual([{ user_id: colleagueId, choice: "in_favor" }]);
  });

  it("rejects a stale mounted replacement and advances revisions within one millisecond", async () => {
    const capacity = await createOrganizationCapacity(env.DB, { organizationName: "Synthetic ballot organization" });
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    const vote = await createCanonicalVote(env.DB, admin);
    const token = await createMemberSession(
      env.DB,
      capacity.userId,
      "synthetic-replacement-session",
      undefined,
      capacity.identityId,
    );
    const path = `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}`;
    const submit = (choice: string, replacesBallotCastAt: string | null) =>
      callApi(
        env,
        authorizedRequest(token, `${path}/ballots`, {
          method: "POST",
          body: JSON.stringify({ memberId: capacity.memberId, choice, replacesBallotCastAt }),
        }),
      );
    expect((await submit("opposed", null)).status).toBe(200);
    const detail = groupVoteDetailResponseSchema.parse(
      await (await callApi(env, authorizedRequest(token, path))).json(),
    );
    const recorded = detail.vote.memberBallots![0].recorded!;
    expect(recorded).toMatchObject({ choice: "opposed", castByYou: true });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(recorded.castAt));
    try {
      expect((await submit("in_favor", recorded.castAt)).status).toBe(200);
      const stale = await submit("abstain", recorded.castAt);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: { code: "BALLOT_CHANGED" } });
      const rows = await queryAll<{ choice: string; updated_at: string }>(
        env.DB,
        "SELECT choice, updated_at FROM vote_ballots WHERE vote_id = ? AND member_id = ?",
        vote.id,
        capacity.memberId,
      );
      expect(rows).toEqual([
        { choice: "in_favor", updated_at: new Date(Date.parse(recorded.castAt) + 1).toISOString() },
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it("refuses an unseen ballot inserted after the replacement request's reads", async () => {
    const capacity = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    const vote = await createCanonicalVote(env.DB, admin);
    const member = await resolveAuthMember(env.DB, capacity.userId, crypto.randomUUID(), capacity.identityId);
    const gate = gateNextRun(env.DB);
    const pending = submitBallot(gate.db, member, vote.id, capacity.memberId, "in_favor", null);
    await gate.reached;
    await submitBallot(env.DB, member, vote.id, capacity.memberId, "opposed", null);
    gate.release();
    await expect(pending).rejects.toMatchObject({ code: "BALLOT_CHANGED" });
    expect(await queryAll(env.DB, "SELECT choice FROM vote_ballots WHERE vote_id = ?", vote.id)).toEqual([
      { choice: "opposed" },
    ]);
  });

  it("uses the editable D1 category policy for both per-Member and per-person ballots", async () => {
    const capacity = await createOrganizationCapacity(env.DB, { category: "H1" });
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    const member = await resolveAuthMember(env.DB, capacity.userId, crypto.randomUUID(), capacity.identityId);
    const memberVote = await createCanonicalVote(env.DB, admin);

    await expect(submitBallot(env.DB, member, memberVote.id, capacity.memberId, "in_favor", null)).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === "MEMBER_BALLOT_NOT_AUTHORIZED",
    );

    await env.DB.prepare(
      "UPDATE membership_categories SET is_voting = 1, revision = revision + 1 WHERE code = 'H1'",
    ).run();
    await submitBallot(env.DB, member, memberVote.id, capacity.memberId, "in_favor", null);

    const personVote = await createCanonicalVote(env.DB, admin, { electorateMode: "per_person" });
    await submitBallot(env.DB, member, personVote.id, null, "opposed", null);
    expect(
      await queryAll<{ vote_id: string; member_id: string | null }>(
        env.DB,
        "SELECT vote_id, member_id FROM vote_ballots WHERE vote_id IN (?, ?) ORDER BY vote_id",
        memberVote.id,
        personVote.id,
      ),
    ).toHaveLength(2);

    await env.DB.prepare(
      "UPDATE membership_categories SET is_voting = 0, revision = revision + 1 WHERE code = 'H1'",
    ).run();
    const visible = await listVisibleVotesForMember(env.DB, member, { limit: 20, offset: 0 });
    expect(visible.votes.find((vote) => vote.id === personVote.id)?.canCastBallot).toBe(false);
  });

  it("rechecks the D1 voting-category policy in the ballot UPSERT", async () => {
    const capacity = await createOrganizationCapacity(env.DB, { category: "A" });
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    const vote = await createCanonicalVote(env.DB, admin);
    const member = await resolveAuthMember(env.DB, capacity.userId);
    const gate = gateNextRun(env.DB);
    const pending = submitBallot(gate.db, member, vote.id, capacity.memberId, "in_favor", null);
    await gate.reached;
    await env.DB.prepare(
      "UPDATE membership_categories SET is_voting = 0, revision = revision + 1 WHERE code = 'A'",
    ).run();
    gate.release();

    await expect(pending).rejects.toSatisfy((error: unknown) => isAppError(error) && error.code === "VOTE_CHANGED");
    expect(await queryAll(env.DB, "SELECT id FROM vote_ballots WHERE vote_id = ?", vote.id)).toHaveLength(0);
  });

  it("rejects selecting a Member that the caller cannot represent in a participating group", async () => {
    const eligible = await createOrganizationCapacity(env.DB);
    const other = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, eligible.userId, [eligible.memberId]);
    const vote = await createCanonicalVote(env.DB, admin);
    const member = await resolveAuthMember(env.DB, eligible.userId);
    await expect(submitBallot(env.DB, member, vote.id, other.memberId, "in_favor", null)).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === "MEMBER_BALLOT_NOT_AUTHORIZED",
    );
  });

  it("rechecks representative and group capacity state in the ballot UPSERT", async () => {
    const capacity = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    const vote = await createCanonicalVote(env.DB, admin);
    const member = await resolveAuthMember(env.DB, capacity.userId);
    const gate = gateNextRun(env.DB);
    const pending = submitBallot(gate.db, member, vote.id, capacity.memberId, "in_favor", null);
    await gate.reached;
    const revokedAt = new Date(Date.now() + 1_000).toISOString();
    await env.DB.prepare(
      `UPDATE identities
       SET ended_at = ?, blocked_at = ?
       WHERE id = ? AND user_id = ?`,
    )
      .bind(revokedAt, revokedAt, capacity.identityId, capacity.userId)
      .run();
    gate.release();
    await expect(pending).rejects.toSatisfy((error: unknown) => isAppError(error) && error.code === "VOTE_CHANGED");
    expect(await queryAll(env.DB, "SELECT id FROM vote_ballots WHERE vote_id = ?", vote.id)).toHaveLength(0);
  });

  it("does not let retained membership rows confer vote access through an inactive owner group", async () => {
    const capacity = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    const vote = await createCanonicalVote(env.DB, admin, { title: "Inactive owner vote" });
    const member = await resolveAuthMember(env.DB, capacity.userId);

    await env.DB.prepare("UPDATE groups SET active = 0 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    expect((await listVisibleVotesForMember(env.DB, member, { limit: 20, offset: 0 })).votes).toHaveLength(0);
    await expect(submitBallot(env.DB, member, vote.id, capacity.memberId, "in_favor", null)).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === "MEMBER_BALLOT_NOT_AUTHORIZED",
    );

    await env.DB.prepare("UPDATE groups SET active = 1 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    const gate = gateNextRun(env.DB);
    const pending = submitBallot(gate.db, member, vote.id, capacity.memberId, "in_favor", null);
    await gate.reached;
    await env.DB.prepare("UPDATE groups SET active = 0 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    gate.release();
    await expect(pending).rejects.toSatisfy((error: unknown) => isAppError(error) && error.code === "VOTE_CHANGED");
    expect(await queryAll(env.DB, "SELECT id FROM vote_ballots WHERE vote_id = ?", vote.id)).toHaveLength(0);
    await env.DB.prepare("UPDATE groups SET active = 1 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
  });

  it("stores and updates exactly one ballot per person across multiple represented Members", async () => {
    const capacityA = await createOrganizationCapacity(env.DB);
    const capacityB = await createOrganizationCapacity(env.DB, { userId: capacityA.userId, category: "B" });
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacityA.userId, [capacityA.memberId, capacityB.memberId]);
    const vote = await createCanonicalVote(env.DB, admin, { electorateMode: "per_person" });
    const member = await resolveAuthMember(env.DB, capacityA.userId, crypto.randomUUID(), capacityA.identityId);
    await submitBallot(env.DB, member, vote.id, null, "in_favor", null);
    await submitBallot(env.DB, member, vote.id, undefined, "opposed", null);
    expect(await queryAll(env.DB, "SELECT member_id, choice FROM vote_ballots WHERE vote_id = ?", vote.id)).toEqual([
      { member_id: null, choice: "opposed" },
    ]);
    await expect(submitBallot(env.DB, member, vote.id, capacityA.memberId, "abstain", null)).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === "MEMBER_ID_NOT_ALLOWED",
    );
  });

  it("uses the selected group identity for proposal actions", async () => {
    await env.DB.prepare("UPDATE groups SET min_endorsers_for_ballot = 2 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    const multiOrganization = await createMultiOrganizationUser(env.DB);
    const endorser = await createOrganizationCapacity(env.DB);
    const outsider = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, multiOrganization.userId, [multiOrganization.groupMemberId]);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, endorser.userId, [endorser.memberId]);
    await joinVotingGroup(env.DB, TEST_GROUPS.cm, outsider.userId, [outsider.memberId]);
    const proposerMember = await resolveAuthMember(
      env.DB,
      multiOrganization.userId,
      crypto.randomUUID(),
      multiOrganization.groupIdentityId,
    );
    expect(proposerMember.memberId).toBe(multiOrganization.groupMemberId);
    const proposal = await submitVoteProposal(env.DB, proposerMember, {
      title: "Multi-capacity proposal",
      description: "The active group capacity differs from the default represented organization in the session.",
      voteType: "motion",
      ownerGroupId: TEST_GROUPS.pqc,
    });
    expect(
      (await listVoteProposals(env.DB, multiOrganization.userId, { limit: 20, offset: 0 })).proposals,
    ).toHaveLength(1);
    expect((await listVoteProposals(env.DB, outsider.userId, { limit: 20, offset: 0 })).proposals).toHaveLength(0);
    await expect(getVoteProposalDetailForMember(env.DB, proposal.id, outsider.userId)).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.status === 404,
    );

    await endorseVoteProposal(env.DB, proposerMember, proposal.id);
    const converted = await endorseVoteProposal(env.DB, await resolveAuthMember(env.DB, endorser.userId), proposal.id);
    expect(converted.convertedVote).toMatchObject({
      ownerGroupId: TEST_GROUPS.pqc,
      electorateMode: "per_member",
    });
  });

  it("rejects proposal configurations that cannot produce a valid vote", async () => {
    await env.DB.prepare("UPDATE groups SET min_endorsers_for_ballot = 2 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    const proposer = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, proposer.userId, [proposer.memberId]);
    const member = await resolveAuthMember(env.DB, proposer.userId);
    const opensAt = new Date(Date.now() + 120_000).toISOString();
    const closesAt = new Date(Date.now() + 60_000).toISOString();

    await expect(
      submitVoteProposal(env.DB, member, {
        title: "Election without candidates",
        description: "Proposal elections cannot be converted until candidates are represented in the proposal.",
        voteType: "election",
        ownerGroupId: TEST_GROUPS.pqc,
      }),
    ).rejects.toSatisfy((error: unknown) => isAppError(error) && error.code === "ELECTION_PROPOSAL_UNSUPPORTED");
    await expect(
      submitVoteProposal(env.DB, member, {
        title: "Invalid window",
        description: "Closing before opening must not reach storage.",
        voteType: "motion",
        ownerGroupId: TEST_GROUPS.pqc,
        proposedOpensAt: opensAt,
        proposedClosesAt: closesAt,
      }),
    ).rejects.toSatisfy((error: unknown) => isAppError(error) && error.code === "INVALID_WINDOW");
    expect(
      await queryAll(env.DB, "SELECT id FROM vote_proposals WHERE title IN (?, ?)", [
        "Election without candidates",
        "Invalid window",
      ]),
    ).toHaveLength(0);
  });

  it("revalidates a proposal window before conversion", async () => {
    await env.DB.prepare("UPDATE groups SET min_endorsers_for_ballot = 2 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    const proposer = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, proposer.userId, [proposer.memberId]);
    const proposal = await submitVoteProposal(env.DB, await resolveAuthMember(env.DB, proposer.userId), {
      title: "Window changed before approval",
      description: "Stored proposal data is validated again at the conversion boundary.",
      voteType: "motion",
      ownerGroupId: TEST_GROUPS.pqc,
      proposedOpensAt: new Date(Date.now() + 60_000).toISOString(),
      proposedClosesAt: new Date(Date.now() + 120_000).toISOString(),
    });
    await env.DB.prepare("UPDATE vote_proposals SET proposed_closes_at = proposed_opens_at WHERE id = ?")
      .bind(proposal.id)
      .run();

    await expect(approveVoteProposal(env.DB, admin, proposal.id)).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === "INVALID_WINDOW",
    );
    expect(await queryAll(env.DB, "SELECT status, vote_id FROM vote_proposals WHERE id = ?", proposal.id)).toEqual([
      { status: "open_for_endorsement", vote_id: null },
    ]);
  });

  it("binds proposal submission, discovery, detail, and endorsement to the selected group", async () => {
    await env.DB.prepare("UPDATE groups SET min_endorsers_for_ballot = 2 WHERE id IN (?, ?)")
      .bind(TEST_GROUPS.pqc, TEST_GROUPS.cm)
      .run();
    const proposer = await createOrganizationCapacity(env.DB);
    const endorser = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, proposer.userId, [proposer.memberId]);
    await joinVotingGroup(env.DB, TEST_GROUPS.cm, proposer.userId, [proposer.memberId]);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, endorser.userId, [endorser.memberId]);
    const proposerToken = await createMemberSession(env.DB, proposer.userId, `group-proposer-${crypto.randomUUID()}`);
    const endorserToken = await createMemberSession(env.DB, endorser.userId, `group-endorser-${crypto.randomUUID()}`);
    const proposedOpensAt = new Date(Date.now() + 60_000).toISOString();
    const proposedClosesAt = new Date(Date.now() + 120_000).toISOString();

    const createResponse = await call(proposerToken, `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals`, {
      method: "POST",
      body: JSON.stringify({
        title: "Selected-group proposal",
        description: "The path, rather than a caller-supplied owner, defines the proposal boundary.",
        voteType: "motion",
        ownerGroupId: TEST_GROUPS.cm,
        eligibleCategories: ["A", "B"],
        proposedOpensAt,
        proposedClosesAt,
      }),
    });
    expect(createResponse.status, await createResponse.clone().text()).toBe(200);
    const created = groupVoteProposalCreateResponseSchema.parse(await createResponse.json()).proposal;
    expect(created).toMatchObject({
      ownerGroupId: TEST_GROUPS.pqc,
      eligibleCategories: ["A", "B"],
      proposedOpensAt,
      proposedClosesAt,
      capabilities: expect.arrayContaining(["view", "endorse", "withdraw"]),
    });

    const listResponse = await call(
      proposerToken,
      `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals?q=Selected&sort=title&limit=1`,
    );
    expect(listResponse.status, await listResponse.clone().text()).toBe(200);
    expect(groupVoteProposalsListResponseSchema.parse(await listResponse.json())).toMatchObject({
      proposals: [{ id: created.id, ownerGroupId: TEST_GROUPS.pqc }],
      page: { total: 1, hasMore: false },
    });
    expect(
      groupVoteProposalsListResponseSchema.parse(
        await (await call(proposerToken, `/api/v1/groups/${TEST_GROUPS.cm}/vote-proposals`)).json(),
      ).proposals,
    ).toHaveLength(0);
    expect((await call(proposerToken, `/api/v1/groups/${TEST_GROUPS.cm}/vote-proposals/${created.id}`)).status).toBe(
      404,
    );
    const detailResponse = await call(proposerToken, `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals/${created.id}`);
    expect(detailResponse.status, await detailResponse.clone().text()).toBe(200);
    expect(groupVoteProposalDetailResponseSchema.parse(await detailResponse.json())).toMatchObject({
      proposal: { id: created.id, capabilities: expect.arrayContaining(["view", "endorse", "withdraw"]) },
      endorserUserIds: [],
    });

    const ownEndorsement = await call(
      proposerToken,
      `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals/${created.id}/endorsement`,
      { method: "POST" },
    );
    expect(ownEndorsement.status, await ownEndorsement.clone().text()).toBe(200);
    expect(groupVoteProposalEndorseResponseSchema.parse(await ownEndorsement.json()).proposal.capabilities).toContain(
      "withdraw_endorsement",
    );
    const conversion = await call(
      endorserToken,
      `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals/${created.id}/endorsement`,
      { method: "POST" },
    );
    expect(conversion.status, await conversion.clone().text()).toBe(200);
    const converted = groupVoteProposalEndorseResponseSchema.parse(await conversion.json());
    expect(converted.convertedVote).toMatchObject({ ownerGroupId: TEST_GROUPS.pqc, voteType: "motion" });
    expect(converted.proposal).toMatchObject({ status: "converted_to_vote", capabilities: ["view"] });
  });

  it("supports withdrawing an endorsement and then the proposal through mounted group routes", async () => {
    await env.DB.prepare("UPDATE groups SET min_endorsers_for_ballot = 3 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    const proposer = await createOrganizationCapacity(env.DB);
    const otherMember = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, proposer.userId, [proposer.memberId]);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, otherMember.userId, [otherMember.memberId]);
    const proposerToken = await createMemberSession(
      env.DB,
      proposer.userId,
      `withdraw-proposer-${crypto.randomUUID()}`,
    );
    const otherToken = await createMemberSession(env.DB, otherMember.userId, `withdraw-other-${crypto.randomUUID()}`);
    const createResponse = await call(proposerToken, `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals`, {
      method: "POST",
      body: JSON.stringify({
        title: "Withdraw through selected group",
        description: "Mounted mutation routes preserve the proposal owner boundary.",
        voteType: "motion",
      }),
    });
    const proposal = groupVoteProposalCreateResponseSchema.parse(await createResponse.json()).proposal;

    expect(
      (
        await call(proposerToken, `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals/${proposal.id}/endorsement`, {
          method: "POST",
        })
      ).status,
    ).toBe(200);
    const withdrawEndorsement = await call(
      proposerToken,
      `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals/${proposal.id}/endorsement`,
      { method: "DELETE" },
    );
    expect(withdrawEndorsement.status, await withdrawEndorsement.clone().text()).toBe(200);
    expect(
      await queryAll(
        env.DB,
        "SELECT endorser_user_id FROM vote_proposal_endorsements WHERE proposal_id = ?",
        proposal.id,
      ),
    ).toHaveLength(0);

    expect(
      (
        await call(otherToken, `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals/${proposal.id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(403);
    const withdrawProposal = await call(
      proposerToken,
      `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals/${proposal.id}`,
      { method: "DELETE" },
    );
    expect(withdrawProposal.status, await withdrawProposal.clone().text()).toBe(200);
    expect(await queryAll(env.DB, "SELECT status FROM vote_proposals WHERE id = ?", proposal.id)).toEqual([
      { status: "withdrawn" },
    ]);
  });

  it("rejects endorsement withdrawal when voter eligibility is revoked before commit", async () => {
    await env.DB.prepare("UPDATE groups SET min_endorsers_for_ballot = 3 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    const proposer = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, proposer.userId, [proposer.memberId]);
    const token = await createMemberSession(
      env.DB,
      proposer.userId,
      `withdraw-endorsement-race-${crypto.randomUUID()}`,
    );
    const createResponse = await call(token, `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals`, {
      method: "POST",
      body: JSON.stringify({
        title: "Endorsement withdrawal authorization race",
        description: "Eligibility must still hold when the withdrawal commits.",
        voteType: "motion",
      }),
    });
    const proposal = groupVoteProposalCreateResponseSchema.parse(await createResponse.json()).proposal;
    const endorsementPath = `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals/${proposal.id}/endorsement`;
    expect((await call(token, endorsementPath, { method: "POST" })).status).toBe(200);

    const auditBefore = await queryAll<{ count: number }>(
      env.DB,
      "SELECT COUNT(*) AS count FROM audit_log WHERE entity_type = 'vote_proposal' AND entity_id = ?",
      proposal.id,
    );
    const outboxBefore = await queryAll<{ count: number }>(env.DB, "SELECT COUNT(*) AS count FROM email_outbox");
    const gate = gateNextBatch(env.DB);
    const pending = callWithDb(gate.db, token, endorsementPath, { method: "DELETE" });
    await gate.reached;
    await env.DB.prepare(
      "UPDATE group_memberships SET left_at = '2099-01-01T00:00:00.000Z' WHERE group_id = ? AND user_id = ?",
    )
      .bind(TEST_GROUPS.pqc, proposer.userId)
      .run();
    gate.release();

    const response = await pending;
    expect(response.status, await response.clone().text()).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "MEMBERSHIP_CHANGED" } });
    expect(
      await queryAll(
        env.DB,
        "SELECT id FROM vote_proposal_endorsements WHERE proposal_id = ? AND endorser_user_id = ?",
        [proposal.id, proposer.userId],
      ),
    ).toHaveLength(1);
    expect(await queryAll(env.DB, "SELECT status FROM vote_proposals WHERE id = ?", proposal.id)).toEqual([
      { status: "open_for_endorsement" },
    ]);
    expect(
      await queryAll<{ count: number }>(
        env.DB,
        "SELECT COUNT(*) AS count FROM audit_log WHERE entity_type = 'vote_proposal' AND entity_id = ?",
        proposal.id,
      ),
    ).toEqual(auditBefore);
    expect(await queryAll<{ count: number }>(env.DB, "SELECT COUNT(*) AS count FROM email_outbox")).toEqual(
      outboxBefore,
    );
  });

  it("rejects proposal withdrawal when voter eligibility is revoked before commit", async () => {
    await env.DB.prepare("UPDATE groups SET min_endorsers_for_ballot = 3 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    const proposer = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, proposer.userId, [proposer.memberId]);
    const token = await createMemberSession(env.DB, proposer.userId, `withdraw-proposal-race-${crypto.randomUUID()}`);
    const createResponse = await call(token, `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals`, {
      method: "POST",
      body: JSON.stringify({
        title: "Proposal withdrawal authorization race",
        description: "Eligibility must still hold when the withdrawal commits.",
        voteType: "motion",
      }),
    });
    const proposal = groupVoteProposalCreateResponseSchema.parse(await createResponse.json()).proposal;

    const auditBefore = await queryAll<{ count: number }>(
      env.DB,
      "SELECT COUNT(*) AS count FROM audit_log WHERE entity_type = 'vote_proposal' AND entity_id = ?",
      proposal.id,
    );
    const outboxBefore = await queryAll<{ count: number }>(env.DB, "SELECT COUNT(*) AS count FROM email_outbox");
    const path = `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals/${proposal.id}`;
    const gate = gateNextBatch(env.DB);
    const pending = callWithDb(gate.db, token, path, { method: "DELETE" });
    await gate.reached;
    await env.DB.prepare(
      "UPDATE group_memberships SET left_at = '2099-01-01T00:00:00.000Z' WHERE group_id = ? AND user_id = ?",
    )
      .bind(TEST_GROUPS.pqc, proposer.userId)
      .run();
    gate.release();

    const response = await pending;
    expect(response.status, await response.clone().text()).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "MEMBERSHIP_CHANGED" } });
    expect(await queryAll(env.DB, "SELECT status FROM vote_proposals WHERE id = ?", proposal.id)).toEqual([
      { status: "open_for_endorsement" },
    ]);
    expect(
      await queryAll<{ count: number }>(
        env.DB,
        "SELECT COUNT(*) AS count FROM audit_log WHERE entity_type = 'vote_proposal' AND entity_id = ?",
        proposal.id,
      ),
    ).toEqual(auditBefore);
    expect(await queryAll<{ count: number }>(env.DB, "SELECT COUNT(*) AS count FROM email_outbox")).toEqual(
      outboxBefore,
    );
  });

  it("retracts proposal discovery when the owning group becomes inactive", async () => {
    await env.DB.prepare("UPDATE groups SET min_endorsers_for_ballot = 2 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    const proposer = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, proposer.userId, [proposer.memberId]);
    const member = await resolveAuthMember(env.DB, proposer.userId);
    const proposal = await submitVoteProposal(env.DB, member, {
      title: "Inactive owner group",
      description: "Visibility follows the current state of the owning group.",
      voteType: "motion",
      ownerGroupId: TEST_GROUPS.pqc,
    });

    await env.DB.prepare("UPDATE groups SET active = 0 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    expect((await listVoteProposals(env.DB, proposer.userId, { limit: 20, offset: 0 })).proposals).toHaveLength(0);
    await expect(getVoteProposalDetailForMember(env.DB, proposal.id, proposer.userId)).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.status === 404,
    );
    await env.DB.prepare("UPDATE groups SET active = 1 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
  });

  it("keeps selected-group proposal decisions manager-only and context-bound", async () => {
    await env.DB.prepare("UPDATE groups SET min_endorsers_for_ballot = 2 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    const proposer = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, proposer.userId, [proposer.memberId]);
    const member = await resolveAuthMember(env.DB, proposer.userId);
    const memberToken = await createMemberSession(env.DB, proposer.userId, `decision-member-${crypto.randomUUID()}`);
    const proposal = await submitVoteProposal(env.DB, member, {
      title: "Approve through exact group",
      description: "A management decision must be bound to the proposal owner selected in the route.",
      voteType: "consultation",
      ownerGroupId: TEST_GROUPS.pqc,
    });

    expect(
      (
        await call(memberToken, `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals/${proposal.id}/approve`, {
          method: "POST",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(adminToken, `/api/v1/groups/${TEST_GROUPS.cm}/vote-proposals/${proposal.id}/approve`, {
          method: "POST",
        })
      ).status,
    ).toBe(404);
    const approveResponse = await call(
      adminToken,
      `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals/${proposal.id}/approve`,
      { method: "POST" },
    );
    expect(approveResponse.status, await approveResponse.clone().text()).toBe(200);
    expect(groupVoteProposalApproveResponseSchema.parse(await approveResponse.json())).toMatchObject({
      proposal: { id: proposal.id, status: "converted_to_vote", capabilities: ["view"] },
      convertedVote: { ownerGroupId: TEST_GROUPS.pqc },
    });

    const rejectedProposal = await submitVoteProposal(env.DB, member, {
      title: "Reject through exact group",
      description: "Managers can reject through the owning group without a duplicate admin policy implementation.",
      voteType: "motion",
      ownerGroupId: TEST_GROUPS.pqc,
    });
    const rejectResponse = await call(
      adminToken,
      `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals/${rejectedProposal.id}/reject`,
      { method: "POST", body: JSON.stringify({ reason: "Needs more discussion" }) },
    );
    expect(rejectResponse.status, await rejectResponse.clone().text()).toBe(200);
    expect(groupVoteProposalRejectResponseSchema.parse(await rejectResponse.json()).proposal).toMatchObject({
      status: "rejected",
      rejectionReason: "Needs more discussion",
      capabilities: ["view"],
    });
    const managerList = groupVoteProposalsListResponseSchema.parse(
      await (await call(adminToken, `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals?status=rejected&limit=1`)).json(),
    );
    expect(managerList).toMatchObject({ proposals: [{ id: rejectedProposal.id }], page: { total: 1 } });
    const memberList = groupVoteProposalsListResponseSchema.parse(
      await (
        await call(memberToken, `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals?status=rejected&limit=1`)
      ).json(),
    );
    expect(memberList).toMatchObject({ proposals: [], page: { total: 0 } });
  });

  it("rejects invalid selected-group proposal contracts before persistence", async () => {
    await env.DB.prepare("UPDATE groups SET min_endorsers_for_ballot = 2 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    const proposer = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, proposer.userId, [proposer.memberId]);
    const token = await createMemberSession(env.DB, proposer.userId, `invalid-proposal-${crypto.randomUUID()}`);
    const invalidElection = await call(token, `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals`, {
      method: "POST",
      body: JSON.stringify({
        title: "Unsupported election",
        description: "Candidates are not part of the proposal contract yet.",
        voteType: "election",
      }),
    });
    expect(invalidElection.status).toBe(400);
    const invalidWindow = await call(token, `/api/v1/groups/${TEST_GROUPS.pqc}/vote-proposals`, {
      method: "POST",
      body: JSON.stringify({
        title: "Invalid proposed window",
        description: "The shared schema rejects the same invariant as the service.",
        voteType: "motion",
        proposedOpensAt: new Date(Date.now() + 120_000).toISOString(),
        proposedClosesAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    });
    expect(invalidWindow.status).toBe(400);
    expect(
      await queryAll(env.DB, "SELECT id FROM vote_proposals WHERE title IN (?, ?)", [
        "Unsupported election",
        "Invalid proposed window",
      ]),
    ).toHaveLength(0);
  });

  it("atomically rechecks group permission for approval and rejection", async () => {
    await env.DB.prepare("UPDATE groups SET min_endorsers_for_ballot = 2 WHERE id = ?").bind(TEST_GROUPS.pqc).run();
    const proposer = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, proposer.userId, [proposer.memberId]);
    const proposal = await submitVoteProposal(env.DB, await resolveAuthMember(env.DB, proposer.userId), {
      title: "Authorization race proposal",
      description: "Must remain open when leadership is revoked.",
      voteType: "motion",
      ownerGroupId: TEST_GROUPS.pqc,
    });
    const leaderId = await insertUser(env.DB, "proposal-leader@example.test");
    const leadership = await assignGroupRole(leaderId, TEST_GROUPS.pqc);
    const leader = {
      identityType: "user" as const,
      id: leaderId,
      email: "proposal-leader@example.test",
      role: "user",
      memberId: leadership.memberId,
    };
    const gate = gateNextBatch(env.DB);
    const pending = approveVoteProposal(gate.db, leader, proposal.id);
    await gate.reached;
    await env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE id = ?")
      .bind(leadership.roleId)
      .run();
    gate.release();
    await expect(pending).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === "VOTE_MANAGEMENT_CHANGED",
    );
    expect(await queryAll(env.DB, "SELECT status, vote_id FROM vote_proposals WHERE id = ?", proposal.id)).toEqual([
      { status: "open_for_endorsement", vote_id: null },
    ]);

    const rejected = await rejectVoteProposal(env.DB, admin, proposal.id, "Not ready");
    expect(rejected.proposal).toMatchObject({ status: "rejected", rejectionReason: "Not ready" });
  });

  it("does not disclose private results through a view-only group grant", async () => {
    const viewer = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.cm, viewer.userId, [viewer.memberId]);
    const vote = await createCanonicalVote(env.DB, admin);
    const result = {
      thresholdType: "simple_majority" as const,
      counts: { in_favor: 1, opposed: 0, abstain: 0 },
      totalBallots: 1,
      quorum: null,
      castingVote: null,
      outcome: "passed" as const,
    };
    await env.DB.prepare(
      "UPDATE votes SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), result_json = ? WHERE id = ?",
    )
      .bind(JSON.stringify(result), vote.id)
      .run();
    await env.DB.prepare(
      "INSERT INTO vote_group_grants (vote_id, group_id, capability, created_at) VALUES (?, ?, 'view', datetime('now'))",
    )
      .bind(vote.id, TEST_GROUPS.cm)
      .run();
    const member = await resolveAuthMember(env.DB, viewer.userId);
    const listed = await listVisibleVotesForMember(env.DB, member, { limit: 20, offset: 0 });
    expect(listed.votes).toHaveLength(1);
    expect(listed.votes[0].result).toBeNull();
    await expect(getVoteResultsForMember(env.DB, member, vote.id)).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.status === 404,
    );

    await env.DB.prepare(
      "INSERT INTO vote_group_grants (vote_id, group_id, capability, created_at) VALUES (?, ?, 'view_results', datetime('now'))",
    )
      .bind(vote.id, TEST_GROUPS.cm)
      .run();
    expect(await getVoteResultsForMember(env.DB, member, vote.id)).toEqual(result);
  });

  it("applies public result redaction and backend pagination", async () => {
    const vote = await createCanonicalVote(env.DB, admin, { title: "Public result" });
    await env.DB.prepare(
      `UPDATE votes
       SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), visibility = 'public', public_detail_level = 'outcome_only',
           result_json = '{"thresholdType":"simple_majority","counts":{"in_favor":2,"opposed":0,"abstain":0},"totalBallots":2,"outcome":"passed"}'
       WHERE id = ?`,
    )
      .bind(vote.id)
      .run();
    const response = await callAnonymous("/api/v1/votes?limit=1&offset=0&status=closed");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { votes: Array<{ ownerGroupId: string; result: unknown }>; page: unknown };
    expect(body.votes).toEqual([
      expect.objectContaining({ ownerGroupId: TEST_GROUPS.pqc, result: { outcome: "passed" } }),
    ]);
    expect(body.page).toMatchObject({ limit: 1, offset: 0, total: 1, hasMore: false });
  });

  it("uses the ordinary All Members group for generic voting without a portal API", async () => {
    const capacity = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.allMembers, capacity.userId, [capacity.memberId]);
    const memberToken = await createMemberSession(env.DB, capacity.userId, `all-members-vote-${crypto.randomUUID()}`);

    const createResponse = await call(adminToken, `/api/v1/groups/${TEST_GROUPS.allMembers}/votes`, {
      method: "POST",
      body: JSON.stringify({
        title: "All Members policy motion",
        voteType: "motion",
        electorateMode: "per_member",
        thresholdType: "simple_majority",
        closesAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    });
    expect(createResponse.status, await createResponse.clone().text()).toBe(200);
    const vote = groupVoteMutationResponseSchema.parse(await createResponse.json()).vote;
    expect(vote.ownerGroupId).toBe(TEST_GROUPS.allMembers);

    const detailResponse = await call(memberToken, `/api/v1/groups/${TEST_GROUPS.allMembers}/votes/${vote.id}`);
    expect(detailResponse.status, await detailResponse.clone().text()).toBe(200);
    expect(groupVoteDetailResponseSchema.parse(await detailResponse.json()).vote).toMatchObject({
      id: vote.id,
      ownerGroupId: TEST_GROUPS.allMembers,
      canCastBallot: true,
      capabilities: expect.arrayContaining(["view", "participate"]),
    });
    expect(
      (
        await call(memberToken, `/api/v1/groups/${TEST_GROUPS.allMembers}/votes/${vote.id}/ballots`, {
          method: "POST",
          body: JSON.stringify({ memberId: capacity.memberId, choice: "in_favor" }),
        })
      ).status,
    ).toBe(200);

    expect((await call(memberToken, "/api/v1/portal/votes")).status).toBe(404);
    expect((await call(memberToken, "/api/v1/me/votes")).status).toBe(404);
    expect(
      (
        await call(memberToken, "/api/v1/portal/vote-proposals", {
          method: "POST",
          body: JSON.stringify({ title: "Legacy", description: "Legacy adapter", voteType: "motion" }),
        })
      ).status,
    ).toBe(404);
  });

  it("keeps the top-level vote collection a public projection", async () => {
    const privateVote = await createCanonicalVote(env.DB, admin, { title: "Private selected-group vote" });

    const response = await callAnonymous("/api/v1/votes?sort=title");
    expect(response.status, await response.clone().text()).toBe(200);
    const body = publicVotesListResponseSchema.parse(await response.json());
    expect(body.votes.map((vote) => vote.id)).not.toContain(privateVote.id);
    expect(body.votes.every((vote) => !("canCastBallot" in vote) && !("memberBallots" in vote))).toBe(true);
  });

  it("lists one selected group's votes for participants and staff-only managers", async () => {
    const vote = await createCanonicalVote(env.DB, admin, { title: "Selected group vote" });
    const capacity = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    const memberToken = await createMemberSession(env.DB, capacity.userId, `group-votes-${crypto.randomUUID()}`);

    const participantResponse = await call(
      memberToken,
      `/api/v1/groups/${TEST_GROUPS.pqc}/votes?q=Selected&sort=title&limit=1`,
    );
    expect(participantResponse.status, await participantResponse.clone().text()).toBe(200);
    const participant = groupVotesListResponseSchema.parse(await participantResponse.json());
    expect(participant).toMatchObject({
      votes: [{ id: vote.id, capabilities: expect.arrayContaining(["view", "participate"]) }],
      page: { total: 1, hasMore: false },
    });
    expect(participant.votes[0].capabilities).not.toContain("view_results");

    const managerResponse = await call(adminToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes?limit=1`);
    expect(managerResponse.status, await managerResponse.clone().text()).toBe(200);
    const manager = groupVotesListResponseSchema.parse(await managerResponse.json());
    expect(manager.votes[0]).toMatchObject({ id: vote.id, capabilities: expect.arrayContaining(["view", "manage"]) });
    expect(manager.votes[0].capabilities).not.toContain("participate");
  });

  it("applies the shared owner, type, status, date, and search filters in D1", async () => {
    const capacity = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    const memberToken = await createMemberSession(env.DB, capacity.userId, `group-filter-${crypto.randomUUID()}`);
    const selected = await createCanonicalVote(env.DB, admin, {
      title: "Filtered current vote",
      closesAt: fixtureDate("2027-01-15T12:00:00.000Z"),
    });
    await createCanonicalVote(env.DB, admin, {
      title: "Filtered future vote",
      closesAt: "2100-01-15T12:00:00.000Z",
    });
    const shared = await createCanonicalVote(env.DB, admin, {
      title: "Filtered shared vote",
      ownerGroupId: TEST_GROUPS.cm,
      closesAt: fixtureDate("2027-01-15T12:00:00.000Z"),
    });
    await env.DB.prepare(
      "INSERT INTO vote_group_grants (vote_id, group_id, capability, created_at) VALUES (?, ?, 'view', datetime('now'))",
    )
      .bind(shared.id, TEST_GROUPS.pqc)
      .run();

    const params = new URLSearchParams({
      ownerGroupId: TEST_GROUPS.pqc,
      type: "motion",
      status: "open",
      from: "2026-01-01",
      to: fixtureDate("2028-01-01"),
      q: "Filtered",
      sort: "title",
    });
    const response = await call(memberToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes?${params}`);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(groupVotesListResponseSchema.parse(await response.json())).toMatchObject({
      votes: [{ id: selected.id }],
      page: { total: 1, hasMore: false },
    });
  });

  it("opens and cancels a vote through an exact group while retracting stale actions", async () => {
    const capacity = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    const memberToken = await createMemberSession(env.DB, capacity.userId, `lifecycle-member-${crypto.randomUUID()}`);
    const vote = await createCanonicalVote(env.DB, admin, {
      title: "Managed lifecycle vote",
      opensAt: new Date(Date.now() + 60_000).toISOString(),
      closesAt: new Date(Date.now() + 120_000).toISOString(),
    });

    const scheduledManagerDetail = groupVoteDetailResponseSchema.parse(
      await (await call(adminToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}`)).json(),
    ).vote;
    expect(scheduledManagerDetail).toMatchObject({
      status: "scheduled",
      availableTransitions: ["open", "cancel"],
    });
    const scheduledMemberDetail = groupVoteDetailResponseSchema.parse(
      await (await call(memberToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}`)).json(),
    ).vote;
    expect(scheduledMemberDetail.capabilities).not.toContain("participate");
    expect(scheduledMemberDetail.availableTransitions).toEqual([]);

    expect(
      (
        await call(memberToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}/transitions`, {
          method: "POST",
          body: JSON.stringify({ transition: "open" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(adminToken, `/api/v1/groups/${TEST_GROUPS.cm}/votes/${vote.id}/transitions`, {
          method: "POST",
          body: JSON.stringify({ transition: "open" }),
        })
      ).status,
    ).toBe(403);

    const openResponse = await call(adminToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}/transitions`, {
      method: "POST",
      body: JSON.stringify({ transition: "open" }),
    });
    expect(openResponse.status, await openResponse.clone().text()).toBe(200);
    expect(groupVoteLifecycleTransitionResponseSchema.parse(await openResponse.json())).toMatchObject({
      outcome: "opened",
      vote: { id: vote.id, status: "open" },
    });
    const openMemberDetail = groupVoteDetailResponseSchema.parse(
      await (await call(memberToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}`)).json(),
    ).vote;
    expect(openMemberDetail.capabilities).toContain("participate");
    expect(openMemberDetail.capabilities).not.toContain("view_results");

    const cancelResponse = await call(adminToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}/transitions`, {
      method: "POST",
      body: JSON.stringify({ transition: "cancel", reason: "The question was withdrawn" }),
    });
    expect(cancelResponse.status, await cancelResponse.clone().text()).toBe(200);
    expect(groupVoteLifecycleTransitionResponseSchema.parse(await cancelResponse.json())).toMatchObject({
      outcome: "cancelled",
      vote: { id: vote.id, status: "cancelled", cancellationReason: "The question was withdrawn" },
    });
    const cancelledMemberDetail = groupVoteDetailResponseSchema.parse(
      await (await call(memberToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}`)).json(),
    ).vote;
    expect(cancelledMemberDetail.capabilities).toEqual(["view"]);
    expect(cancelledMemberDetail.availableTransitions).toEqual([]);
    expect(
      await queryAll(env.DB, "SELECT vote_id FROM vote_representative_notification_intents WHERE vote_id = ?", vote.id),
    ).toHaveLength(0);
  });

  it("closes and tallies an open vote through the selected group", async () => {
    const capacity = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    const memberToken = await createMemberSession(env.DB, capacity.userId, `manual-close-${crypto.randomUUID()}`);
    const vote = await createCanonicalVote(env.DB, admin, { title: "Manual close vote" });
    await submitBallot(
      env.DB,
      await resolveAuthMember(env.DB, capacity.userId),
      vote.id,
      capacity.memberId,
      "in_favor",
      null,
      TEST_GROUPS.pqc,
    );

    const closeResponse = await call(adminToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}/transitions`, {
      method: "POST",
      body: JSON.stringify({ transition: "close" }),
    });
    expect(closeResponse.status, await closeResponse.clone().text()).toBe(200);
    expect(groupVoteLifecycleTransitionResponseSchema.parse(await closeResponse.json())).toMatchObject({
      outcome: "closed",
      vote: { id: vote.id, status: "closed" },
    });
    const detail = groupVoteDetailResponseSchema.parse(
      await (await call(memberToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}`)).json(),
    ).vote;
    expect(detail.capabilities).toContain("view_results");
    expect(detail.capabilities).not.toContain("participate");
    expect(detail.result).toMatchObject({ outcome: "passed", totalBallots: 1 });
    expect(
      await queryAll<{ action: string }>(
        env.DB,
        "SELECT action FROM audit_log WHERE entity_id = ? AND action LIKE 'vote_%' ORDER BY created_at, id",
        vote.id,
      ),
    ).toEqual(expect.arrayContaining([{ action: "vote_close_requested" }, { action: "vote_closed_manually" }]));
  });

  it("releases a manual close claim when finalization fails", async () => {
    const vote = await createCanonicalVote(env.DB, admin, { title: "Recoverable manual close" });
    await env.DB.prepare(
      `CREATE TRIGGER test_reject_manual_vote_close_audit
       BEFORE INSERT ON audit_log
       WHEN NEW.action = 'vote_closed_manually'
       BEGIN SELECT RAISE(ABORT, 'manual close audit rejected by test'); END`,
    ).run();

    await expect(
      transitionManagedVote(env.DB, admin, vote.id, { transition: "close" }, TEST_GROUPS.pqc),
    ).rejects.toThrow("manual close audit rejected by test");
    expect(
      await queryAll(env.DB, "SELECT closed_at, transition_processing_token FROM votes WHERE id = ?", vote.id),
    ).toEqual([{ closed_at: null, transition_processing_token: null }]);
    await env.DB.prepare("DROP TRIGGER test_reject_manual_vote_close_audit").run();
  });

  it("atomically rejects a managed lifecycle transition after leadership revocation", async () => {
    const vote = await createCanonicalVote(env.DB, admin, {
      opensAt: new Date(Date.now() + 60_000).toISOString(),
      closesAt: new Date(Date.now() + 120_000).toISOString(),
    });
    const leaderId = await insertUser(env.DB, "transition-leader@example.test");
    const leadership = await assignGroupRole(leaderId, TEST_GROUPS.pqc);
    const leader = {
      identityType: "user" as const,
      id: leaderId,
      email: "transition-leader@example.test",
      role: "user",
      memberId: leadership.memberId,
    };
    const gate = gateNextBatch(env.DB);
    const pending = transitionManagedVote(gate.db, leader, vote.id, { transition: "open" }, TEST_GROUPS.pqc);
    await gate.reached;
    await env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE id = ?")
      .bind(leadership.roleId)
      .run();
    gate.release();
    await expect(pending).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === "VOTE_MANAGEMENT_CHANGED",
    );
    expect(await queryAll(env.DB, "SELECT opened_at FROM votes WHERE id = ?", vote.id)).toEqual([{ opened_at: null }]);
  });

  it("binds vote detail, ballots, and results to the selected group", async () => {
    const vote = await createCanonicalVote(env.DB, admin, { title: "Context-bound vote" });
    const capacity = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    await joinVotingGroup(env.DB, TEST_GROUPS.cm, capacity.userId, [capacity.memberId]);
    await env.DB.prepare(
      "INSERT INTO vote_group_grants (vote_id, group_id, capability, created_at) VALUES (?, ?, 'view', datetime('now'))",
    )
      .bind(vote.id, TEST_GROUPS.cm)
      .run();
    const token = await createMemberSession(env.DB, capacity.userId, `group-vote-detail-${crypto.randomUUID()}`);

    const detailResponse = await call(token, `/api/v1/groups/${TEST_GROUPS.cm}/votes/${vote.id}`);
    expect(detailResponse.status, await detailResponse.clone().text()).toBe(200);
    expect(groupVoteDetailResponseSchema.parse(await detailResponse.json()).vote).toMatchObject({
      id: vote.id,
      capabilities: ["view"],
      canCastBallot: false,
    });
    expect(
      (
        await call(token, `/api/v1/groups/${TEST_GROUPS.cm}/votes/${vote.id}/ballots`, {
          method: "POST",
          body: JSON.stringify({ memberId: capacity.memberId, choice: "in_favor" }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await call(token, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}/ballots`, {
          method: "POST",
          body: JSON.stringify({ memberId: capacity.memberId, choice: "in_favor" }),
        })
      ).status,
    ).toBe(200);
    expect(await queryAll(env.DB, "SELECT choice FROM vote_ballots WHERE vote_id = ?", vote.id)).toEqual([
      { choice: "in_favor" },
    ]);

    const result = {
      thresholdType: "simple_majority",
      counts: { in_favor: 1, opposed: 0, abstain: 0 },
      totalBallots: 1,
      quorum: null,
      castingVote: null,
      outcome: "passed",
    };
    await env.DB.prepare(
      "UPDATE votes SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), result_json = ? WHERE id = ?",
    )
      .bind(JSON.stringify(result), vote.id)
      .run();
    expect((await call(token, `/api/v1/groups/${TEST_GROUPS.cm}/votes/${vote.id}/results`)).status).toBe(404);
    await env.DB.prepare(
      "INSERT INTO vote_group_grants (vote_id, group_id, capability, created_at) VALUES (?, ?, 'view_results', datetime('now'))",
    )
      .bind(vote.id, TEST_GROUPS.cm)
      .run();
    const resultsResponse = await call(token, `/api/v1/groups/${TEST_GROUPS.cm}/votes/${vote.id}/results`);
    expect(resultsResponse.status, await resultsResponse.clone().text()).toBe(200);
    expect(groupVoteResultsResponseSchema.parse(await resultsResponse.json()).result).toEqual(result);
  });

  it("does not turn a leadership-only manage grant into member vote access", async () => {
    const vote = await createCanonicalVote(env.DB, admin, { title: "Managed without participation" });
    const result = {
      thresholdType: "simple_majority",
      counts: { in_favor: 0, opposed: 0, abstain: 0 },
      totalBallots: 0,
      quorum: null,
      castingVote: null,
      outcome: "failed",
    };
    await env.DB.prepare(
      "UPDATE votes SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), result_json = ? WHERE id = ?",
    )
      .bind(JSON.stringify(result), vote.id)
      .run();
    await env.DB.prepare(
      "INSERT INTO vote_group_grants (vote_id, group_id, capability, created_at) VALUES (?, ?, 'manage', datetime('now'))",
    )
      .bind(vote.id, TEST_GROUPS.cm)
      .run();
    const capacity = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.cm, capacity.userId, [capacity.memberId]);
    const member = await resolveAuthMember(env.DB, capacity.userId);
    const memberToken = await createMemberSession(env.DB, capacity.userId, `manage-only-member-${crypto.randomUUID()}`);
    expect((await listVisibleVotesForMember(env.DB, member, { limit: 20, offset: 0 })).votes).toHaveLength(0);
    expect((await call(memberToken, `/api/v1/groups/${TEST_GROUPS.cm}/votes/${vote.id}`)).status).toBe(404);
    await expect(getVoteResultsForMember(env.DB, member, vote.id)).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.status === 404,
    );

    const leaderId = await insertUser(env.DB, "shared-vote-manager@example.test");
    const leadership = await assignGroupRole(leaderId, TEST_GROUPS.cm);
    const leaderToken = await createAdminSession(
      env.DB,
      leaderId,
      `shared-vote-manager-${crypto.randomUUID()}`,
      undefined,
      leadership.memberId,
    );
    const detailResponse = await call(leaderToken, `/api/v1/groups/${TEST_GROUPS.cm}/votes/${vote.id}`);
    expect(detailResponse.status, await detailResponse.clone().text()).toBe(200);
    const managedVote = groupVoteDetailResponseSchema.parse(await detailResponse.json()).vote;
    expect(managedVote.capabilities).toEqual(expect.arrayContaining(["view", "view_results", "manage"]));
    expect(managedVote.capabilities).not.toContain("participate");
    expect(managedVote.canCastBallot).toBe(false);
    const resultsResponse = await call(leaderToken, `/api/v1/groups/${TEST_GROUPS.cm}/votes/${vote.id}/results`);
    expect(groupVoteResultsResponseSchema.parse(await resultsResponse.json()).result).toEqual(result);
  });

  it("records per-Member ballots and closes a motion from SQL aggregates", async () => {
    const capacity = await createOrganizationCapacity(env.DB);
    await joinVotingGroup(env.DB, TEST_GROUPS.pqc, capacity.userId, [capacity.memberId]);
    const vote = await createCanonicalVote(env.DB, admin, {
      closesAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const member = await resolveAuthMember(env.DB, capacity.userId);
    const memberToken = await createMemberSession(env.DB, capacity.userId, `ballot-detail-${crypto.randomUUID()}`);
    await submitBallot(env.DB, member, vote.id, capacity.memberId, "in_favor", null);
    const detail = await call(memberToken, `/api/v1/groups/${TEST_GROUPS.pqc}/votes/${vote.id}`);
    expect(groupVoteDetailResponseSchema.parse(await detail.json()).vote).toMatchObject({
      id: vote.id,
      hasCastBallot: true,
      memberBallots: [{ memberId: capacity.memberId, hasCastBallot: true }],
    });
    await env.DB.prepare("UPDATE votes SET closes_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 100).toISOString(), vote.id)
      .run();
    expect((await closeDueVotes(env.DB, 10)).closed).toContain(vote.id);
    const [closed] = await queryAll<{ closed_at: string | null; result_json: string }>(
      env.DB,
      "SELECT closed_at, result_json FROM votes WHERE id = ?",
      vote.id,
    );
    // The close side effects ran, which is the fact worth asserting; whether
    // the vote reads as closed follows from the schedule either way.
    expect(closed.closed_at).not.toBeNull();
    expect(JSON.parse(closed.result_json)).toMatchObject({ outcome: "passed", totalBallots: 1 });
  });

  it("retains threshold and election tally semantics independently of persistence", () => {
    expect(
      computeMotionResult("supermajority", [{ choice: "in_favor" }, { choice: "in_favor" }, { choice: "opposed" }]),
    ).toMatchObject({ outcome: "passed", totalBallots: 3 });
    expect(
      tallyElectionRound(1, ["a", "b", "c"], [{ choice: "a" }, { choice: "a" }, { choice: "b" }, { choice: "c" }]),
    ).toEqual({
      round: 1,
      counts: { a: 2, b: 1, c: 1 },
      eliminatedCandidateIds: ["b", "c"],
      winnerCandidateId: null,
    });
  });

  it("uses indexed plans for group-scoped discovery and Member ballot replacement", async () => {
    const groupVotes = buildOffsetPageSql(
      buildGroupVotesPageQuery(
        TEST_GROUPS.pqc,
        {
          memberEvidence: activeGroupMembershipAuthorizationEvidence(admin.id, TEST_GROUPS.pqc),
          managerEvidence: { sql: "SELECT 1 WHERE 0", bindings: [] },
        },
        { limit: 20, offset: 0 },
      ),
    );
    const groupVotesPlan = await queryAll<{ detail: string }>(env.DB, `EXPLAIN QUERY PLAN ${groupVotes.pageSql}`, [
      ...groupVotes.bindings,
      20,
      0,
    ]);
    expect(groupVotesPlan.map((row) => row.detail).join("\n")).toMatch(/idx_votes_group_schedule/);
    expect(groupVotesPlan.map((row) => row.detail).join("\n")).toMatch(/idx_vote_group_grants_group/);
    // The group's votes open newest first.
    expect(groupVotes.pageSql).toContain("ORDER BY vote.created_at DESC, vote.id ASC");
    const groupProposals = buildOffsetPageSql(
      buildGroupVoteProposalsPageQuery({ userId: admin.id, admin }, TEST_GROUPS.pqc, {
        limit: 20,
        offset: 0,
        status: "open_for_endorsement",
      }),
    );
    const groupProposalsPlan = await queryAll<{ detail: string }>(
      env.DB,
      `EXPLAIN QUERY PLAN ${groupProposals.pageSql}`,
      [...groupProposals.bindings, 20, 0],
    );
    expect(groupProposalsPlan.map((row) => row.detail).join("\n")).toMatch(
      /idx_vote_proposals_(?:group_status|status_scope_created_at)/,
    );
    expect(groupProposalsPlan.map((row) => row.detail).join("\n")).toMatch(/idx_vote_proposal_endorsements_proposal/);
    const visibilityPlan = await queryAll<{ detail: string }>(
      env.DB,
      `EXPLAIN QUERY PLAN
       SELECT votes.id FROM votes
       WHERE EXISTS (
         SELECT 1 FROM group_memberships membership
         WHERE membership.user_id = ? AND membership.left_at IS NULL
           AND membership.group_id = votes.owner_group_id
       )`,
      admin.id,
    );
    expect(visibilityPlan.map((row) => row.detail).join("\n")).toMatch(/idx_group_memberships_user_active/);
    const ballotPlan = await queryAll<{ detail: string }>(
      env.DB,
      "EXPLAIN QUERY PLAN SELECT id FROM vote_ballots WHERE vote_id = ? AND member_id = ? AND round = ?",
      crypto.randomUUID(),
      crypto.randomUUID(),
      1,
    );
    expect(ballotPlan.map((row) => row.detail).join("\n")).toMatch(/idx_vote_ballots_member_round/);

    const votingCapacity = await createOrganizationCapacity(env.DB, {
      category: "A",
      email: "voting-policy-plan@example.test",
    });
    const votingMember = await resolveAuthMember(env.DB, votingCapacity.userId, crypto.randomUUID());
    const votingPolicyPlan = await queryAll<{ detail: string }>(
      env.DB,
      `EXPLAIN QUERY PLAN SELECT 1 WHERE ${ACTIVE_VOTER_MEMBERSHIP_SQL}`,
      activeVoterMembershipBindings(votingMember),
    );
    const votingPolicyDetails = votingPolicyPlan.map((row) => row.detail).join("\n");
    expect(votingPolicyDetails).toMatch(/SEARCH active_member USING INDEX sqlite_autoindex_members_1/);
    expect(votingPolicyDetails).toMatch(/SEARCH active_user USING INDEX sqlite_autoindex_users_1/);
    expect(votingPolicyDetails).toMatch(/SEARCH active_category USING (?:COVERING )?INDEX/);
    expect(votingPolicyDetails).toMatch(
      /SEARCH voting_membership_category (?:EXISTS )?USING INDEX sqlite_autoindex_membership_categories_1/,
    );
    expect(votingPolicyDetails).toMatch(/SEARCH active_identity USING INDEX sqlite_autoindex_identities_1/);
    expect(votingPolicyDetails).toMatch(/SEARCH identity USING INDEX sqlite_autoindex_identities_1/);
    expect(votingPolicyDetails).not.toMatch(
      /SCAN (?:members|users|member_category_assignments|membership_categories|identities)\b/,
    );
    expect(votingPolicyDetails).not.toMatch(/USE TEMP B-TREE/);
  });

  it("rechecks vote-management authorization for visibility updates", async () => {
    const vote = await createCanonicalVote(env.DB, admin);
    const managerId = await insertUser(env.DB, "visibility-manager@example.test");
    const leadership = await assignGroupRole(managerId, TEST_GROUPS.pqc);
    const manager = {
      identityType: "user" as const,
      id: managerId,
      email: "visibility-manager@example.test",
      role: "user",
      memberId: leadership.memberId,
    };
    const gate = gateNextBatch(env.DB);
    const pending = updateVoteVisibility(gate.db, manager, vote.id, { visibility: "public" });
    await gate.reached;
    await env.DB.prepare("UPDATE user_roles SET revoked_at = datetime('now') WHERE id = ?")
      .bind(leadership.roleId)
      .run();
    gate.release();
    await expect(pending).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === "VOTE_MANAGEMENT_CHANGED",
    );
    expect(await queryAll(env.DB, "SELECT visibility FROM votes WHERE id = ?", vote.id)).toEqual([
      { visibility: "private" },
    ]);
  });
});
