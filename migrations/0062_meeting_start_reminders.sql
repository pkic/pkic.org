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

-- Address-based erasure must not scan every guest or historical calendar reply.
CREATE INDEX idx_meeting_reminder_recipient_address ON meeting_occurrence_reminders(lower(recipient_email));
CREATE INDEX idx_meeting_guest_user ON event_occurrence_guests(user_id);
CREATE INDEX idx_meeting_guest_address ON event_occurrence_guests(normalized_email);
CREATE INDEX idx_meeting_occurrence_rsvp_user ON event_occurrence_rsvps(user_id);
CREATE INDEX idx_meeting_occurrence_rsvp_address ON event_occurrence_rsvps(lower(attendee_email));
CREATE INDEX idx_meeting_series_rsvp_address ON event_series_rsvps(lower(attendee_email));

-- Keep the canonical invitation policy; consistent TEXT affinity lets SQLite push
-- indexed subject predicates through both UNION branches instead of expanding all users.
DROP VIEW event_occurrence_subject_candidates;
CREATE VIEW event_occurrence_subject_candidates AS
SELECT occurrence.id AS occurrence_id, event.id AS event_id,
       active_user.id AS user_id, CAST(NULL AS TEXT) AS guest_id
  FROM event_occurrences occurrence
  JOIN event_series series ON series.id = occurrence.series_id AND series.active = 1
  JOIN events event ON event.id = series.event_id
  JOIN groups owner_group ON owner_group.id = event.owner_group_id AND owner_group.active = 1
  JOIN users active_user ON active_user.active = 1
   AND active_user.pii_redacted_at IS NULL AND active_user.merged_into_user_id IS NULL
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

-- Compose the explicit invitation/access policy introduced by migration 0061.
CREATE VIEW meeting_reminder_recipients AS
 WITH invited AS (
  SELECT invitation.occurrence_id, lower(invitation.recipient_email) AS recipient_email, invitation.user_id, CAST(NULL AS TEXT) AS guest_id
  FROM meeting_occurrence_invitations invitation
  JOIN event_occurrences occurrence ON occurrence.id=invitation.occurrence_id
  JOIN users person ON person.id=invitation.user_id AND person.active=1
    AND person.pii_redacted_at IS NULL AND person.merged_into_user_id IS NULL
  WHERE occurrence.status='scheduled' AND occurrence.starts_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
    AND occurrence.starts_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 day')
    AND EXISTS (SELECT 1 FROM current_event_occurrence_subject_eligibility eligibility
      WHERE eligibility.occurrence_id=occurrence.id AND eligibility.user_id=invitation.user_id)
  UNION ALL
  SELECT occurrence.id, guest.normalized_email, CAST(NULL AS TEXT), guest.id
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


-- Infrastructure checks account delivery addresses through the canonical runtime SQL policy.
CREATE VIEW email_delivery_guard_recipients AS
 SELECT outbox_id AS guard_id,user_id,recipient_email FROM meeting_occurrence_reminders WHERE user_id IS NOT NULL;

DROP VIEW email_delivery_guard_states;
CREATE VIEW meeting_invitation_delivery_guard_states AS
 SELECT id,version,deliverable FROM agenda_email_delivery_guard_states
 UNION ALL SELECT invitation.id, invitation.version*2 AS version,
 CASE WHEN invitation.revoked_at IS NULL AND EXISTS (
 SELECT 1 FROM current_event_occurrence_subject_eligibility eligible
 JOIN event_occurrences occurrence ON occurrence.id=eligible.occurrence_id
 WHERE occurrence.series_id=invitation.series_id AND eligible.user_id=invitation.user_id
 AND (invitation.occurrence_id IS NULL OR occurrence.id=invitation.occurrence_id)
 AND occurrence.ends_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
 ) THEN 1 ELSE 0 END AS deliverable FROM meeting_invitations invitation
 UNION ALL SELECT invitation.id,invitation.version*2+1,
 CASE WHEN (invitation.revoked_at IS NOT NULL OR EXISTS(SELECT 1 FROM event_occurrences occurrence WHERE occurrence.id=invitation.occurrence_id AND occurrence.status='cancelled') OR NOT EXISTS(SELECT 1 FROM current_meeting_calendar_recipients eligible WHERE eligible.series_id=invitation.series_id AND eligible.user_id=invitation.user_id)) AND person.active=1 AND person.pii_redacted_at IS NULL AND person.merged_into_user_id IS NULL THEN 1 ELSE 0 END
 FROM meeting_invitations invitation JOIN users person ON person.id=invitation.user_id
 UNION ALL SELECT occurrence.id,occurrence.calendar_sequence*2+CASE WHEN occurrence.status='cancelled' THEN 1 ELSE 0 END,
 CASE WHEN occurrence.status='cancelled' OR occurrence.ends_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') THEN 1 ELSE 0 END FROM event_occurrences occurrence
 UNION ALL SELECT series.id,series.calendar_revision*2+CASE WHEN series.active=0 THEN 1 ELSE 0 END,1 FROM event_series series;
CREATE VIEW email_delivery_guard_states AS
 SELECT id,version,deliverable FROM meeting_invitation_delivery_guard_states
 UNION ALL SELECT id,version,deliverable FROM meeting_reminder_delivery_guards;

UPDATE email_template_versions
SET subject_template = 'Starting soon: {{eventName}}',
    body = 'Hello,

**{{eventName}}** starts at {{startsAt}}.

[Join the meeting]({{joinUrl}})

Use your meeting link to join. You may need to sign in or verify your email. This reminder is only for people who accepted this meeting.

{{> sponsors_block}}',
    content_type = 'markdown',
    r2_object_key = NULL,
    checksum_sha256 = '575cb6147872d7ed532ec5e2d16b944af20fda8b0f0d57950d652dcb4ab8d513'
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

Use your meeting link to join. You may need to sign in or verify your email. This reminder is only for people who accepted this meeting.

{{> sponsors_block}}',
  'markdown',
  NULL,
  '575cb6147872d7ed532ec5e2d16b944af20fda8b0f0d57950d652dcb4ab8d513',
  'active',
  (SELECT id FROM users WHERE normalized_email = '' LIMIT 1),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE NOT EXISTS (
  SELECT 1
  FROM email_template_versions
  WHERE template_key = 'meeting-starting-soon'
    AND status = 'active'
);
