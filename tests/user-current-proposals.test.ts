import { grantAdministrator } from "./helpers/administrator";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { currentUserProposalsListResponseSchema } from "../assets/shared/schemas/current-user-proposals";
import {
  buildCurrentUserProposalsPageQuery,
  listCurrentUserProposals,
} from "../functions/_lib/services/proposal-current-user-read-model";
import { buildOffsetPageSql } from "../functions/_lib/db/pagination";
import {
  eventSessionTypeRequiresPresentation,
  proposalRequiresPresentationSql,
} from "../functions/_lib/services/event-presentation";
import { fetchEventParticipation } from "../functions/_lib/services/events/participation";
import { callApi } from "./helpers/app";
import { createMemberSession } from "./helpers/auth";
import { insertIndividualMember, insertUser } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";

async function insertEvent(slug?: string): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO events (id, slug, name, timezone, registration_mode, invite_limit_attendee, settings_json, created_at, updated_at)
     VALUES (?, ?, 'A conference', 'UTC', 'invite_or_open', 5, '{}', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
  )
    .bind(id, slug ?? `current-proposals-${crypto.randomUUID()}`)
    .run();
  return id;
}

async function insertProposal(
  eventId: string,
  proposerUserId: string,
  overrides: { title?: string; status?: string; updatedAt?: string } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO session_proposals
       (id, event_id, proposer_user_id, status, proposal_type, title, abstract, manage_link_secret, submitted_at, updated_at)
     VALUES (?, ?, ?, ?, 'talk', ?, 'An abstract', ?, ?, ?)`,
  )
    .bind(
      id,
      eventId,
      proposerUserId,
      overrides.status ?? "submitted",
      overrides.title ?? "A great talk",
      crypto.randomUUID(),
      overrides.updatedAt ?? "2027-01-01T00:00:00.000Z",
      overrides.updatedAt ?? "2027-01-01T00:00:00.000Z",
    )
    .run();
  await addProposalSpeaker(id, proposerUserId, "proposer");
  return id;
}

async function addProposalSpeaker(proposalId: string, userId: string, role: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO proposal_speakers (id, proposal_id, user_id, role, status, created_at)
     VALUES (?, ?, ?, ?, 'confirmed', strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
  )
    .bind(crypto.randomUUID(), proposalId, userId, role)
    .run();
}

function getAs(token: string, path: string): Promise<Response> {
  return callApi(env, path, { headers: { authorization: `Bearer ${token}` } });
}

beforeEach(resetDb);

describe("GET /api/v1/users/current/proposals", () => {
  it("keeps legacy timestamps from breaking the participation list", async () => {
    const email = "legacy-participation@example.test";
    const { userId } = await insertIndividualMember(env.DB, "H6", email);
    const token = await createMemberSession(env.DB, userId, "legacy-participation-token");
    const eventId = await insertEvent();
    const id = await insertProposal(eventId, userId, { updatedAt: "2026-09-01 12:34:56" });
    const earlier = await insertProposal(eventId, userId, { updatedAt: "2026-09-01T10:00:00.000Z" });
    const response = await getAs(token, "/api/v1/users/current/proposals");
    expect(response.status, await response.clone().text()).toBe(200);
    const body = currentUserProposalsListResponseSchema.parse(await response.json());
    expect(body.proposals.map((proposal) => proposal.id)).toEqual([id, earlier]);
    expect(body.proposals[0]).toMatchObject({ id, updatedAt: "2026-09-01T12:34:56.000Z" });
  });

  it("searches and sorts the owned proposals before pagination", async () => {
    const { userId } = await insertIndividualMember(env.DB, "H6", "proposal-search@example.test");
    const other = await insertUser(env.DB, "proposal-search-other@example.test");
    const eventId = await insertEvent();
    await insertProposal(eventId, userId, { title: "Zeta cryptography" });
    const alpha = await insertProposal(eventId, userId, { title: "Alpha cryptography" });
    await insertProposal(eventId, userId, { title: "Unrelated talk" });
    await insertProposal(eventId, other, { title: "Hidden cryptography" });
    const token = await createMemberSession(env.DB, userId, "proposal-search-token");
    const response = await getAs(token, "/api/v1/users/current/proposals?q=cryptography&sort=title&limit=1");
    expect(response.status).toBe(200);
    const data = currentUserProposalsListResponseSchema.parse(await response.json());
    expect(data.proposals.map((row) => row.id)).toEqual([alpha]);
    expect(data.page).toMatchObject({ total: 2, hasMore: true });
  });

  it("rejects an unauthenticated caller", async () => {
    expect((await callApi(env, "/api/v1/users/current/proposals")).status).toBe(401);
  });

  it("allows a staff-only identity with no member capacity to read its own proposals", async () => {
    const staffOnlyUserId = await insertUser(env.DB, `current-proposals-staff-${crypto.randomUUID()}@example.test`);
    await grantAdministrator(env.DB, staffOnlyUserId);
    const eventId = await insertEvent();
    const proposalId = await insertProposal(eventId, staffOnlyUserId);
    const token = await createMemberSession(env.DB, staffOnlyUserId, `current-proposals-staff-${crypto.randomUUID()}`);

    const response = await getAs(token, "/api/v1/users/current/proposals");
    expect(response.status, await response.clone().text()).toBe(200);
    const page = currentUserProposalsListResponseSchema.parse(await response.json());
    expect(page.proposals.map((p) => p.id)).toEqual([proposalId]);
    expect(page.proposals[0]!.role).toBe("submitter");
  });

  it("returns proposals by submitter role and by listed-speaker role, excludes unrelated proposals, and orders newest-updated first", async () => {
    const { userId: submitterId } = await insertIndividualMember(
      env.DB,
      "H6",
      `current-proposals-submitter-${crypto.randomUUID()}@example.test`,
    );
    const { userId: speakerId } = await insertIndividualMember(
      env.DB,
      "H6",
      `current-proposals-speaker-${crypto.randomUUID()}@example.test`,
    );
    const outsiderId = await insertUser(env.DB, `current-proposals-outsider-${crypto.randomUUID()}@example.test`);
    const eventId = await insertEvent();

    const submittedProposal = await insertProposal(eventId, submitterId, {
      title: "Submitted by me",
      updatedAt: "2027-01-01T00:00:00.000Z",
    });
    const speakingProposal = await insertProposal(eventId, outsiderId, {
      title: "I am a listed speaker",
      updatedAt: "2027-06-01T00:00:00.000Z",
    });
    await addProposalSpeaker(speakingProposal, speakerId, "co_speaker");
    // Unrelated to either caller — must never appear for them.
    await insertProposal(eventId, outsiderId, { title: "Not mine" });

    const submitterToken = await createMemberSession(
      env.DB,
      submitterId,
      `current-proposals-submitter-${crypto.randomUUID()}`,
    );
    const submitterResponse = await getAs(submitterToken, "/api/v1/users/current/proposals");
    const submitterPage = currentUserProposalsListResponseSchema.parse(await submitterResponse.json());
    expect(submitterPage.proposals.map((p) => p.id)).toEqual([submittedProposal]);
    expect(submitterPage.proposals[0]!.role).toBe("submitter");

    const speakerToken = await createMemberSession(
      env.DB,
      speakerId,
      `current-proposals-speaker-${crypto.randomUUID()}`,
    );
    const speakerResponse = await getAs(speakerToken, "/api/v1/users/current/proposals");
    const speakerPage = currentUserProposalsListResponseSchema.parse(await speakerResponse.json());
    expect(speakerPage.proposals.map((p) => p.id)).toEqual([speakingProposal]);
    expect(speakerPage.proposals[0]!.role).toBe("speaker");
    expect(speakerPage.proposals[0]!.speakerStatus).toBe("confirmed");

    // Newest-updated first, across both roles for a caller with both.
    await addProposalSpeaker(speakingProposal, submitterId, "moderator");
    const combinedResponse = await getAs(submitterToken, "/api/v1/users/current/proposals");
    const combinedPage = currentUserProposalsListResponseSchema.parse(await combinedResponse.json());
    expect(combinedPage.proposals.map((p) => p.id)).toEqual([speakingProposal, submittedProposal]);
    expect(combinedPage.page.total).toBe(2);

    // Parity: the route is a thin wrapper over the service, not a second policy.
    const direct = await listCurrentUserProposals(env.DB, submitterId, { limit: 20, offset: 0 });
    expect(direct.proposals.map((p) => p.id)).toEqual([speakingProposal, submittedProposal]);
  });

  it("never serializes a token, manage link, or capability field", async () => {
    const { userId: submitterId } = await insertIndividualMember(
      env.DB,
      "H6",
      `current-proposals-safe-${crypto.randomUUID()}@example.test`,
    );
    const eventId = await insertEvent();
    await insertProposal(eventId, submitterId);
    const token = await createMemberSession(env.DB, submitterId, `current-proposals-safe-${crypto.randomUUID()}`);

    const response = await getAs(token, "/api/v1/users/current/proposals");
    const rawText = await response.text();
    const parsed = currentUserProposalsListResponseSchema.parse(JSON.parse(rawText));
    expect(parsed.proposals.length).toBeGreaterThan(0);

    const serializedKeys = rawText.toLowerCase();
    expect(serializedKeys).not.toMatch(/token/);
    expect(serializedKeys).not.toMatch(/manage[_-]?(link|url)/);
    expect(serializedKeys).not.toMatch(/capability/);
  });

  it("rejects pagination correctly", async () => {
    const { userId: submitterId } = await insertIndividualMember(
      env.DB,
      "H6",
      `current-proposals-page-${crypto.randomUUID()}@example.test`,
    );
    const eventId = await insertEvent();
    const first = await insertProposal(eventId, submitterId, { title: "First", updatedAt: "2027-01-01T00:00:00.000Z" });
    const second = await insertProposal(eventId, submitterId, {
      title: "Second",
      updatedAt: "2027-02-01T00:00:00.000Z",
    });
    const token = await createMemberSession(env.DB, submitterId, `current-proposals-page-${crypto.randomUUID()}`);

    const firstPage = currentUserProposalsListResponseSchema.parse(
      await (await getAs(token, "/api/v1/users/current/proposals?limit=1&offset=0")).json(),
    );
    expect(firstPage.proposals[0]!.id).toBe(second);
    expect(firstPage.page).toMatchObject({ limit: 1, offset: 0, total: 2, hasMore: true });
    const secondPage = currentUserProposalsListResponseSchema.parse(
      await (await getAs(token, "/api/v1/users/current/proposals?limit=1&offset=1")).json(),
    );
    expect(secondPage.proposals[0]!.id).toBe(first);
    expect(secondPage.page).toMatchObject({ limit: 1, offset: 1, total: 2, hasMore: false });
  });
});

describe("GET /api/v1/users/current/proposals presentation duty", () => {
  async function setSpeakerStatus(proposalId: string, userId: string, status: string): Promise<void> {
    await env.DB.prepare("UPDATE proposal_speakers SET status = ? WHERE proposal_id = ? AND user_id = ?")
      .bind(status, proposalId, userId)
      .run();
  }

  it("describes the presentation only on accepted proposals the caller still speaks on", async () => {
    const { userId: speakerId } = await insertIndividualMember(env.DB, "H6", "duty-speaker@example.test");
    const tomas = await insertUser(env.DB, "duty-submitter@example.test");
    const eventId = await insertEvent();
    await env.DB.prepare(
      `UPDATE events SET starts_at = '2099-06-01T08:00:00.000Z', ends_at = '2099-06-02T17:00:00.000Z',
         settings_json = '{"proposal":{"sessionTypes":[{"label":"talk","requiresPresentation":true},{"label":"workshop","requiresPresentation":false}]}}'
       WHERE id = ?`,
    )
      .bind(eventId)
      .run();
    const due = await insertProposal(eventId, speakerId, { title: "Due", status: "accepted" });
    await env.DB.prepare("UPDATE session_proposals SET presentation_deadline = '2099-05-20T15:00:00.000Z' WHERE id = ?")
      .bind(due)
      .run();
    const uploaded = await insertProposal(eventId, speakerId, { title: "Uploaded", status: "accepted" });
    await env.DB.prepare(
      `INSERT INTO presentation_versions (id, proposal_id, version_number, r2_key, file_name, uploaded_by_user_id, uploaded_at)
       VALUES (?, ?, 1, 'presentations/uploaded.pdf', 'uploaded.pdf', ?, '2027-05-01T09:30:00.000Z')`,
    )
      .bind(crypto.randomUUID(), uploaded, speakerId)
      .run();
    const coSpeaking = await insertProposal(eventId, tomas, { title: "Co-speaking", status: "accepted" });
    await addProposalSpeaker(coSpeaking, speakerId, "co_speaker");
    await setSpeakerStatus(coSpeaking, speakerId, "invited");
    const exempt = await insertProposal(eventId, speakerId, { title: "Exempt", status: "accepted" });
    await env.DB.prepare("UPDATE session_proposals SET proposal_type = 'workshop' WHERE id = ?").bind(exempt).run();
    const declined = await insertProposal(eventId, tomas, { title: "Declined", status: "accepted" });
    await addProposalSpeaker(declined, speakerId, "co_speaker");
    await setSpeakerStatus(declined, speakerId, "declined");
    const underReview = await insertProposal(eventId, speakerId, { title: "Under review", status: "submitted" });
    const closed = await insertProposal(eventId, speakerId, { title: "Closed", status: "accepted" });
    await env.DB.prepare("UPDATE session_proposals SET presentation_deadline = '2020-01-01 12:00:00' WHERE id = ?")
      .bind(closed)
      .run();
    const lateResponse = await insertProposal(eventId, tomas, { title: "Late response", status: "accepted" });
    await addProposalSpeaker(lateResponse, speakerId, "co_speaker");
    await env.DB.prepare(
      "UPDATE proposal_speakers SET status = 'pending', response_invite_generation = invite_generation WHERE proposal_id = ? AND user_id = ?",
    )
      .bind(lateResponse, speakerId)
      .run();
    const expired = await insertProposal(eventId, tomas, { title: "Expired", status: "accepted" });
    await addProposalSpeaker(expired, speakerId, "co_speaker");
    await env.DB.prepare(
      "UPDATE proposal_speakers SET status = 'invited', invite_expires_at = '2020-01-01T00:00:00.000Z' WHERE proposal_id = ? AND user_id = ?",
    )
      .bind(expired, speakerId)
      .run();
    const revise = await insertProposal(eventId, speakerId, { title: "Revise", status: "accepted" });
    const reviseVersion = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO presentation_versions (id, proposal_id, version_number, r2_key, file_name, uploaded_by_user_id, uploaded_at)
         VALUES (?, ?, 1, 'presentations/revise.pdf', 'revise.pdf', ?, '2027-05-02T09:30:00.000Z')`,
      ).bind(reviseVersion, revise, speakerId),
      env.DB.prepare(
        `INSERT INTO presentation_version_reviews (id, version_id, reviewed_by_user_id, reviewed_at, status)
         VALUES (?, ?, ?, '2027-05-03T09:30:00.000Z', 'approved'), (?, ?, ?, '2027-05-04T09:30:00.000Z', 'needs_revision')`,
      ).bind(crypto.randomUUID(), reviseVersion, tomas, crypto.randomUUID(), reviseVersion, tomas),
    ]);
    const token = await createMemberSession(env.DB, speakerId, "presentation-duty-token");

    const response = await getAs(token, `/api/v1/users/current/proposals?eventId=${eventId}`);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = currentUserProposalsListResponseSchema.parse(await response.json());
    const byId = new Map(body.proposals.map((proposal) => [proposal.id, proposal]));
    expect(byId.get(due)?.presentation).toEqual({
      speakerStanding: "confirmed",
      required: true,
      dueAt: "2099-05-20T15:00:00.000Z",
      uploadClosed: false,
      uploadedAt: null,
      reviewStatus: null,
    });
    expect(byId.get(uploaded)?.presentation).toEqual({
      speakerStanding: "confirmed",
      required: true,
      dueAt: "2099-06-01T08:00:00.000Z",
      uploadClosed: false,
      uploadedAt: "2027-05-01T09:30:00.000Z",
      reviewStatus: null,
    });
    expect(byId.get(coSpeaking)).toMatchObject({ role: "speaker", speakerStatus: "invited" });
    expect(byId.get(coSpeaking)?.presentation).toMatchObject({
      speakerStanding: "unconfirmed",
      required: true,
      uploadedAt: null,
    });
    expect(byId.get(closed)?.presentation).toMatchObject({ uploadClosed: true, dueAt: "2020-01-01T12:00:00.000Z" });
    expect(byId.get(lateResponse)?.presentation).toMatchObject({ speakerStanding: "awaiting_review" });
    expect(byId.get(expired)?.presentation).toMatchObject({ speakerStanding: "invitation_expired" });
    expect(byId.get(revise)?.presentation).toMatchObject({ reviewStatus: "needs_revision" });
    expect(byId.get(exempt)?.presentation).toMatchObject({ required: false });
    expect(byId.has(declined) ? byId.get(declined)?.presentation : null).toBeNull();
    expect(byId.get(underReview)?.presentation).toBeNull();

    const dueResponse = await getAs(token, `/api/v1/users/current/proposals?eventId=${eventId}&presentationDue=true`);
    expect(dueResponse.status, await dueResponse.clone().text()).toBe(200);
    const dueBody = currentUserProposalsListResponseSchema.parse(await dueResponse.json());
    expect(dueBody.proposals.map((proposal) => proposal.id).sort()).toEqual([due, coSpeaking].sort());
    expect(dueBody.page.total).toBe(2);
  });
});

