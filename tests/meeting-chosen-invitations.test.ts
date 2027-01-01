import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  generateGroupSeriesIcs,
  listOccurrenceInvitations,
  sendMeetingParticipantInvitations,
  updateSeriesOccurrence,
  getSeriesOccurrence,
} from "../functions/_lib/services/event-series";
import { runAutomaticMeetingInvitations } from "../functions/_lib/services/event-series/automatic-invitations";
import { changeChosenInvitations } from "../functions/_lib/services/event-series/chosen-invitations";
import { getMeetingJoinLanding } from "../functions/_lib/services/event-series/meeting-entry";
import { listUpcomingMeetingSeriesForMember } from "../functions/_lib/services/event-series/member-read-model";
import { recordCalendarRsvpEvent } from "../functions/_lib/services/calendar-rsvp";
import type { AuthAdmin } from "../functions/_lib/types";
import { callApi } from "./helpers/app";
import { createAdminSession, createMemberSession } from "./helpers/auth";
import { queryAll } from "./helpers/context";
import { gateMatchingBatch } from "./helpers/d1-batch-gate";
import { ensureGroupMembershipCapacity } from "./helpers/group-leadership";
import { createMeetingInvitationFixture } from "./helpers/meeting-invitations";
import { insertUser } from "./helpers/membership";
import { resetDb } from "./helpers/reset-db";

const GROUP_ID = "20000000-0000-4000-8000-000000000003";
const BASE = "https://app.test";
const CALENDAR = { signingSecret: "meeting-participant-links-test-secret" };

