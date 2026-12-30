import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { anonymizeUser } from "../functions/_lib/services/user-anonymization";
import { deleteAccount } from "../functions/_lib/services/account-deletion/delete";
import { readAccountDeletion } from "../functions/_lib/services/account-deletion/preview";
import { prepareMeetingReminderAddressErasure } from "../functions/_lib/services/event-series/reminder-erasure";
import { resetDb } from "./helpers/reset-db";
import { insertUser } from "./helpers/membership";
import { queryAll } from "./helpers/context";
import { profileD1Flow } from "./helpers/d1-flow-profile";
import { mutateBeforeNextBatch } from "./helpers/database-races";
import { fixture, acceptedGuest, reminders, run, at, SETTINGS, answer } from "./helpers/meeting-reminders";

beforeEach(() => resetDb());
afterEach(() => vi.unstubAllGlobals());

async function guestAccount(secondary: boolean) {
  const context = await fixture({}, 0);
  const guest = await acceptedGuest(context);
  const userId = await insertUser(env.DB, secondary ? "guest-account@example.test" : guest.email);
  if (secondary)
    await env.DB.prepare(`INSERT INTO user_emails(id,user_id,email,normalized_email,verified_at,created_at)
      VALUES(?,?,?,?,?,?)`)
      .bind(crypto.randomUUID(), userId, guest.email, guest.email, at(0), at(0))
      .run();
  await run();
  return { ...context, guest, userId };
}

it.each([false, true])(
  "erases guest-only personal reminders on anonymization, secondary address: %s",
  async (secondary) => {
    const { admin, guest, userId } = await guestAccount(secondary);
    expect(await reminders()).toHaveLength(1);
    await anonymizeUser(env.DB, admin, userId);
    expect(await reminders()).toEqual([]);
    expect(await queryAll(env.DB, "SELECT 1 FROM meeting_occurrence_reminders")).toEqual([]);
    expect(await queryAll(env.DB, "SELECT 1 FROM event_occurrence_rsvps")).toEqual([]);
    const [redacted] = await queryAll<{ normalized_email: string; name: string; revoked_at: string | null }>(
      env.DB,
      "SELECT normalized_email,name,revoked_at FROM event_occurrence_guests WHERE id=?",
      [guest.id],
    );
    expect(redacted.normalized_email).not.toBe(guest.email);
    expect(redacted.name).toBe("Redacted");
    expect(redacted.revoked_at).not.toBeNull();
    expect(await run()).toEqual({ queued: 0 });
  },
);

it.each([false, true])(
  "deletes guest-only reminders and revokes their source, secondary address: %s",
  async (secondary) => {
    const { admin, guest, userId } = await guestAccount(secondary);
    const preview = await readAccountDeletion(env.DB, userId);
    expect(preview.preview.deletable).toBe(true);
    await deleteAccount(env.DB, admin, userId, preview.preview.revision, SETTINGS.INTERNAL_SIGNING_SECRET);
    expect(await reminders()).toEqual([]);
    expect(await queryAll(env.DB, "SELECT 1 FROM meeting_occurrence_reminders")).toEqual([]);
    expect(await queryAll(env.DB, "SELECT 1 FROM event_occurrence_rsvps")).toEqual([]);
    expect(
      JSON.stringify(
        await queryAll(
          env.DB,
          "SELECT normalized_email,name,invitation_secret FROM event_occurrence_guests WHERE id=?",
          [guest.id],
        ),
      ),
    ).not.toContain(guest.email);
    expect(await run()).toEqual({ queued: 0 });
  },
);

