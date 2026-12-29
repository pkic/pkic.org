-- One durable reminder obligation per occurrence and address. The outbox owns delivery and retries.
CREATE TABLE meeting_occurrence_reminders (
  occurrence_id TEXT NOT NULL REFERENCES event_occurrences(id) ON DELETE CASCADE,
  recipient_email TEXT NOT NULL,
  -- Keep the deduplication receipt after the outbox's retention period.
  outbox_id TEXT NOT NULL,
  user_id TEXT REFERENCES users(id),
  guest_id TEXT REFERENCES event_occurrence_guests(id),
  guest_invitation_version INTEGER,
  starts_at TEXT NOT NULL,
  reminder_minutes INTEGER NOT NULL,
  delivery TEXT NOT NULL,
  PRIMARY KEY (occurrence_id, recipient_email)
);
CREATE INDEX idx_meeting_occurrence_reminders_outbox ON meeting_occurrence_reminders(outbox_id);
CREATE INDEX idx_meeting_occurrence_reminders_user ON meeting_occurrence_reminders(user_id,outbox_id) WHERE user_id IS NOT NULL;

-- Match the TEXT affinity of both subject columns across UNION branches so SQLite
-- can push recipient predicates into the canonical eligibility view instead of
-- materializing every active account for every scheduled occurrence. Policy is unchanged.
DROP VIEW current_event_occurrence_subject_eligibility;
CREATE VIEW current_event_occurrence_subject_eligibility AS
SELECT occurrence.id AS occurrence_id, event.id AS event_id,
       active_user.id AS user_id, CAST(NULL AS TEXT) AS guest_id
  FROM event_occurrences occurrence
  JOIN event_series series ON series.id = occurrence.series_id AND series.active = 1
  JOIN events event ON event.id = series.event_id
  JOIN groups owner_group ON owner_group.id = event.owner_group_id AND owner_group.active = 1
  JOIN users active_user ON active_user.active = 1
 WHERE occurrence.status = 'scheduled'
   AND (
     COALESCE(json_extract(event.settings_json, '$.memberEligibility'), 'owner_group') = 'public'
     OR EXISTS (
       SELECT 1 FROM group_memberships membership
        JOIN groups membership_group ON membership_group.id = membership.group_id AND membership_group.active = 1
        WHERE membership.user_id = active_user.id
          AND membership.left_at IS NULL
          AND (
            membership.group_id = event.owner_group_id
            OR (
              json_extract(event.settings_json, '$.memberEligibility') = 'shared_groups'
              AND EXISTS (
                SELECT 1 FROM event_group_grants grant_row
                 WHERE grant_row.event_id = event.id
                   AND grant_row.group_id = membership.group_id
                   AND grant_row.capability = 'attend'
              )
            )
          )
     )
   )
   AND (
     event.registration_mode NOT IN ('required', 'public')
     OR EXISTS (
       SELECT 1 FROM registrations registration
        WHERE registration.event_id = event.id
          AND registration.user_id = active_user.id
          AND registration.status = 'registered'
     )
   )
UNION ALL
SELECT occurrence.id AS occurrence_id, event.id AS event_id,
       CAST(NULL AS TEXT) AS user_id, guest.id AS guest_id
  FROM event_occurrences occurrence
  JOIN event_series series ON series.id = occurrence.series_id AND series.active = 1
  JOIN events event ON event.id = series.event_id
  JOIN groups owner_group ON owner_group.id = event.owner_group_id AND owner_group.active = 1
  JOIN event_occurrence_guests guest
    ON guest.series_id = occurrence.series_id
   AND (guest.occurrence_id IS NULL OR guest.occurrence_id = occurrence.id)
 WHERE occurrence.status = 'scheduled'
   AND guest.revoked_at IS NULL
   AND unixepoch(guest.expires_at) > unixepoch()
   AND unixepoch(
         CASE WHEN guest.occurrence_id IS NULL THEN event.starts_at ELSE occurrence.starts_at END
       ) IS NOT NULL
   AND unixepoch(
         CASE WHEN guest.occurrence_id IS NULL THEN event.ends_at ELSE occurrence.ends_at END
       ) > unixepoch(
         CASE WHEN guest.occurrence_id IS NULL THEN event.starts_at ELSE occurrence.starts_at END
       )
   AND unixepoch(
         CASE WHEN guest.occurrence_id IS NULL THEN event.ends_at ELSE occurrence.ends_at END
       ) > unixepoch()
   AND COALESCE(json_extract(event.settings_json, '$.guestPolicy'), 'none')
       IN ('occurrence_invitation', 'public_registration', 'invitation_only');