describe("chosen meeting invitations", () => {
  let admin: AuthAdmin, seriesId: string, occurrenceId: string, nextOccurrenceId: string;

  beforeEach(async () => {
    await resetDb();
    ({ admin, seriesId, occurrenceId } = await createMeetingInvitationFixture());
    nextOccurrenceId = (await env.DB.prepare("SELECT id FROM event_occurrences WHERE series_id=? AND id!=?")
      .bind(seriesId, occurrenceId)
      .first<string>("id"))!;
    await env.DB.prepare(
      "UPDATE events SET registration_mode='invitation_only' WHERE id=(SELECT event_id FROM event_series WHERE id=?)",
    )
      .bind(seriesId)
      .run();
  });

  async function seat(email: string) {
    const userId = await insertUser(env.DB, email);
    await ensureGroupMembershipCapacity(env.DB, GROUP_ID, userId);
    return userId;
  }
  const change = (userIds: string[], seriesWide = false, action: "invite" | "withdraw" = "invite", db = env.DB) =>
    changeChosenInvitations(
      db,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      BASE,
      { userIds, seriesWide, action },
      CALENDAR,
    );
  const landing = (userId: string, date = occurrenceId) =>
    getMeetingJoinLanding(env.DB, date, { kind: "member", userId, sessionId: "synthetic" }, CALENDAR.signingSecret);
  const refused = { code: "MEETING_ACCESS_REVOKED" };
  const invitees = async () =>
    (await listOccurrenceInvitations(env.DB, admin, GROUP_ID, seriesId, occurrenceId, { limit: 20, offset: 0 }))
      .invitations;
  async function mail() {
    const rows = await queryAll<{ recipient_email: string; status: string; payload_json: string }>(
      env.DB,
      "SELECT recipient_email,status,payload_json FROM email_outbox WHERE template_key LIKE 'meeting-%' ORDER BY rowid",
    );
    return rows.map((row) => {
      const calendar = JSON.parse(row.payload_json).__calendarInvite as { method: string; inlineContent: string };
      return {
        to: row.recipient_email,
        status: row.status,
        method: calendar.method,
        sequence: Number(/SEQUENCE:(\d+)/.exec(calendar.inlineContent)![1]),
      };
    });
  }

  it("admits only chosen people, and only to the date they were chosen for", async () => {
    const chosen = await seat("chosen@example.test");
    const other = await seat("other@example.test");
    await expect(landing(chosen)).rejects.toMatchObject(refused);
    await change([chosen]);
    await expect(landing(chosen)).resolves.toBeDefined();
    await expect(landing(chosen, nextOccurrenceId)).rejects.toMatchObject(refused);
    await expect(landing(other)).rejects.toMatchObject(refused);
    expect(await mail()).toMatchObject([{ to: "chosen@example.test", method: "REQUEST", status: "queued" }]);
    expect(await invitees()).toMatchObject([{ email: "chosen@example.test", seriesWide: false, canWithdraw: true }]);
  });

  it("refuses a whole-group send to an invitation-only meeting", async () => {
    await seat("member@example.test");
    await expect(
      sendMeetingParticipantInvitations(env.DB, admin, GROUP_ID, seriesId, occurrenceId, BASE, CALENDAR),
    ).rejects.toMatchObject({ code: "MEETING_RECIPIENTS_REQUIRED" });
  });

  it("withdraws one date: access, unsent mail, the reply, and the calendar entry all go", async () => {
    const person = await seat("withdrawn@example.test");
    await change([person]);
    await recordCalendarRsvpEvent(env.DB, {
      registrationId: occurrenceId,
      icsUid: `${occurrenceId}@pkic.org`,
      attendeeEmail: "withdrawn@example.test",
      responseStatus: "accepted",
      provider: "test",
      sourceMessageId: crypto.randomUUID(),
    });
    await change([person], false, "withdraw");
    await expect(landing(person)).rejects.toMatchObject(refused);
    expect(await invitees()).toEqual([]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM meeting_invitations").first("n")).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM event_occurrence_rsvps").first("n")).toBe(0);
    const [invited, cancelled] = await mail();
    expect(invited.status).toBe("cancelled");
    expect(cancelled).toMatchObject({ method: "CANCEL", status: "queued" });
    expect(cancelled.sequence).toBeGreaterThan(invited.sequence);

    await change([person]);
    await expect(landing(person)).resolves.toBeDefined();
    expect((await mail()).at(-1)!.sequence).toBeGreaterThan(cancelled.sequence);
  });

  it("does not tell a withdrawn person when the date moves later", async () => {
    const stays = await seat("stays@example.test");
    const leaves = await seat("leaves@example.test");
    await change([stays, leaves]);
    await change([leaves], false, "withdraw");
    const before = (await mail()).length;
    const { occurrence } = await getSeriesOccurrence(env.DB, GROUP_ID, seriesId, occurrenceId);
    await updateSeriesOccurrence(
      env.DB,
      admin,
      GROUP_ID,
      seriesId,
      occurrenceId,
      { expectedUpdatedAt: occurrence.updatedAt, locationOverride: "A new room" },
      "meeting-participant-invitation-encryption-secret-0",
      { appBaseUrl: BASE, ...CALENDAR },
    );
    expect((await mail()).slice(before).map((row) => row.to)).toEqual(["stays@example.test"]);
  });

  it("sends one recurring calendar for every date and cancels it on withdrawal", async () => {
    const person = await seat("series@example.test");
    await change([person], true);
    await expect(landing(person, nextOccurrenceId)).resolves.toBeDefined();
    expect(await invitees()).toMatchObject([{ seriesWide: true, canWithdraw: true }]);
    // Resend is the same request again.
    await change([person], true);
    await change([person], true, "withdraw");
    await expect(landing(person)).rejects.toMatchObject(refused);
    expect(await invitees()).toEqual([]);
    expect((await mail()).map((row) => row.method)).toEqual(["REQUEST", "REQUEST", "CANCEL"]);
  });

  it("keeps a date invitation when the series invitation is withdrawn", async () => {
    const person = await seat("both@example.test");
    await change([person]);
    await change([person], true);
    await change([person], true, "withdraw");
    await expect(landing(person)).resolves.toBeDefined();
    await expect(landing(person, nextOccurrenceId)).rejects.toMatchObject(refused);
    expect(await invitees()).toMatchObject([{ seriesWide: false }]);
  });

  it("cancels the recurring calendar of somebody who leaves the group", async () => {
    const person = await seat("leaver@example.test");
    await change([person], true);
    await env.DB.prepare("UPDATE group_memberships SET left_at=? WHERE user_id=?")
      .bind(new Date().toISOString(), person)
      .run();
    await runAutomaticMeetingInvitations(env.DB, BASE, 100, undefined, { ...CALENDAR, seriesId });
    expect((await mail()).at(-1)).toMatchObject({ to: "leaver@example.test", method: "CANCEL" });
  });

  it("sends no cancellation when a series has run its last date", async () => {
    const person = await seat("finished@example.test");
    await change([person], true);
    await env.DB.prepare("UPDATE event_occurrences SET status='completed' WHERE series_id=?").bind(seriesId).run();
    await runAutomaticMeetingInvitations(env.DB, BASE, 100, undefined, { ...CALENDAR, seriesId });
    expect((await mail()).map((row) => row.method)).toEqual(["REQUEST"]);
  });

  it("lets one of two concurrent changes win", async () => {
    const person = await seat("race@example.test");
    await change([person]);
    const gate = gateMatchingBatch(env.DB, "INSERT INTO event_resource_management_guards");
    const resend = change([person], false, "invite", gate.db);
    await gate.reached;
    await change([person], false, "withdraw");
    gate.release();
    await expect(resend).rejects.toMatchObject({ code: "MEETING_INVITATION_CHANGED" });
    await expect(landing(person)).rejects.toMatchObject(refused);
  });

  it("refuses people the meeting would not admit and people with nothing to withdraw", async () => {
    const outsider = await insertUser(env.DB, "outsider@example.test");
    const member = await seat("uninvited@example.test");
    await expect(change([outsider])).rejects.toMatchObject({ code: "MEETING_INVITEE_INELIGIBLE" });
    await expect(change([member], false, "withdraw")).rejects.toMatchObject({ code: "MEETING_INVITATION_NOT_FOUND" });
    expect(await mail()).toEqual([]);
  });

  it("offers Home and the personal calendar only what the invitation covers", async () => {
    const person = await seat("home@example.test");
    const home = async () =>
      (
        await listUpcomingMeetingSeriesForMember(env.DB, person, {
          from: new Date().toISOString(),
          limit: 20,
          offset: 0,
        })
      ).series.find((item) => item.seriesId === seriesId);
    const calendar = (date?: string) =>
      generateGroupSeriesIcs(
        env.DB,
        { userId: admin.id, admin },
        { id: GROUP_ID, slug: "group" },
        seriesId,
        BASE,
        date,
        {
          userId: person,
          attendeeEmail: "home@example.test",
          organizerEmail: "rsvp@example.test",
          signingSecret: CALENDAR.signingSecret,
        },
      );
    expect(await home()).toMatchObject({ canDownloadOccurrenceCalendar: false, canJoin: false });
    await env.DB.prepare("INSERT INTO meeting_invitations(series_id,user_id,occurrence_id) VALUES(?,?,?)")
      .bind(seriesId, person, nextOccurrenceId)
      .run();
    expect(await home()).toMatchObject({
      nextOccurrenceId,
      canDownloadOccurrenceCalendar: true,
      canDownloadSeriesCalendar: false,
    });
    await expect(calendar(nextOccurrenceId)).resolves.toBeDefined();
    await expect(calendar()).rejects.toMatchObject(refused);
    await change([person], true);
    expect(await home()).toMatchObject({ canDownloadSeriesCalendar: true });
    await expect(calendar()).resolves.toBeDefined();
  });

  it("serves the contract to managers only and lists eligible people to choose", async () => {
    const person = await seat("http@example.test");
    await insertUser(env.DB, "http-outsider@example.test");
    const endpoint = `/api/v1/groups/${GROUP_ID}/meetings/series/${seriesId}/occurrences/${occurrenceId}/invitations`;
    const post = (token: string, body: unknown) =>
      callApi({ ...env, INTERNAL_SIGNING_SECRET: CALENDAR.signingSecret }, endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const manager = await createAdminSession(env.DB, admin.id, crypto.randomUUID());
    const member = await createMemberSession(env.DB, person, crypto.randomUUID());
    expect((await post(member, { userIds: [person], seriesWide: false })).status).toBe(401);
    expect((await post(manager, {})).status).toBe(400);
    expect((await post(manager, { userIds: [person], seriesWide: false })).status).toBe(200);
    const candidates = await callApi(env, `${endpoint}/candidates?q=http&limit=10`, {
      headers: { authorization: `Bearer ${manager}` },
    });
    const text = await candidates.text();
    expect(text).toContain("http@example.test");
    expect(text).not.toContain("http-outsider@example.test");
  });
});
