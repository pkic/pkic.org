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
      for (const [index, status] of [
        "delivered",
        "cancelled",
        "failed",
        "delivery_unknown",
        "bounced",
        "sent",
      ].entries()) {
        db.prepare(
          "INSERT INTO event_occurrences(id,series_id,starts_at,ends_at,status,created_at,updated_at) VALUES(?,'series',?,?,'scheduled',?,?)",
        ).run(status, `2027-12-${24 + index}T00:00:00.000Z`, `2027-12-${24 + index}T01:00:00.000Z`, now, now);
        db.prepare(
          "INSERT INTO email_outbox(id,event_id,template_key,recipient_user_id,recipient_email,payload_json,message_type,provider,status,send_after,created_at,updated_at,idempotency_key) VALUES(?,'meeting','meeting-participant-invitation','person','delivered@example.test','{}','transactional','sendgrid',?,?,?,?,?)",
        ).run(`mail-${status}`, status, now, now, now, `meeting-participant-invitation:${status}:person:1`);
      }
      db.prepare(
        "INSERT INTO event_series_calendar_deliveries(series_id,recipient_email,user_id,recipient_name,revision,sequence,cancelled,sent_at) VALUES('series','delivered@example.test','person','',1,1,0,?)",
      ).run(now);
      db.prepare(
        "INSERT INTO event_series_calendar_deliveries(series_id,recipient_email,user_id,recipient_name,revision,sequence,cancelled,sent_at) VALUES('series','old-calendar@example.test','person','',1,2,1,?)",
      ).run(now);
      const legacyPayload = JSON.stringify({
        joinUrl: "https://app.test/m/#token=m2.legacy",
        __calendarInvite: { method: "REQUEST", inlineContent: "BEGIN:VEVENT\r\nSEQUENCE:0\r\nEND:VEVENT" },
      });
      for (const [id, status, key] of [
        ["legacy-date", "queued", "meeting-participant-invitation:delivered:person:2"],
        ["legacy-date-malformed", "queued", "meeting-participant-invitation:delivered:person:3"],
        ["legacy-series", "retrying", "meeting-series-invitation:series:delivered@example.test:1"],
        ["legacy-series-cancel", "queued", "meeting-series-invitation:series:old-calendar@example.test:2"],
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
          id === "legacy-cancel"
            ? "calendar-alias@example.test"
            : id === "legacy-series-cancel"
              ? "old-calendar@example.test"
              : "delivered@example.test",
          id === "legacy-date-malformed"
            ? legacyPayload.replace("SEQUENCE:0", "SEQUENCE:garbage")
            : id === "legacy-series-cancel"
              ? legacyPayload.replace('"method":"REQUEST"', '"method":"CANCEL"')
              : legacyPayload,
          status,
          now,
          now,
          now,
          key,
        );
      }
      for (const [id, template, payload] of [
        ["terminal-update", "meeting-occurrence-updated", "{}"],
        ["terminal-cancel", "meeting-occurrence-cancelled", "{}"],
        ["terminal-series", "meeting-series-invitation", "{}"],
        [
          "modern-failed",
          "meeting-participant-invitation",
          JSON.stringify({ __meetingLinkFingerprint: { userId: "person", secretHash: "current", keyHash: "current" } }),
        ],
      ])
        db.prepare(
          "INSERT INTO email_outbox(id,event_id,template_key,recipient_user_id,recipient_email,payload_json,message_type,provider,status,send_after,created_at,updated_at,idempotency_key,processing_token,lease_expires_at) VALUES(?,'meeting',?,'person','delivered@example.test',?,'transactional','sendgrid','failed',?,?,?,?, 'old-lease',?)",
        ).run(id, template, payload, now, now, now, id, now);
      db.prepare(
        "INSERT INTO email_outbox(id,event_id,template_key,recipient_email,payload_json,message_type,provider,status,send_after,created_at,updated_at) VALUES('guest-terminal','meeting','meeting-occurrence-cancelled','guest@example.test','{}','transactional','sendgrid','failed',?,?,?)",
      ).run(now, now, now);
      db.prepare(
        "INSERT INTO email_outbox(id,event_id,template_key,recipient_email,payload_json,message_type,provider,status,send_after,created_at,updated_at) VALUES('guest-pending','meeting','meeting-occurrence-cancelled','guest@example.test','{}','transactional','sendgrid','queued',?,?,?)",
      ).run(now, now, now);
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
      expect
        .soft(db.prepare("SELECT status FROM email_outbox WHERE id='guest-pending'").get())
        .toEqual({ status: "queued" });
      expect(
        db
          .prepare(`SELECT id,status,json_type(payload_json,'$.__meetingHistoricalDelivery') AS evidence
        FROM email_outbox WHERE id IN ('mail-sent','mail-delivered','mail-delivery_unknown','mail-bounced','mail-failed','mail-cancelled','guest-terminal','modern-failed') ORDER BY id`)
          .all(),
      ).toEqual([
        { id: "guest-terminal", status: "failed", evidence: null },
        { id: "mail-bounced", status: "cancelled", evidence: "true" },
        { id: "mail-cancelled", status: "cancelled", evidence: "false" },
        { id: "mail-delivered", status: "delivered", evidence: "true" },
        { id: "mail-delivery_unknown", status: "cancelled", evidence: "true" },
        { id: "mail-failed", status: "cancelled", evidence: "false" },
        { id: "mail-sent", status: "sent", evidence: "true" },
        { id: "modern-failed", status: "failed", evidence: null },
      ]);
      expect(
        db
          .prepare(`SELECT id,status,last_error,processing_token,lease_expires_at FROM email_outbox
          WHERE id IN ('mail-failed','mail-delivery_unknown','mail-bounced','terminal-update','terminal-cancel','terminal-series') ORDER BY id`)
          .all(),
      ).toEqual(
        [
          "mail-bounced",
          "mail-delivery_unknown",
          "mail-failed",
          "terminal-cancel",
          "terminal-series",
          "terminal-update",
        ].map((id) => ({
          id,
          status: "cancelled",
          last_error: "Historical meeting delivery requires a fresh invitation",
          processing_token: null,
          lease_expires_at: null,
        })),
      );
      expect(db.prepare("SELECT status FROM email_outbox WHERE id='modern-failed'").get()).toEqual({
        status: "failed",
      });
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
        { occurrence_id: "bounced" },
        { occurrence_id: "delivered" },
        { occurrence_id: "delivery_unknown" },
        { occurrence_id: "sent" },
      ]);
      expect(
        db
          .prepare(
            "SELECT occurrence_id FROM current_event_occurrence_subject_eligibility WHERE user_id='person' ORDER BY occurrence_id",
          )
          .all(),
      ).toEqual([
        { occurrence_id: "bounced" },
        { occurrence_id: "delivered" },
        { occurrence_id: "delivery_unknown" },
        { occurrence_id: "sent" },
      ]);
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
      const seriesScheduleGuard = () =>
        db
          .prepare(`SELECT state.deliverable FROM email_outbox mail,json_each(json_extract(mail.payload_json,'$.__deliveryGuards')) guard
        JOIN email_delivery_guard_states state ON state.id=json_extract(guard.value,'$.id') AND state.version=json_extract(guard.value,'$.version') WHERE mail.id='legacy-series'`)
          .get();
      expect.soft(seriesScheduleGuard()).toEqual({ deliverable: 1 });
      expect
        .soft(
          db
            .prepare(
              "SELECT json_extract(payload_json,'$.__deliveryGuards') AS guards FROM email_outbox WHERE id='legacy-series-cancel'",
            )
            .get(),
        )
        .toEqual({ guards: null });
      db.exec("UPDATE event_series SET calendar_revision=calendar_revision+1 WHERE id='series'");
      expect(seriesScheduleGuard()).toBeUndefined();
      expect(
        db
          .prepare(`SELECT delivery.cancelled FROM email_outbox mail
          JOIN event_series_calendar_deliveries delivery
          ON delivery.series_id=json_extract(mail.payload_json,'$.__meetingCalendarDelivery.seriesId')
          AND delivery.recipient_email=json_extract(mail.payload_json,'$.__meetingCalendarDelivery.email')
          AND delivery.sequence=json_extract(mail.payload_json,'$.__meetingCalendarDelivery.sequence')
          AND delivery.cancelled=json_extract(mail.payload_json,'$.__meetingCalendarDelivery.cancelled')
          WHERE mail.id='legacy-series-cancel'`)
          .get(),
      ).toEqual({ cancelled: 1 });
      db.exec("UPDATE event_series SET calendar_revision=calendar_revision-1 WHERE id='series'");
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
      db.exec(
        "UPDATE event_occurrences SET status='cancelled',starts_at='1999-12-31T23:00:00.000Z',ends_at='2000-01-01T00:00:00.000Z' WHERE id='delivered'",
      );
      const endedCancellationGuard = () =>
        db.prepare("SELECT deliverable FROM email_delivery_guard_states WHERE id='delivered' AND version=3").get();
      expect.soft(endedCancellationGuard()).toEqual({ deliverable: 1 });
      expect(
        db.prepare("SELECT deliverable FROM email_delivery_guard_states WHERE id='delivered' AND version=2").get(),
      ).toBeUndefined();
      db.exec("UPDATE event_occurrences SET status='scheduled' WHERE id='delivered'");
      expect(endedCancellationGuard()).toBeUndefined();
      expect(
        db.prepare("SELECT deliverable FROM email_delivery_guard_states WHERE id='delivered' AND version=2").get(),
      ).toEqual({ deliverable: 0 });
    } finally {
      db.close();
    }
  });
});