describe("presentation policy and due window", () => {
  it("decides a required presentation in SQL exactly as the session-type resolver does", async () => {
    const settings = [
      "{}",
      "not json",
      "null",
      '{"proposal":null}',
      '{"proposal":{"sessionTypes":[]}}',
      '{"proposal":{"sessionTypes":["Talk","workshop"]}}',
      '{"proposal":{"sessionTypes":[{"label":"talk","requiresPresentation":false}]}}',
      '{"proposal":{"sessionTypes":[{"label":" Panel ","requiresPresentation":true},{"label":"panel","requiresPresentation":false}]}}',
      '{"proposal":{"sessionTypes":[{"label":"x","requiresPresentation":true},{"label":"talk"}]}}',
      '{"proposal":{"sessionTypes":[{"label":"lab","requiresPresentation":true},"bad",{"label":"talk","requiresPresentation":false}]}}',
      '{"proposal":{"sessionTypes":[{"label":"talk","requiresPresentation":false,"durationMinutes":0}]}}',
      '{"proposal":{"sessionTypes":[{"label":"talk","requiresPresentation":false,"durationMinutes":30.5}]}}',
      '{"proposal":{"sessionTypes":[{"label":"talk","requiresPresentation":false,"durationMinutes":30.0},{"label":"lab","requiresPresentation":true}]}}',
      '{"proposal":{"sessionTypes":[{"label":"talk","requiresPresentation":false,"name":"   "}]}}',
      '{"proposal":{"sessionTypes":[{"label":"talk","requiresPresentation":false,"name":null}]}}',
      '{"proposal":{"sessionTypes":[{"label":"lab","requiresPresentation":false,"name":"Lab session"}]}}',
      '{"proposal":{"sessionTypes":[{"label":"\\tlab\\n","requiresPresentation":true}]}}',
      '{"proposal":{"sessionTypes":[{"label":"Präsentation","requiresPresentation":true}]}}',
    ];
    const types = ["talk", "TALK", "keynote", "panel", "workshop", "lab", "retired", "x", "Präsentation"];
    const cases = settings.flatMap((settingsJson) => types.map((proposalType) => ({ settingsJson, proposalType })));
    const sql = `SELECT CASE WHEN ${proposalRequiresPresentationSql("sp", "e")} THEN 1 ELSE 0 END AS required
      FROM (SELECT ? AS proposal_type) sp, (SELECT ? AS settings_json) e`;
    const results = await env.DB.batch(
      cases.map(({ settingsJson, proposalType }) => env.DB.prepare(sql).bind(proposalType, settingsJson)),
    );
    const mismatches = cases.filter(
      ({ settingsJson, proposalType }, index) =>
        Boolean((results[index]?.results?.[0] as { required: number } | undefined)?.required) !==
        eventSessionTypeRequiresPresentation(settingsJson, proposalType),
    );
    expect(mismatches).toEqual([]);
  });

  it("keeps a presentation due until a legacy-format deadline later today has passed", async () => {
    const { userId } = await insertIndividualMember(env.DB, "H6", "legacy-deadline@example.test");
    const eventId = await insertEvent();
    const proposalId = await insertProposal(eventId, userId, { status: "accepted" });
    await env.DB.prepare("UPDATE session_proposals SET presentation_deadline = datetime('now', '+1 hour') WHERE id = ?")
      .bind(proposalId)
      .run();
    const due = await listCurrentUserProposals(env.DB, userId, { limit: 5, offset: 0, presentationDue: true });
    expect(due.proposals.map((proposal) => proposal.id)).toEqual([proposalId]);
    const participation = await fetchEventParticipation(env.DB, userId, [eventId]);
    expect(participation.get(eventId)?.presentationsDue).toBe(1);
  });

  it("follows the event's presentation upload deadline when a proposal has none", async () => {
    const { userId } = await insertIndividualMember(env.DB, "H6", "event-deadline@example.test");
    const eventId = await insertEvent();
    await env.DB.prepare(
      `UPDATE events SET starts_at = '2099-06-01T08:00:00.000Z',
         settings_json = '{"proposal":{"presentationDeadline":"2099-05-01T15:00:00.000Z"}}' WHERE id = ?`,
    )
      .bind(eventId)
      .run();
    const open = await insertProposal(eventId, userId, { title: "Open", status: "accepted" });
    const own = await insertProposal(eventId, userId, { title: "Own deadline", status: "accepted" });
    await env.DB.prepare("UPDATE session_proposals SET presentation_deadline = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(own)
      .run();
    const listed = await listCurrentUserProposals(env.DB, userId, { limit: 5, offset: 0 });
    const byId = new Map(listed.proposals.map((proposal) => [proposal.id, proposal.presentation]));
    expect(byId.get(open)).toMatchObject({ dueAt: "2099-05-01T15:00:00.000Z", uploadClosed: false });
    expect(byId.get(own)).toMatchObject({ dueAt: "2020-01-01T00:00:00.000Z", uploadClosed: true });
    const due = await listCurrentUserProposals(env.DB, userId, { limit: 5, offset: 0, presentationDue: true });
    expect(due.proposals.map((proposal) => proposal.id)).toEqual([open]);
  });

  it("counts due presentations in the event participation summary", async () => {
    const { userId } = await insertIndividualMember(env.DB, "H6", "due-count@example.test");
    const eventId = await insertEvent();
    await env.DB.prepare("UPDATE events SET starts_at = '2099-06-01T08:00:00.000Z' WHERE id = ?").bind(eventId).run();
    await insertProposal(eventId, userId, { title: "One", status: "accepted" });
    await insertProposal(eventId, userId, { title: "Two", status: "accepted" });
    await insertProposal(eventId, userId, { title: "Pending", status: "submitted" });
    const participation = await fetchEventParticipation(env.DB, userId, [eventId]);
    expect(participation.get(eventId)?.presentationsDue).toBe(2);
  });
});

describe("buildCurrentUserProposalsPageQuery D1 query plan", () => {
  beforeEach(resetDb);

  it("produces an executable EXPLAIN QUERY PLAN", async () => {
    const query = buildCurrentUserProposalsPageQuery("some-user-id", { limit: 50, offset: 0 });
    const { pageSql, countSql, bindings, countBindings } = buildOffsetPageSql(query);
    const [pagePlan, countPlan] = await Promise.all([
      env.DB.prepare(`EXPLAIN QUERY PLAN ${pageSql}`)
        .bind(...bindings, query.limit, query.offset)
        .all(),
      env.DB.prepare(`EXPLAIN QUERY PLAN ${countSql}`)
        .bind(...countBindings)
        .all(),
    ]);
    expect(pagePlan.results.length).toBeGreaterThan(0);
    expect(countPlan.results.length).toBeGreaterThan(0);
    // There is no index on session_proposals.proposer_user_id, so the direct
    // `sp.proposer_user_id = ?` branch is a table scan (SCAN sp below); the
    // EXISTS branch's correlated subquery uses the UNIQUE(proposal_id,
    // user_id) auto-index on proposal_speakers, the closest existing access
    // path. See the flagged gap in this query's owning module.
    const planText = JSON.stringify(pagePlan.results);
    expect(planText).toContain("SCAN sp");
    expect(planText).toContain("SEARCH ps USING INDEX sqlite_autoindex_proposal_speakers_2");
  });
});