it("blocks anonymization and deletion while a guest reminder is sending, then erases it after completion", async () => {
  const { admin, userId } = await guestAccount(true);
  const [row] = await reminders();
  await env.DB.prepare("UPDATE email_outbox SET status='sending' WHERE id=?").bind(row.id).run();
  expect((await readAccountDeletion(env.DB, userId)).preview.deletable).toBe(false);
  await expect(anonymizeUser(env.DB, admin, userId)).rejects.toMatchObject({ code: "ANONYMIZATION_CONFLICT" });
  expect((await reminders())[0].payload_json).toBe(row.payload_json);
  await env.DB.prepare("UPDATE email_outbox SET status='sent',sent_at=? WHERE id=?").bind(at(0), row.id).run();
  const profiled = profileD1Flow(env.DB);
  await anonymizeUser(profiled.db, admin, userId);
  expect(profiled.summary().roundTrips).toBe(2);
  const report = await profiled.report();
  const guestPlan = report.plans.find(({ sql }) => sql.includes("UPDATE event_occurrence_guests"));
  expect(JSON.stringify(guestPlan?.plan)).toContain("idx_meeting_guest_account_address");
  expect(JSON.stringify(guestPlan?.plan)).toContain("user_id=? AND normalized_email=?");
  expect(JSON.stringify(guestPlan?.plan)).not.toContain("SCAN event_occurrence_guests");
  expect(await reminders()).toEqual([]);
  expect(await run()).toEqual({ queued: 0 });
});

it.each(["anonymize", "delete"])(
  "refuses %s if an unlinked historical BCC envelope starts sending during commit",
  async (operation) => {
    const { admin, people, occurrences } = await fixture({ delivery: "bcc" });
    for (const person of people) await answer(occurrences[0].id, person.email, "accepted");
    await run();
    const [row] = await reminders();
    await env.DB.prepare("DELETE FROM meeting_occurrence_reminders").run();
    const address = "historical-bcc-owner@example.test";
    const userId = await insertUser(env.DB, address);
    await env.DB.prepare(
      "UPDATE email_outbox SET payload_json=json_set(payload_json,'$.__bccRecipients[0]',?) WHERE id=?",
    )
      .bind(address, row.id)
      .run();
    const originalPayload = (await reminders())[0].payload_json;
    const preview = await readAccountDeletion(env.DB, userId);
    expect(preview.preview.deletable, JSON.stringify(preview.preview.blockers)).toBe(true);
    const db = mutateBeforeNextBatch(env.DB, () =>
      env.DB.prepare("UPDATE email_outbox SET status='sending' WHERE id=?").bind(row.id).run(),
    );
    const action =
      operation === "anonymize"
        ? anonymizeUser(db, admin, userId)
        : deleteAccount(db, admin, userId, preview.preview.revision, SETTINGS.INTERNAL_SIGNING_SECRET);
    await expect(action).rejects.toMatchObject({
      code: operation === "anonymize" ? "ANONYMIZATION_CONFLICT" : "ACCOUNT_CHANGED",
    });
    expect((await reminders())[0].payload_json).toBe(originalPayload);
    expect(await queryAll(env.DB, "SELECT 1 FROM users WHERE id=? AND pii_redacted_at IS NULL", [userId])).toHaveLength(
      1,
    );
    await prepareMeetingReminderAddressErasure(env.DB, userId, at(0)).run();
    expect((await reminders())[0].payload_json).toBe(originalPayload);
  },
);

it.each(["anonymize", "delete"])(
  "preserves a different guest whose address was only an unverified alias claim during %s",
  async (operation) => {
    const context = await fixture({}, 0);
    const guest = await acceptedGuest(context);
    const userId = await insertUser(env.DB, "unproved-alias-claim@example.test");
    await env.DB.prepare(`INSERT INTO user_emails(id,user_id,email,normalized_email,created_at)
    VALUES(?,?,?,?,?)`)
      .bind(crypto.randomUUID(), userId, guest.email, guest.email, at(0))
      .run();
    await run();
    if (operation === "anonymize") await anonymizeUser(env.DB, context.admin, userId);
    else {
      const preview = await readAccountDeletion(env.DB, userId);
      await deleteAccount(env.DB, context.admin, userId, preview.preview.revision, SETTINGS.INTERNAL_SIGNING_SECRET);
    }
    expect(await reminders()).toHaveLength(1);
    expect((await reminders())[0].recipient_email).toBe(guest.email);
    expect(
      await queryAll(env.DB, "SELECT 1 FROM event_occurrence_guests WHERE id=? AND revoked_at IS NULL", [guest.id]),
    ).toHaveLength(1);
  },
);

