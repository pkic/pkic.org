import { administratorGrants } from "./helpers/administrator";
import { mutateBeforeMatchingQuery } from "./helpers/database-races";
import { createExecutionContext } from "cloudflare:test";
import { createRegistration } from "../functions/_lib/services/registrations/create";
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import app from "./helpers/app";
import { resetDb } from "./helpers/reset-db";
import { queryAll } from "./helpers/context";
import {
  inviteSpeakerAndSubmitCapacityProposal,
  setupProposalSpeakerCapacityWorkflow,
} from "./helpers/proposal-speaker-capacity";
import { finalizeProposalDecision } from "../functions/_lib/services/proposals";
import { eventProposalsResponseSchema } from "../assets/shared/schemas/event-proposals";
import { eventSpeakersResponseSchema } from "../assets/shared/schemas/event-speakers";
import { proposalSpeakersResponseSchema } from "../assets/shared/schemas/proposal-speakers";
import { fixtureDate } from "./helpers/fixture-calendar";

describe("accepted proposal speaker registration", () => {
  let eventId: string;
  let adminUserId: string;
  let adminSessionToken: string;
  beforeEach(async () => {
    await resetDb();
    ({ eventId, adminUserId, adminSessionToken } = await setupProposalSpeakerCapacityWorkflow());
    await env.DB.prepare(
      `INSERT INTO event_days (id, event_id, day_date, label, in_person_capacity, sort_order, created_at, updated_at)
      VALUES ('speaker-day-one', ?, '${fixtureDate("2026-12-01")}', 'Conference', 1, 0, '2026-09-30T00:00:00.000Z', '2026-09-30T00:00:00.000Z'),
             ('speaker-day-two', ?, '${fixtureDate("2026-12-02")}', 'Workshop', 1, 1, '2026-09-30T00:00:00.000Z', '2026-09-30T00:00:00.000Z')`,
    )
      .bind(eventId, eventId)
      .run();
  });
  const accept = (proposalId: string) =>
    finalizeProposalDecision(env.DB, {
      proposalId,
      actor: {
        identityType: "user",
        id: adminUserId,
        email: "admin@pkic.org",
        grants: administratorGrants,
      },
      finalStatus: "accepted",
      minReviewsRequired: 0,
    });

  it("accepts a speaker without creating registrations when no event days are scheduled", async () => {
    const { proposalId } = await inviteSpeakerAndSubmitCapacityProposal(adminSessionToken);
    await env.DB.prepare("DELETE FROM event_days WHERE event_id=?").bind(eventId).run();
    await accept(proposalId);
    expect(await queryAll(env.DB, "SELECT id FROM registrations WHERE event_id=?", eventId)).toEqual([]);
    expect(
      await queryAll(env.DB, "SELECT id FROM session_proposals WHERE id=? AND status='accepted'", proposalId),
    ).toHaveLength(1);
  });

  it("does not confirm a pending speaker registration after the event days are removed", async () => {
    const { proposalId, coSpeakerUserId } = await inviteSpeakerAndSubmitCapacityProposal(adminSessionToken);
    const { registration } = await createRegistration(env.DB, {
      event: { id: eventId },
      userId: coSpeakerUserId,
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "virtual" }],
      sourceType: "direct",
      signingSecret: "test-signing-secret",
    });
    expect(registration.status).toBe("pending_email_confirmation");
    await env.DB.prepare("DELETE FROM registration_day_attendance WHERE registration_id=?").bind(registration.id).run();
    await env.DB.prepare("DELETE FROM event_days WHERE event_id=?").bind(eventId).run();
    await accept(proposalId);
    expect(
      await env.DB.prepare("SELECT status FROM registrations WHERE id=?").bind(registration.id).first("status"),
    ).toBe("pending_email_confirmation");
  });

  it("lists unregistered speakers with bounded search and rejects invalid or unauthorized reads", async () => {
    await inviteSpeakerAndSubmitCapacityProposal(adminSessionToken);
    const request = (suffix: string, authorized = true) =>
      app.fetch(
        new Request(`https://app.test/api/v1/events/pqc-2026/speakers${suffix}`, {
          headers: authorized ? { authorization: `Bearer ${adminSessionToken}` } : {},
        }),
        env,
        createExecutionContext(),
      );
    const missing = eventSpeakersResponseSchema.parse(await (await request("?registration=missing&limit=1")).json());
    expect(missing.speakers).toHaveLength(1);
    expect(missing.speakers[0].registrationStatus).toBeNull();
    expect(missing.page).toMatchObject({ total: 2, hasMore: true });
    const byFullName = eventSpeakersResponseSchema.parse(await (await request("?q=Co%20Speaker")).json());
    expect(byFullName.speakers).toHaveLength(1);
    expect(byFullName.speakers[0].firstName).toBe("Co");
    // The roster row shows the speaker's face: none on file is null, the
    // account's own headshot is its public same-origin path.
    expect(byFullName.speakers[0].headshotUrl).toBeNull();
    await env.DB.prepare(
      `UPDATE users SET headshot_r2_key = 'headshots/' || id || '/face.webp'
       WHERE id = (SELECT user_id FROM proposal_speakers WHERE id = ?)`,
    )
      .bind(byFullName.speakers[0].id)
      .run();
    const withFace = eventSpeakersResponseSchema.parse(await (await request("?q=Co%20Speaker")).json());
    expect(withFace.speakers[0].headshotUrl).toMatch(/^\/api\/v1\/users\/[^/]+\/headshots\/face\.webp$/);
    const searched = eventSpeakersResponseSchema.parse(await (await request("?q=nomatch")).json());
    expect(searched.speakers).toEqual([]);
    expect(searched.page.total).toBe(0);
    expect((await request("?sort=unknown")).status).toBe(400);
    expect((await request("", false)).status).toBe(401);
  });

  it("registers every speaker on every configured day, bypasses capacity, and exposes the bounded overview", async () => {
    const { proposalId } = await inviteSpeakerAndSubmitCapacityProposal(adminSessionToken);
    const proposalSpeakers = async () => {
      const response = await app.fetch(
        new Request(`https://app.test/api/v1/proposals/${proposalId}/speakers`, {
          headers: { authorization: `Bearer ${adminSessionToken}` },
        }),
        env,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
      return proposalSpeakersResponseSchema.parse(await response.json()).speakers;
    };
    expect((await proposalSpeakers()).map((speaker) => speaker.registration)).toEqual([null, null]);
    await accept(proposalId);
    const registrations = await queryAll<{ id: string; status: string }>(
      env.DB,
      "SELECT id, status FROM registrations WHERE event_id = ?",
      eventId,
    );
    // The roster names each speaker's registration, so the card can open it.
    const rosterRegistrations = (await proposalSpeakers()).map((speaker) => speaker.registration);
    expect(rosterRegistrations.map((registration) => registration?.status)).toEqual(["registered", "registered"]);
    expect(rosterRegistrations.map((registration) => registration?.status)).toEqual(["registered", "registered"]);
    expect(rosterRegistrations.map((registration) => registration?.id).sort()).toEqual(
      registrations.map((row) => row.id).sort(),
    );
    expect(registrations).toHaveLength(2);
    expect(registrations.every((row) => row.status === "registered")).toBe(true);
    expect(await queryAll(env.DB, "SELECT id FROM registration_day_attendance")).toHaveLength(4);
    expect(
      await queryAll(env.DB, "SELECT id FROM event_day_waitlist_entries WHERE status IN ('waiting', 'offered')"),
    ).toHaveLength(0);
    const response = await app.fetch(
      new Request("https://app.test/api/v1/events/pqc-2026/proposals?limit=1", {
        headers: { authorization: `Bearer ${adminSessionToken}` },
      }),
      env,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const body = eventProposalsResponseSchema.parse(await response.json());
    expect(body.proposals).toHaveLength(1);
    const speakersResponse = await app.fetch(
      new Request("https://app.test/api/v1/events/pqc-2026/speakers?limit=1", {
        headers: { authorization: `Bearer ${adminSessionToken}` },
      }),
      env,
      createExecutionContext(),
    );
    expect(speakersResponse.status).toBe(200);
    const firstPage = eventSpeakersResponseSchema.parse(await speakersResponse.json());
    expect(firstPage.speakers).toHaveLength(1);
    expect(firstPage.page).toMatchObject({ total: 2, hasMore: true });
    const secondResponse = await app.fetch(
      new Request("https://app.test/api/v1/events/pqc-2026/speakers?limit=1&offset=1", {
        headers: { authorization: `Bearer ${adminSessionToken}` },
      }),
      env,
      createExecutionContext(),
    );
    const secondPage = eventSpeakersResponseSchema.parse(await secondResponse.json());
    expect(secondPage.page.hasMore).toBe(false);
    expect(
      [...firstPage.speakers, ...secondPage.speakers].every(
        (speaker) => speaker.registrationStatus === "registered" && speaker.days.length === 2,
      ),
    ).toBe(true);
    const missingResponse = await app.fetch(
      new Request("https://app.test/api/v1/events/pqc-2026/speakers?registration=missing", {
        headers: { authorization: `Bearer ${adminSessionToken}` },
      }),
      env,
      createExecutionContext(),
    );
    const missing = eventSpeakersResponseSchema.parse(await missingResponse.json());
    expect(missing.speakers).toEqual([]);
    expect(missing.page.total).toBe(0);
    await expect(accept(proposalId)).rejects.toMatchObject({ code: "PROPOSAL_DECISION_CONFLICT" });
    expect(await queryAll(env.DB, "SELECT id FROM registrations WHERE event_id = ?", eventId)).toHaveLength(2);
  });

  it("does not register declined speakers and uses virtual attendance for online days", async () => {
    const { proposalId, coSpeakerUserId } = await inviteSpeakerAndSubmitCapacityProposal(adminSessionToken);
    await env.DB.prepare("UPDATE proposal_speakers SET status = 'declined' WHERE user_id = ?")
      .bind(coSpeakerUserId)
      .run();
    await env.DB.prepare(
      `UPDATE event_days SET attendance_options_json = '[{"value":"virtual","label":"Virtual"}]' WHERE event_id = ?`,
    )
      .bind(eventId)
      .run();
    await accept(proposalId);
    const rows = await queryAll<{ attendance_type: string }>(
      env.DB,
      "SELECT rda.attendance_type FROM registration_day_attendance rda JOIN registrations r ON r.id=rda.registration_id WHERE r.event_id = ? ORDER BY rda.event_day_id",
      eventId,
    );
    expect(rows).toEqual([{ attendance_type: "virtual" }, { attendance_type: "virtual" }]);
  });
  it("confirms a pending registration while preserving selected days and form answers", async () => {
    const { proposalId, coSpeakerUserId } = await inviteSpeakerAndSubmitCapacityProposal(adminSessionToken);
    const { registration } = await createRegistration(env.DB, {
      event: { id: eventId },
      userId: coSpeakerUserId,
      dayAttendance: [{ dayDate: fixtureDate("2026-12-02"), attendanceType: "virtual" }],
      sourceType: "public",
      customAnswersJson: '{"diet":"vegetarian"}',
    });
    expect(registration.status).toBe("pending_email_confirmation");
    await accept(proposalId);
    expect(
      await queryAll(
        env.DB,
        "SELECT status, custom_answers_json, confirmation_link_secret FROM registrations WHERE id = ?",
        registration.id,
      ),
    ).toEqual([
      {
        status: "registered",
        custom_answers_json: '{"diet":"vegetarian"}',
        confirmation_link_secret: null,
      },
    ]);
    expect(
      await queryAll(
        env.DB,
        "SELECT attendance_type FROM registration_day_attendance WHERE registration_id = ?",
        registration.id,
      ),
    ).toEqual([{ attendance_type: "virtual" }]);
  });

  it("reactivates a canceled speaker registration without duplicating it", async () => {
    const { proposalId, coSpeakerUserId } = await inviteSpeakerAndSubmitCapacityProposal(adminSessionToken);
    const { registration } = await createRegistration(env.DB, {
      event: { id: eventId },
      userId: coSpeakerUserId,
      sourceType: "public",
      customAnswersJson: '{"diet":"vegetarian"}',
      dayAttendance: [{ dayDate: fixtureDate("2026-12-02"), attendanceType: "virtual" }],
    });
    await env.DB.prepare("UPDATE registrations SET status = 'cancelled' WHERE id = ?").bind(registration.id).run();
    await accept(proposalId);
    expect(await queryAll(env.DB, "SELECT id, status FROM registrations WHERE user_id = ?", coSpeakerUserId)).toEqual([
      { id: registration.id, status: "registered" },
    ]);
    expect(
      await queryAll(
        env.DB,
        "SELECT custom_answers_json, source_type FROM registrations WHERE id = ?",
        registration.id,
      ),
    ).toEqual([
      {
        custom_answers_json: '{"diet":"vegetarian"}',
        source_type: "public",
      },
    ]);
    expect(
      await queryAll(
        env.DB,
        "SELECT attendance_type FROM registration_day_attendance WHERE registration_id = ?",
        registration.id,
      ),
    ).toEqual([{ attendance_type: "virtual" }]);
  });
  it("rolls back acceptance if a speaker registers concurrently, then succeeds on retry", async () => {
    const { proposalId, coSpeakerUserId } = await inviteSpeakerAndSubmitCapacityProposal(adminSessionToken);
    await env.DB.prepare("UPDATE event_days SET in_person_capacity = NULL WHERE event_id = ?").bind(eventId).run();
    const racingDb = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => /INSERT INTO registrations\b/.test(sql),
      () =>
        createRegistration(env.DB, {
          event: { id: eventId },
          userId: coSpeakerUserId,
          sourceType: "public",
          dayAttendance: [{ dayDate: fixtureDate("2026-12-02"), attendanceType: "virtual" }],
        }),
    );
    await expect(
      finalizeProposalDecision(racingDb, {
        proposalId,
        actor: {
          identityType: "user",
          id: adminUserId,
          email: "admin@pkic.org",
          grants: administratorGrants,
        },
        finalStatus: "accepted",
        minReviewsRequired: 0,
      }),
    ).rejects.toMatchObject({ status: 409, code: "REGISTRATION_CHANGED" });
    expect(await queryAll(env.DB, "SELECT status FROM session_proposals WHERE id = ?", proposalId)).toEqual([
      { status: "submitted" },
    ]);
    expect(
      await queryAll(env.DB, "SELECT id FROM proposal_decision_history WHERE proposal_id = ?", proposalId),
    ).toEqual([]);
    expect(await queryAll(env.DB, "SELECT id FROM registrations WHERE event_id = ?", eventId)).toHaveLength(1);
    await accept(proposalId);
    expect(
      await queryAll(env.DB, "SELECT id FROM registrations WHERE event_id = ? AND status = 'registered'", eventId),
    ).toHaveLength(2);
  });
  it("preserves a canceled registration without selected days without inventing attendance", async () => {
    const { proposalId, coSpeakerUserId } = await inviteSpeakerAndSubmitCapacityProposal(adminSessionToken);
    const { registration } = await createRegistration(env.DB, {
      event: { id: eventId },
      userId: coSpeakerUserId,
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "virtual" }],
      sourceType: "public",
    });
    await env.DB.prepare("DELETE FROM registration_day_attendance WHERE registration_id = ?")
      .bind(registration.id)
      .run();
    await env.DB.prepare("UPDATE registrations SET status = 'cancelled' WHERE id = ?").bind(registration.id).run();
    await accept(proposalId);
    expect(await queryAll(env.DB, "SELECT status FROM registrations WHERE id = ?", registration.id)).toEqual([
      { status: "registered" },
    ]);
    expect(
      await queryAll(env.DB, "SELECT id FROM registration_day_attendance WHERE registration_id = ?", registration.id),
    ).toEqual([]);
  });

  it("does not clear an unauthorized-registration report during proposal acceptance", async () => {
    const { proposalId, coSpeakerUserId } = await inviteSpeakerAndSubmitCapacityProposal(adminSessionToken);
    const { registration } = await createRegistration(env.DB, {
      event: { id: eventId },
      userId: coSpeakerUserId,
      dayAttendance: [{ dayDate: fixtureDate("2026-12-01"), attendanceType: "virtual" }],
      sourceType: "public",
    });
    await env.DB.prepare(
      "UPDATE registrations SET status = 'cancelled', cancellation_reason_code = 'unauthorized_registration' WHERE id = ?",
    )
      .bind(registration.id)
      .run();
    await expect(accept(proposalId)).rejects.toMatchObject({
      status: 409,
      code: "UNAUTHORIZED_REGISTRATION_REVIEW_REQUIRED",
    });
    expect(
      await queryAll(
        env.DB,
        "SELECT status, cancellation_reason_code FROM registrations WHERE id = ?",
        registration.id,
      ),
    ).toEqual([{ status: "cancelled", cancellation_reason_code: "unauthorized_registration" }]);
    expect(await queryAll(env.DB, "SELECT status FROM session_proposals WHERE id = ?", proposalId)).toEqual([
      { status: "submitted" },
    ]);
    expect(
      await queryAll(env.DB, "SELECT id FROM proposal_decision_history WHERE proposal_id = ?", proposalId),
    ).toEqual([]);
    expect(await queryAll(env.DB, "SELECT id FROM registrations WHERE event_id = ?", eventId)).toHaveLength(1);
  });
});
