import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect } from "vitest";

const migration = "0061_meeting_invitations.sql";
describe("meeting invitation migration", () => {
  it("preserves delivered date invitations while excluding canceled and failed work", () => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const name of readdirSync("migrations")
        .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name < migration)
        .sort())
        db.exec(readFileSync(`migrations/${name}`, "utf8"));
      const now = "2026-12-30T00:00:00.000Z";
      db.prepare(
        "INSERT INTO users(id,email,normalized_email,active,created_at,updated_at) VALUES('person','delivered@example.test','delivered@example.test',1,?,?)",
      ).run(now, now);
      db.prepare(
        "INSERT INTO events(id,slug,name,timezone,registration_mode,settings_json,owner_group_id,created_at,updated_at) VALUES('meeting','migration-meeting','Migration meeting','UTC','invitation_only','{\"memberEligibility\":\"public\"}','20000000-0000-4000-8000-000000000003',?,?)",
      ).run(now, now);
      db.prepare(
        "INSERT INTO event_series(id,event_id,starts_at,recurrence_rule,timezone,duration_minutes,created_at,updated_at) VALUES('series','meeting',?,'FREQ=WEEKLY;COUNT=2','UTC',60,?,?)",
      ).run(now, now, now);
      for (const [index, status] of ["delivered", "cancelled", "failed"].entries()) {
        db.prepare(
          "INSERT INTO event_occurrences(id,series_id,starts_at,ends_at,status,created_at,updated_at) VALUES(?,'series',?,'2027-12-30T01:00:00.000Z','scheduled',?,?)",
        ).run(status, `2027-12-${27 + index}T00:00:00.000Z`, now, now);
        db.prepare(
          "INSERT INTO email_outbox(id,event_id,template_key,recipient_user_id,recipient_email,payload_json,message_type,provider,status,send_after,created_at,updated_at,idempotency_key) VALUES(?,'meeting','meeting-participant-invitation','person','delivered@example.test','{}','transactional','sendgrid',?,?,?,?,?)",
        ).run(`mail-${status}`, status, now, now, now, `meeting-participant-invitation:${status}:person:1`);
      }
      db.prepare(
        "INSERT INTO event_series_calendar_deliveries(series_id,recipient_email,user_id,recipient_name,revision,sequence,cancelled,sent_at) VALUES('series','delivered@example.test','person','',1,1,0,?)",
      ).run(now);
      const legacyPayload = JSON.stringify({
        joinUrl: "https://app.test/m/#token=m2.legacy",
        __calendarInvite: { method: "REQUEST", inlineContent: "BEGIN:VEVENT\r\nSEQUENCE:0\r\nEND:VEVENT" },
      });
      for (const [id, status, key] of [
        ["legacy-date", "queued", "meeting-participant-invitation:delivered:person:2"],
        ["legacy-date-malformed", "queued", "meeting-participant-invitation:delivered:person:3"],
        ["legacy-series", "retrying", "meeting-series-invitation:series:delivered@example.test:1"],
        ["legacy-update", "queued", "meeting-occurrence-updated:delivered:delivered@example.test:0"],
        ["legacy-cancel", "sending", "meeting-occurrence-cancelled:delivered:calendar-alias@example.test:0"],
      ]) {
        db.prepare(
          "INSERT INTO email_outbox(id,event_id,template_key,recipient_user_id,recipient_email,payload_json,message_type,provider,status,send_after,created_at,updated_at,idempotency_key) VALUES(?,'meeting',?,'person',?,?,'transactional','sendgrid',?,?,?,?,?)",
        ).run(
          id,
          id === "legacy-update"
            ? "meeting-occurrence-updated"
            : id === "legacy-cancel"
              ? "meeting-occurrence-cancelled"
              : id.startsWith("legacy-date")
                ? "meeting-participant-invitation"
                : "meeting-series-invitation",
          id === "legacy-cancel" ? "calendar-alias@example.test" : "delivered@example.test",
          id === "legacy-date-malformed" ? legacyPayload.replace("SEQUENCE:0", "SEQUENCE:garbage") : legacyPayload,
          status,
          now,
          now,
          now,
          key,
        );
      }
      db.prepare(
        "INSERT INTO users(id,email,normalized_email,active,created_at,updated_at) VALUES('orphan','orphan@example.test','orphan@example.test',1,?,?)",
      ).run(now, now);
      for (const [id, template, status, key] of [
        ["orphan-invite", "meeting-participant-invitation", "failed", "meeting-participant-invitation:failed:orphan:1"],
        [
          "orphan-update",
          "meeting-occurrence-updated",
          "queued",
          "meeting-occurrence-updated:failed:orphan@example.test:0",
        ],
      ])
        db.prepare(
          "INSERT INTO email_outbox(id,event_id,template_key,recipient_user_id,recipient_email,payload_json,message_type,provider,status,send_after,created_at,updated_at,idempotency_key) VALUES(?,'meeting',?,'orphan','orphan@example.test',?,'transactional','sendgrid',?,?,?,?,?)",
        ).run(id, template, legacyPayload, status, now, now, now, key);
      db.exec(readFileSync(`migrations/${migration}`, "utf8"));
      expect(
        db
          .prepare(`SELECT id,json_extract(payload_json,'$.__currentRecipient.userId') AS user_id,
          json_extract(payload_json,'$.__currentRecipient.email') AS email FROM email_outbox
          WHERE id IN ('legacy-date','legacy-series','legacy-update','legacy-cancel') ORDER BY id`)
          .all(),
      ).toEqual([
        { id: "legacy-cancel", user_id: "person", email: "calendar-alias@example.test" },
        { id: "legacy-date", user_id: "person", email: "delivered@example.test" },
        { id: "legacy-series", user_id: "person", email: "delivered@example.test" },
        { id: "legacy-update", user_id: "person", email: "delivered@example.test" },
      ]);
      expect(db.prepare("SELECT status FROM email_outbox WHERE id='orphan-update'").get()).toEqual({
        status: "cancelled",
      });
      expect(db.prepare("SELECT occurrence_id FROM meeting_invitations ORDER BY occurrence_id").all()).toEqual([
        { occurrence_id: "delivered" },
      ]);
      expect(
        db
          .prepare("SELECT occurrence_id FROM current_event_occurrence_subject_eligibility WHERE user_id='person'")
          .all(),
      ).toEqual([{ occurrence_id: "delivered" }]);
      expect(() =>
        db.prepare("SELECT occurrence_id,recipient_email FROM meeting_occurrence_invitations LIMIT 1").all(),
      ).not.toThrow();
      expect(
        db
          .prepare(
            "SELECT json_extract(payload_json,'$.__meetingLocator.token') AS token FROM email_outbox WHERE id IN ('legacy-date','legacy-series') ORDER BY id",
          )
          .all(),
      ).toEqual([{ token: "m2.legacy" }, { token: "m2.legacy" }]);
      expect(
        db
          .prepare(
            "SELECT json_extract(payload_json,'$.__meetingCalendarDelivery.sequence') AS sequence FROM email_outbox WHERE id='legacy-series'",
          )
          .get(),
      ).toEqual({ sequence: 1 });
      const guardedNotice = () =>
        db
          .prepare(`SELECT state.deliverable FROM email_outbox mail
        JOIN email_delivery_guard_states state ON state.id=json_extract(mail.payload_json,'$.__deliveryGuard.id')
        AND state.version=json_extract(mail.payload_json,'$.__deliveryGuard.version') WHERE mail.id='legacy-update'`)
          .get();
      expect(guardedNotice()).toEqual({ deliverable: 1 });
      const dateScheduleGuard = () =>
        db
          .prepare(`SELECT state.deliverable FROM email_outbox mail,json_each(json_extract(mail.payload_json,'$.__deliveryGuards')) guard
        JOIN email_delivery_guard_states state ON state.id=json_extract(guard.value,'$.id') AND state.version=json_extract(guard.value,'$.version')
        WHERE mail.id='legacy-date'`)
          .get();
      expect(dateScheduleGuard()).toEqual({ deliverable: 1 });
      expect(
        db
          .prepare(`SELECT state.deliverable FROM email_outbox mail,json_each(json_extract(mail.payload_json,'$.__deliveryGuards')) guard
        JOIN email_delivery_guard_states state ON state.id=json_extract(guard.value,'$.id') AND state.version=json_extract(guard.value,'$.version')
        WHERE mail.id='legacy-date-malformed'`)
          .get(),
      ).toBeUndefined();
      db.prepare("UPDATE meeting_invitations SET version=version+1,revoked_at=? WHERE user_id='person'").run(now);
      expect(guardedNotice()).toBeUndefined();
      db.exec("UPDATE meeting_invitations SET version=version-1,revoked_at=NULL");
      db.exec("UPDATE event_occurrences SET calendar_sequence=calendar_sequence+1 WHERE id='delivered'");
      expect(dateScheduleGuard()).toBeUndefined();
      expect(
        db
          .prepare(`SELECT state.deliverable FROM email_outbox mail,json_each(json_extract(mail.payload_json,'$.__deliveryGuards')) guard
        JOIN email_delivery_guard_states state ON state.id=json_extract(guard.value,'$.id') AND state.version=json_extract(guard.value,'$.version')
        WHERE mail.id='legacy-update'`)
          .get(),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