-- Calendar replies to one occurrence override the reply to its recurring master.
-- Only a live invited participant or an unrevoked guest can receive a reminder.
CREATE INDEX idx_meeting_participant_invitation_occurrence
 ON email_outbox(substr(idempotency_key,32,36),recipient_email)
 WHERE template_key='meeting-participant-invitation';
DROP VIEW meeting_occurrence_invitations;
CREATE VIEW meeting_occurrence_invitations AS
 SELECT occurrence.id AS occurrence_id,delivery.user_id,delivery.recipient_email,delivery.recipient_name,delivery.sent_at
 FROM event_occurrences occurrence JOIN event_series_calendar_deliveries delivery ON delivery.series_id=occurrence.series_id
 WHERE delivery.cancelled=0
 UNION ALL
 SELECT occurrence.id,invited.recipient_user_id,invited.recipient_email,
   COALESCE(json_extract(invited.payload_json,'$.recipientName'),invited.recipient_email),invited.created_at
 FROM event_occurrences occurrence JOIN email_outbox invited
   ON substr(invited.idempotency_key,32,36)=occurrence.id AND invited.template_key='meeting-participant-invitation';

CREATE VIEW meeting_reminder_recipients AS
 WITH invited AS (
  SELECT invitation.occurrence_id, invitation.recipient_email, invitation.user_id, NULL AS guest_id
  FROM meeting_occurrence_invitations invitation
  JOIN event_occurrences occurrence ON occurrence.id=invitation.occurrence_id
  JOIN users person ON person.id=invitation.user_id AND person.active=1
    AND person.pii_redacted_at IS NULL AND person.merged_into_user_id IS NULL
  WHERE occurrence.status='scheduled' AND occurrence.starts_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
    AND occurrence.starts_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 day')
    AND EXISTS (SELECT 1 FROM current_event_occurrence_subject_eligibility eligibility
      WHERE eligibility.occurrence_id=occurrence.id AND eligibility.user_id=invitation.user_id)
    AND (person.normalized_email=invitation.recipient_email OR EXISTS (
    SELECT 1 FROM user_emails address WHERE address.user_id=person.id
      AND address.normalized_email=invitation.recipient_email AND address.verified_at IS NOT NULL))
  UNION ALL
  SELECT occurrence.id, guest.normalized_email, NULL, guest.id
  FROM event_occurrences occurrence JOIN event_occurrence_guests guest
    ON guest.series_id=occurrence.series_id AND (guest.occurrence_id=occurrence.id OR guest.occurrence_id IS NULL)
  WHERE occurrence.status='scheduled' AND occurrence.starts_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
    AND occurrence.starts_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 day')
    AND EXISTS (SELECT 1 FROM current_event_occurrence_subject_eligibility eligibility
      WHERE eligibility.occurrence_id=occurrence.id AND eligibility.guest_id=guest.id)
 ), recipients AS (
  SELECT occurrence_id, recipient_email, MIN(user_id) AS user_id,
    CASE WHEN MIN(user_id) IS NULL THEN MIN(guest_id) ELSE NULL END AS guest_id
  FROM invited GROUP BY occurrence_id, recipient_email
 )
 SELECT occurrence.id AS occurrence_id, invited.recipient_email, invited.user_id,
   invited.guest_id, guest.invitation_version AS guest_invitation_version,
   series.id AS series_id, series.event_id,
   occurrence.starts_at, event.name AS event_name, series.timezone,
   COALESCE(json_extract(event.settings_json,'$.meetingReminderPolicy.minutesBefore'),15) AS reminder_minutes,
   COALESCE(json_extract(event.settings_json,'$.meetingReminderPolicy.delivery'),'personal') AS delivery
 FROM recipients invited JOIN event_occurrences occurrence ON occurrence.id=invited.occurrence_id
 JOIN event_series series ON series.id=occurrence.series_id
 JOIN events event ON event.id=series.event_id
 LEFT JOIN event_occurrence_guests guest ON guest.id=invited.guest_id
 LEFT JOIN event_occurrence_rsvps rsvp ON rsvp.occurrence_id=occurrence.id AND rsvp.attendee_email=invited.recipient_email
 LEFT JOIN event_series_rsvps master ON master.series_id=series.id AND master.attendee_email=invited.recipient_email
 WHERE series.active=1 AND occurrence.status='scheduled'
   AND occurrence.starts_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
   AND COALESCE(rsvp.response_status,master.response_status)='accepted'
   AND COALESCE(json_extract(event.settings_json,'$.meetingReminderPolicy.enabled'),1)=1;

