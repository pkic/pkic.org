import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { processOutboxById } from "../functions/_lib/email/outbox";
import { runMeetingReminders } from "../functions/_lib/services/event-series/reminders";
import { sendSelectedMeetingInvitations } from "../functions/_lib/services/event-series/selected-invitations";
import { resetDb } from "./helpers/reset-db";
import { insertOrganization } from "./helpers/membership";
import { mutateBeforeNextBatch } from "./helpers/database-races";
import { queryAll } from "./helpers/context";
import { fixture, answer, reminders, run, at, SETTINGS, deliveryEnv, GROUP, BASE } from "./helpers/meeting-reminders";

beforeEach(() => resetDb());
afterEach(() => vi.unstubAllGlobals());

async function retireAddress(userId: string) {
  const organizationId = await insertOrganization(env.DB);
  await env.DB.prepare(`INSERT INTO identities(id,user_id,organization_id,source,verified_email_domain,invited_at,started_at,ended_at,created_at,updated_at)
    VALUES(?,?,?,'verified_email','example.test',?,?,?,?,?)`)
    .bind(crypto.randomUUID(), userId, organizationId, at(-60), at(-60), at(0), at(0), at(0))
    .run();
}

it.each(["personal", "bcc"] as const)(
  "refuses a retired address before %s enqueue and again before provider submission",
  async (delivery) => {
    const { people, occurrences } = await fixture({ delivery }, 1);
    await answer(occurrences[0].id, people[0].email, "accepted");
    await run();
    const [row] = await reminders();
    await retireAddress(people[0].userId);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(processOutboxById(env.DB, deliveryEnv, row.id)).rejects.toMatchObject({
      code: "CAPABILITY_RESOURCE_STALE",
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(await run()).toEqual({ queued: 0 });
  },
);

it("refuses unproved primary claims when the account has a verified alias", async () => {
  const { people, occurrences } = await fixture({}, 1);
  await answer(occurrences[0].id, people[0].email, "accepted");
  await env.DB.prepare(`INSERT INTO user_emails(id,user_id,email,normalized_email,verified_at,created_at)
    VALUES(?,?,'verified@other.test','verified@other.test',?,?)`)
    .bind(crypto.randomUUID(), people[0].userId, at(0), at(0))
    .run();
  expect(await run()).toEqual({ queued: 0 });
  await env.DB.prepare("UPDATE users SET email_verified_at=? WHERE id=?").bind(at(0), people[0].userId).run();
  expect(await run()).toEqual({ queued: 1 });
});

it("rolls back an enqueue if the selected address is retired during commit", async () => {
  const { people, occurrences } = await fixture({}, 1);
  await answer(occurrences[0].id, people[0].email, "accepted");
  const db = mutateBeforeNextBatch(env.DB, () => retireAddress(people[0].userId));
  expect(await runMeetingReminders(db, SETTINGS, BASE)).toEqual({ queued: 0 });
  expect(await reminders()).toEqual([]);
});

it("uses selected invitations and stops a queued reminder when the invitation is withdrawn", async () => {
  const { admin, series, people, occurrences } = await fixture({}, 1);
  await env.DB.prepare("UPDATE events SET registration_mode='invitation_only' WHERE id=?").bind(series.eventId).run();
  await sendSelectedMeetingInvitations(
    env.DB,
    admin,
    GROUP,
    series.id,
    occurrences[0].id,
    BASE,
    { userIds: [people[0].userId], seriesWide: false },
    { signingSecret: SETTINGS.INTERNAL_SIGNING_SECRET },
  );
  await answer(occurrences[0].id, people[0].email, "accepted");
  expect(await run()).toEqual({ queued: 1 });
  await env.DB.prepare("UPDATE meeting_invitations SET revoked_at=? WHERE user_id=? AND occurrence_id=?")
    .bind(at(0), people[0].userId, occurrences[0].id)
    .run();
  // Remove the independent automatic series grant too: no remaining invitation should confer access.
  await env.DB.prepare("UPDATE meeting_invitations SET revoked_at=? WHERE user_id=? AND occurrence_id IS NULL")
    .bind(at(0), people[0].userId)
    .run();
  expect(await run()).toEqual({ queued: 0 });
  expect((await reminders())[0].status).toBe("cancelled");
});

it("splits a bounded page across provider-safe BCC envelopes without duplicate obligations", async () => {
  const { people, occurrences } = await fixture({ delivery: "bcc" }, 100);
  for (const person of people) await answer(occurrences[0].id, person.email, "accepted");
  expect(await run()).toEqual({ queued: 100 });
  const rows = await reminders();
  const addresses = rows.flatMap((row) => JSON.parse(row.payload_json).__bccRecipients as string[]);
  expect(rows).toHaveLength(3);
  expect(new Set(addresses).size).toBe(100);
  expect(rows.map((row) => JSON.parse(row.payload_json).__bccRecipients.length)).toEqual([49, 49, 2]);
  const send = vi.fn().mockImplementation(async (message: { bcc: string[] }) => {
    expect(message.bcc.length + 1).toBeLessThanOrEqual(50);
    return { messageId: crypto.randomUUID() };
  });
  for (const row of rows)
    await processOutboxById(
      env.DB,
      {
        ...deliveryEnv,
        TRANSACTIONAL_EMAIL_DEFAULT_PROVIDER: "cloudflare",
        CLOUDFLARE_EMAIL_ENABLED: "true",
        CLOUDFLARE_EMAIL_EVENT_DOMAINS: "example.test",
        TRANSACTIONAL_EMAIL: { send },
      } as typeof deliveryEnv,
      row.id,
    );
  expect(send).toHaveBeenCalledTimes(3);
  expect(await run()).toEqual({ queued: 0 });
});

it("cancels a shared envelope if its entire BCC audience is suppressed, without sending to the sender", async () => {
  const { people, occurrences } = await fixture({ delivery: "bcc" }, 2);
  for (const person of people) await answer(occurrences[0].id, person.email, "accepted");
  await run();
  const [row] = await reminders();
  for (const person of people)
    await env.DB.prepare(
      "INSERT INTO email_address_suppressions(email,reason,observed_at) VALUES(?,'invalid_address',?)",
    )
      .bind(person.email, at(0))
      .run();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await processOutboxById(env.DB, deliveryEnv, row.id)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  expect((await reminders())[0].status).toBe("cancelled");
  expect(await queryAll(env.DB, "SELECT 1 FROM meeting_occurrence_reminders")).toHaveLength(2);
  expect(await run()).toEqual({ queued: 0 });
});

it("normalizes display-cased calendar addresses before matching acceptance and account policy", async () => {
  const { people, occurrences } = await fixture({}, 1);
  await answer(occurrences[0].id, people[0].email, "accepted");
  await env.DB.prepare(
    "UPDATE event_series_calendar_deliveries SET recipient_email=upper(recipient_email) WHERE user_id=?",
  )
    .bind(people[0].userId)
    .run();
  expect(await run()).toEqual({ queued: 1 });
  expect((await reminders())[0].recipient_email).toBe(people[0].email);
});

it("cancels a member reminder after personal-link rotation and rebuilds it with the current secret", async () => {
  const { people, occurrences } = await fixture({}, 1);
  await answer(occurrences[0].id, people[0].email, "accepted");
  await run();
  const [row] = await reminders();
  await env.DB.prepare("UPDATE users SET link_secret=? WHERE id=?").bind(crypto.randomUUID(), people[0].userId).run();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(processOutboxById(env.DB, deliveryEnv, row.id)).rejects.toMatchObject({
    code: "CAPABILITY_RESOURCE_STALE",
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(await run()).toEqual({ queued: 1 });
  const rebuilt = (await reminders())[1];
  expect(JSON.parse(rebuilt.payload_json).joinUrl).not.toBe(JSON.parse(row.payload_json).joinUrl);
});