async function reassignedAddressContext(delivery: "personal" | "bcc") {
  const context = await fixture({ delivery }, 2);
  const { people, occurrences } = context;
  await env.DB.prepare("UPDATE event_occurrences SET starts_at=?,ends_at=? WHERE id=?")
    .bind(at(11), at(71), occurrences[1].id)
    .run();
  for (const person of people) await answer(occurrences[0].id, person.email, "accepted");
  await answer(occurrences[1].id, people[0].email, "accepted");
  await run();
  // A retained receipt proves that this account used the address before another account acquired it.
  await env.DB.prepare("UPDATE meeting_occurrence_reminders SET recipient_email=? WHERE occurrence_id=? AND user_id=?")
    .bind(people[1].email, occurrences[1].id, people[0].userId)
    .run();
  return context;
}

it.each(["personal", "bcc"] as const)(
  "preserves another account's explicitly owned %s reminders when an old address is reused",
  async (delivery) => {
    const { admin, people, occurrences } = await reassignedAddressContext(delivery);
    const [other] = await queryAll<{ outbox_id: string }>(
      env.DB,
      "SELECT outbox_id FROM meeting_occurrence_reminders WHERE occurrence_id=? AND user_id=?",
      [occurrences[0].id, people[1].userId],
    );
    await anonymizeUser(env.DB, admin, people[0].userId);
    const remaining = (await reminders()).find((row) => row.id === other.outbox_id);
    expect(remaining).toBeDefined();
    if (delivery === "bcc") expect(JSON.parse(remaining!.payload_json).__bccRecipients).toEqual([people[1].email]);
    expect(
      await queryAll(env.DB, "SELECT 1 FROM meeting_occurrence_reminders WHERE user_id=?", [people[1].userId]),
    ).toHaveLength(1);
    expect(
      await queryAll(env.DB, "SELECT 1 FROM event_occurrence_rsvps WHERE user_id=?", [people[1].userId]),
    ).toHaveLength(1);
  },
);

it("does not block erasure or change a foreign account's in-flight BCC envelope after address reuse", async () => {
  const { admin, people, occurrences } = await reassignedAddressContext("bcc");
  await answer(occurrences[0].id, people[0].email, "declined");
  await run();
  const [receipt] = await queryAll<{ outbox_id: string }>(
    env.DB,
    "SELECT outbox_id FROM meeting_occurrence_reminders WHERE occurrence_id=? AND user_id=?",
    [occurrences[0].id, people[1].userId],
  );
  const row = (await reminders()).find((message) => message.id === receipt.outbox_id)!;
  await env.DB.prepare("UPDATE email_outbox SET status='sending' WHERE id=?").bind(row.id).run();
  await anonymizeUser(env.DB, admin, people[0].userId);
  expect((await reminders()).find((message) => message.id === row.id)).toMatchObject({
    status: "sending",
    payload_json: row.payload_json,
  });
});

it("erases directly linked guest reminders even when their former primary claim no longer proves the address", async () => {
  const { admin, guest, userId } = await guestAccount(false);
  await env.DB.prepare("UPDATE event_occurrence_guests SET user_id=? WHERE id=?").bind(userId, guest.id).run();
  await env.DB.prepare(`INSERT INTO user_emails(id,user_id,email,normalized_email,verified_at,created_at)
    VALUES(?,?,'proved-alias@other.test','proved-alias@other.test',?,?)`)
    .bind(crypto.randomUUID(), userId, at(0), at(0))
    .run();
  await anonymizeUser(env.DB, admin, userId);
  expect(await reminders()).toEqual([]);
  expect(await queryAll(env.DB, "SELECT 1 FROM meeting_occurrence_reminders")).toEqual([]);
});