CREATE INDEX idx_meeting_reminder_outbox_due ON email_outbox(status,created_at,id)
 WHERE template_key='meeting-starting-soon';
CREATE VIEW meeting_reminder_delivery_guards AS
 SELECT outbox.id, 0 AS version,
  CASE WHEN (SELECT COUNT(*) FROM meeting_occurrence_reminders receipt WHERE receipt.outbox_id=outbox.id)
    = CASE WHEN json_type(outbox.payload_json,'$.__bccRecipients')='array'
      THEN json_array_length(outbox.payload_json,'$.__bccRecipients') ELSE 1 END
    AND NOT EXISTS (
    SELECT 1 FROM meeting_occurrence_reminders reminder
    LEFT JOIN meeting_reminder_recipients eligible
      ON eligible.occurrence_id=reminder.occurrence_id AND eligible.recipient_email=reminder.recipient_email
    WHERE reminder.outbox_id=outbox.id AND (
      eligible.occurrence_id IS NULL OR eligible.user_id IS NOT reminder.user_id
      OR eligible.guest_id IS NOT reminder.guest_id OR eligible.starts_at<>reminder.starts_at
      OR eligible.guest_invitation_version IS NOT reminder.guest_invitation_version
      OR eligible.reminder_minutes<>reminder.reminder_minutes OR eligible.delivery<>reminder.delivery
      OR eligible.starts_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || reminder.reminder_minutes || ' minutes')
    )
  ) THEN 1 ELSE 0 END AS deliverable
 FROM email_outbox outbox
 WHERE outbox.template_key='meeting-starting-soon' AND outbox.status IN ('queued','retrying','sending')
   AND EXISTS (SELECT 1 FROM meeting_occurrence_reminders reminder WHERE reminder.outbox_id=outbox.id);


