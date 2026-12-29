import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createInvite } from "../functions/_lib/services/invite-creation";
import { bulkCreateInvites } from "../functions/_lib/services/invite-bulk";
import { getEventBySlug } from "../functions/_lib/services/events";
import { queryAll, seedEventAndAdmin } from "./helpers/context";
import { createPendingRegistration } from "./helpers/registration-confirmation";
import { mutateBeforeMatchingQuery } from "./helpers/database-races";
import { resetDb } from "./helpers/reset-db";
import { nowIso } from "../functions/_lib/utils/time";
import type { DatabaseLike } from "../functions/_lib/types";

beforeEach(resetDb);
const alias = "participant-alias@example.test";

async function fixture(type: "attendee" | "speaker") {
  await seedEventAndAdmin(env.DB);
  const event = await getEventBySlug(env.DB, "pqc-2026");
  const person = await createPendingRegistration(env.DB, { email: "participant-primary@example.test" });
  const emailId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO user_emails(id,user_id,email,normalized_email,verified_at,verification_method,created_at)
    VALUES(?,?,?,?,?,'staff',?)`)
    .bind(emailId, person.userId, alias, alias, nowIso(), nowIso())
    .run();
  const proposalId = crypto.randomUUID();
  if (type === "speaker")
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO session_proposals(id,event_id,proposer_user_id,status,proposal_type,title,abstract,manage_link_secret,submitted_at,updated_at)
      VALUES(?,?,?,'submitted','talk','Invitation test','An existing proposal',?,?,?)`).bind(
        proposalId,
        event.id,
        person.userId,
        crypto.randomUUID(),
        nowIso(),
        nowIso(),
      ),
      env.DB.prepare(`INSERT INTO proposal_speakers(id,proposal_id,user_id,role,status,created_at)
      VALUES(?,?,?,'speaker','pending',?)`).bind(crypto.randomUUID(), proposalId, person.userId, nowIso()),
    ]);
  return { event, person, emailId, proposalId };
}

function single(db: DatabaseLike, eventId: string, inviteType: "attendee" | "speaker") {
  return createInvite(db, { eventId, inviteType, inviteeEmail: alias });
}

describe.each(["attendee", "speaker"] as const)("%s invitation mailbox matching", (type) => {
  it("refuses an existing participant's verified additional address in single and bulk creation", async () => {
    const f = await fixture(type);
    await expect(single(env.DB, f.event.id, type)).rejects.toMatchObject({
      code: type === "attendee" ? "INVITEE_ALREADY_REGISTERED" : "INVITEE_ALREADY_PROPOSED",
    });
    expect(await bulkCreateInvites(env.DB, type, { event: f.event, invites: [{ inviteeEmail: alias }] })).toMatchObject(
      [{ status: "skipped", reason: type === "attendee" ? "invitee_already_registered" : "invitee_already_proposed" }],
    );
    expect(await queryAll(env.DB, "SELECT id FROM invites")).toEqual([]);
  });

  it("suppresses duplicate invitations through unverified reservations and an unproved primary", async () => {
    const f = await fixture(type);
    await env.DB.prepare("UPDATE user_emails SET verified_at=NULL WHERE id=?").bind(f.emailId).run();
    await expect(single(env.DB, f.event.id, type)).rejects.toMatchObject({ status: 409 });
    await env.DB.prepare("UPDATE user_emails SET verified_at=? WHERE id=?").bind(nowIso(), f.emailId).run();
    await expect(
      createInvite(env.DB, { eventId: f.event.id, inviteType: type, inviteeEmail: "participant-primary@example.test" }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("returns a domain refusal and rolls back an endorsement when participation starts before commit", async () => {
    const f = await fixture(type);
    const query =
      type === "attendee"
        ? "UPDATE registrations SET status=? WHERE id=?"
        : "UPDATE session_proposals SET status=? WHERE id=?";
    const id = type === "attendee" ? f.person.registrationId : f.proposalId;
    await env.DB.prepare(query)
      .bind(type === "attendee" ? "cancelled" : "withdrawn", id)
      .run();
    await single(env.DB, f.event.id, type);
    const db = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("INSERT OR IGNORE INTO invite_inviters"),
      () =>
        env.DB.prepare(query)
          .bind(type === "attendee" ? "registered" : "submitted", id)
          .run(),
    );
    await expect(
      createInvite(db, { eventId: f.event.id, inviteType: type, inviteeEmail: alias, inviterUserId: f.person.userId }),
    ).rejects.toMatchObject({
      code: type === "attendee" ? "INVITEE_ALREADY_REGISTERED" : "INVITEE_ALREADY_PROPOSED",
    });
    expect(await queryAll(env.DB, "SELECT id FROM invite_inviters")).toEqual([]);
    expect(await queryAll(env.DB, "SELECT id FROM engagement_events WHERE action_type='invite_sent'")).toEqual([]);
  });

  it("allows a new invitation after historical participation is canceled or withdrawn", async () => {
    const f = await fixture(type);
    if (type === "attendee")
      await env.DB.prepare("UPDATE registrations SET status='cancelled' WHERE id=?")
        .bind(f.person.registrationId)
        .run();
    else await env.DB.prepare("UPDATE session_proposals SET status='withdrawn' WHERE id=?").bind(f.proposalId).run();
    expect(await single(env.DB, f.event.id, type)).toMatchObject({ isNew: true });
  });

  it("rechecks newly active participation in the bulk write", async () => {
    const f = await fixture(type);
    const participation =
      type === "attendee"
        ? "UPDATE registrations SET status=? WHERE id=?"
        : "UPDATE session_proposals SET status=? WHERE id=?";
    const id = type === "attendee" ? f.person.registrationId : f.proposalId;
    await env.DB.prepare(participation)
      .bind(type === "attendee" ? "cancelled" : "withdrawn", id)
      .run();
    const db = mutateBeforeMatchingQuery(
      env.DB,
      (sql) => sql.includes("INSERT INTO invites"),
      () =>
        env.DB.prepare(participation)
          .bind(type === "attendee" ? "registered" : "submitted", id)
          .run(),
    );
    expect(await bulkCreateInvites(db, type, { event: f.event, invites: [{ inviteeEmail: alias }] })).toMatchObject([
      { status: "skipped", reason: type === "attendee" ? "invitee_already_registered" : "invitee_already_proposed" },
    ]);
    expect(await queryAll(env.DB, "SELECT id FROM invites")).toEqual([]);
  });
});