DROP VIEW email_delivery_guard_states;
CREATE VIEW email_delivery_guard_states AS
 SELECT reminder.id,reminder.sequence AS version,
 CASE WHEN reminder.status='queued' AND reminder.due_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now') AND reminder.start_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
 AND person.active=1 AND person.email=reminder.recipient_email AND preference.reminder_enabled=1 AND preference.reminder_minutes=reminder.reminder_minutes
 AND participation.status='reserved' AND entry.sequence=reminder.sequence AND entry.status='confirmed'
 AND json_extract(occurrence.value,'$.startAt')=reminder.start_at
 AND registration.status='registered'
 AND EXISTS (
   SELECT 1 FROM registration_day_attendance attendance
   JOIN event_days day ON day.id=attendance.event_day_id
   WHERE attendance.registration_id=registration.id AND day.event_id=registration.event_id
     AND day.day_date=reminder.day_date
     AND COALESCE((
       SELECT CASE WHEN json_valid(option.value) THEN json_extract(option.value,'$.accessMode') END
       FROM json_each(CASE WHEN json_valid(day.attendance_options_json) THEN day.attendance_options_json ELSE '[]' END) option
       WHERE CASE WHEN json_valid(option.value) THEN json_extract(option.value,'$.value') END=attendance.attendance_type
       LIMIT 1
     ), CASE attendance.attendance_type WHEN 'in_person' THEN 'physical' WHEN 'virtual' THEN 'remote' ELSE 'none' END)=participation.attendance_mode
     AND NOT EXISTS (
       SELECT 1 FROM event_day_waitlist_entries waiting
       WHERE waiting.registration_id=attendance.registration_id AND waiting.event_day_id=attendance.event_day_id
         AND waiting.status IN ('waiting','offered','expired')
     )
 )
 THEN 1 ELSE 0 END AS deliverable
 FROM agenda_session_reminders reminder
 JOIN users person ON person.id=reminder.user_id
 JOIN agenda_calendar_preferences preference ON preference.event_id=reminder.event_id AND preference.user_id=reminder.user_id
 LEFT JOIN agenda_session_participations participation ON participation.occurrence_id=reminder.occurrence_id AND participation.user_id=reminder.user_id
 LEFT JOIN agenda_calendar_entries entry ON entry.event_id=reminder.event_id AND entry.occurrence_id=reminder.occurrence_id AND entry.user_id=reminder.user_id
 LEFT JOIN registrations registration ON registration.event_id=reminder.event_id AND registration.user_id=reminder.user_id
 LEFT JOIN event_agenda_state state ON state.event_id=reminder.event_id
 LEFT JOIN event_agenda_publications publication ON publication.event_id=state.event_id AND publication.revision=state.published_revision
 LEFT JOIN json_each(publication.snapshot_json,'$.occurrences') occurrence ON json_extract(occurrence.value,'$.id')=reminder.occurrence_id
 UNION ALL SELECT invitation.id,0 AS version,CASE WHEN invitation.revoked_at IS NULL AND person.active=1 THEN 1 ELSE 0 END AS deliverable
 FROM agenda_session_invitations invitation JOIN users person ON person.id=invitation.user_id
 UNION ALL SELECT id,version,deliverable FROM meeting_reminder_delivery_guards;

UPDATE email_template_versions
SET subject_template = 'Starting soon: {{eventName}}',
    body = 'Hello,

**{{eventName}}** starts at {{startsAt}}.

[Join the meeting]({{joinUrl}})

Sign in to join. This reminder is only for people who accepted this meeting.

{{> sponsors_block}}',
    content_type = 'markdown',
    r2_object_key = NULL,
    checksum_sha256 = 'c84f21bdd410bef0c53b113b1d24a7f7c753dc1175be9593ab75576fc3e8b0d1'
WHERE template_key = 'meeting-starting-soon'
  AND version = 1
  AND status = 'active'
  AND created_by_user_id IS NULL
  AND checksum_sha256 = '';


INSERT INTO email_template_versions (
  id, template_key, version, subject_template, body, content_type, r2_object_key,
  checksum_sha256, status, created_by_user_id, created_at
)
SELECT
  '98bd8caa-dfa5-47c6-8044-9a447d38e3ff',
  'meeting-starting-soon',
  COALESCE((SELECT MAX(version) FROM email_template_versions WHERE template_key = 'meeting-starting-soon'), 0) + 1,
  'Starting soon: {{eventName}}',
  'Hello,

**{{eventName}}** starts at {{startsAt}}.

[Join the meeting]({{joinUrl}})

Sign in to join. This reminder is only for people who accepted this meeting.

{{> sponsors_block}}',
  'markdown',
  NULL,
  'c84f21bdd410bef0c53b113b1d24a7f7c753dc1175be9593ab75576fc3e8b0d1',
  'active',
  (SELECT id FROM users WHERE normalized_email = '' LIMIT 1),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE NOT EXISTS (
  SELECT 1
  FROM email_template_versions
  WHERE template_key = 'meeting-starting-soon'
    AND status = 'active'
);
