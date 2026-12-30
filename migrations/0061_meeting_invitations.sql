-- Cutover prerequisite: quiesce all old meeting email writers and delivery workers,
-- including group sends, occurrence edits/cancellations, automatic invitations,
-- and outbox drains. Drain their in-flight requests before applying this migration.
-- Keep these paths paused until the new Worker is active. Old code cannot create
-- grants/guards after the one-time backfill or safely deliver pre-migration payloads.
-- Coordinate this separately for preview and production; deployments do not apply
-- migrations. Never resume these paths on an old Worker after applying this file.
-- Explicit invitations own access; email history remains delivery evidence only.
CREATE TABLE meeting_invitations (
 id TEXT PRIMARY KEY NOT NULL,
 series_id TEXT NOT NULL REFERENCES event_series(id) ON DELETE CASCADE,
 occurrence_id TEXT REFERENCES event_occurrences(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 version INTEGER NOT NULL DEFAULT 1,
 revoked_at TEXT,
 sent_at TEXT NOT NULL
);
CREATE UNIQUE INDEX meeting_invitations_date_person ON meeting_invitations(occurrence_id,user_id) WHERE occurrence_id IS NOT NULL;
CREATE UNIQUE INDEX meeting_invitations_series_person ON meeting_invitations(series_id,user_id) WHERE occurrence_id IS NULL;
CREATE INDEX meeting_invitations_person_scope ON meeting_invitations(user_id,series_id,occurrence_id);
-- Preserve actual earlier date invitations. Failed/canceled work never grants access.
INSERT INTO meeting_invitations(id,series_id,occurrence_id,user_id,sent_at)
 SELECT lower(hex(randomblob(16))), occurrence.series_id, occurrence.id, mail.recipient_user_id, MAX(mail.created_at)
 FROM email_outbox mail JOIN event_occurrences occurrence
 ON instr(mail.idempotency_key,'meeting-participant-invitation:' || occurrence.id || ':')=1
 JOIN users person ON person.id=mail.recipient_user_id
 WHERE mail.status IN ('queued','sending','sent','delivered','retrying','delivery_unknown','bounced') AND person.active=1
 AND person.pii_redacted_at IS NULL AND person.merged_into_user_id IS NULL
 GROUP BY occurrence.id,mail.recipient_user_id;
CREATE VIEW event_occurrence_subject_candidates AS
SELECT occurrence.id AS occurrence_id, event.id AS event_id,
       active_user.id AS user_id, NULL AS guest_id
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
       NULL AS user_id, guest.id AS guest_id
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

DROP VIEW current_event_occurrence_subject_eligibility;
CREATE VIEW current_event_occurrence_subject_eligibility AS
 SELECT candidate.occurrence_id,candidate.event_id,candidate.user_id,candidate.guest_id
 FROM event_occurrence_subject_candidates candidate JOIN events event ON event.id=candidate.event_id
 JOIN event_occurrences occurrence ON occurrence.id=candidate.occurrence_id
 WHERE candidate.user_id IS NULL OR event.registration_mode!='invitation_only'
 OR EXISTS (SELECT 1 FROM meeting_invitations invitation
 WHERE invitation.series_id=occurrence.series_id AND invitation.user_id=candidate.user_id
 AND (invitation.occurrence_id IS NULL OR invitation.occurrence_id=occurrence.id)
 AND invitation.revoked_at IS NULL);

-- Keep the existing agenda policy intact, composed under the same infrastructure contract.
DROP VIEW email_delivery_guard_states;
CREATE VIEW agenda_email_delivery_guard_states AS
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
 FROM agenda_session_invitations invitation JOIN users person ON person.id=invitation.user_id;
CREATE VIEW email_delivery_guard_states AS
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

-- Delivery addresses belong to the outbox; invitation and profile ownership stay normalized.
CREATE INDEX email_outbox_delivery_guard ON email_outbox(json_extract(payload_json,'$.__deliveryGuard.id'),json_extract(payload_json,'$.__deliveryGuard.version'));
DROP VIEW meeting_occurrence_invitations;
CREATE VIEW meeting_occurrence_invitation_history AS
 SELECT occurrence.id AS occurrence_id,invitation.id AS invitation_id,invitation.user_id,
 lower(CASE WHEN invitation.occurrence_id IS NULL THEN COALESCE(recurring.recipient_email,person.email) ELSE COALESCE(mail.recipient_email,person.email) END) AS recipient_email,
 COALESCE(NULLIF(TRIM(COALESCE(NULLIF(TRIM(person.preferred_name),''),person.first_name,'') || ' ' || COALESCE(person.last_name,'')),''),person.email) AS recipient_name,
 invitation.sent_at,invitation.version,invitation.revoked_at,invitation.occurrence_id IS NULL AS series_wide
 FROM meeting_invitations invitation JOIN event_occurrences occurrence ON occurrence.series_id=invitation.series_id
 AND (invitation.occurrence_id IS NULL OR invitation.occurrence_id=occurrence.id)
 JOIN users person ON person.id=invitation.user_id AND person.active=1 AND person.pii_redacted_at IS NULL AND person.merged_into_user_id IS NULL
 LEFT JOIN event_series_calendar_deliveries recurring ON recurring.series_id=invitation.series_id AND recurring.user_id=invitation.user_id AND recurring.cancelled=0 AND invitation.occurrence_id IS NULL
 LEFT JOIN email_outbox mail ON invitation.occurrence_id IS NOT NULL AND json_extract(mail.payload_json,'$.__deliveryGuard.id')=invitation.id
 AND json_extract(mail.payload_json,'$.__deliveryGuard.version') IN (invitation.version*2,invitation.version*2+1)
 GROUP BY occurrence.id,invitation.id,lower(CASE WHEN invitation.occurrence_id IS NULL THEN COALESCE(recurring.recipient_email,person.email) ELSE COALESCE(mail.recipient_email,person.email) END)
 UNION ALL
 SELECT occurrence.id,NULL,delivery.user_id,delivery.recipient_email,
 COALESCE(NULLIF(TRIM(COALESCE(NULLIF(TRIM(person.preferred_name),''),person.first_name,'') || ' ' || COALESCE(person.last_name,'')),''),person.email),
 delivery.sent_at,0,NULL,1
 FROM event_occurrences occurrence JOIN event_series_calendar_deliveries delivery ON delivery.series_id=occurrence.series_id
 JOIN users person ON person.id=delivery.user_id AND person.active=1 AND person.pii_redacted_at IS NULL AND person.merged_into_user_id IS NULL
 WHERE delivery.cancelled=0 AND NOT EXISTS (SELECT 1 FROM meeting_invitations invitation WHERE invitation.series_id=delivery.series_id AND invitation.user_id=delivery.user_id AND invitation.occurrence_id IS NULL);
CREATE VIEW meeting_occurrence_invitations AS
 SELECT occurrence_id,invitation_id,user_id,recipient_email,recipient_name,sent_at,version,series_wide
 FROM meeting_occurrence_invitation_history WHERE revoked_at IS NULL;

CREATE VIEW current_meeting_calendar_recipients AS
SELECT series_id,MIN(user_id) AS user_id,recipient_email,recipient_name FROM (
 SELECT series.id AS series_id, MIN(participant.id) AS user_id,
  lower(COALESCE(seat_email.email, participant.email)) AS recipient_email,
  COALESCE(NULLIF(TRIM(COALESCE(NULLIF(TRIM(participant.preferred_name),''),participant.first_name,'') || ' ' || COALESCE(participant.last_name,'')),''), participant.email) AS recipient_name
 FROM event_series series JOIN events event ON event.id = series.event_id
 JOIN group_memberships membership ON membership.group_id = event.owner_group_id AND membership.left_at IS NULL
 JOIN users participant ON participant.id = membership.user_id AND participant.active = 1
 JOIN members member ON member.id = membership.member_id AND member.status = 'active'
 JOIN identities identity ON identity.id = membership.identity_id AND identity.started_at IS NOT NULL
  AND identity.ended_at IS NULL AND identity.blocked_at IS NULL
 LEFT JOIN user_emails seat_email ON seat_email.id = identity.email_id AND seat_email.user_id = participant.id AND seat_email.verified_at IS NOT NULL
 WHERE series.active = 1 AND event.registration_mode = 'automatic'
 AND NOT EXISTS (SELECT 1 FROM meeting_invitations explicit WHERE explicit.series_id=series.id AND explicit.user_id=participant.id AND explicit.occurrence_id IS NULL AND explicit.revoked_at IS NOT NULL)
 AND participant.pii_redacted_at IS NULL AND participant.merged_into_user_id IS NULL
 GROUP BY series.id, lower(COALESCE(seat_email.email, participant.email))
 UNION ALL
 SELECT invitation.series_id,person.id,lower(person.email),COALESCE(NULLIF(TRIM(COALESCE(NULLIF(TRIM(person.preferred_name),''),person.first_name,'') || ' ' || COALESCE(person.last_name,'')),''),person.email)
 FROM meeting_invitations invitation JOIN users person ON person.id=invitation.user_id
 WHERE invitation.occurrence_id IS NULL AND invitation.revoked_at IS NULL
 AND EXISTS (SELECT 1 FROM event_occurrence_subject_candidates candidate JOIN event_occurrences occurrence ON occurrence.id=candidate.occurrence_id
 WHERE occurrence.series_id=invitation.series_id AND candidate.user_id=invitation.user_id AND occurrence.ends_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 ) GROUP BY series_id,recipient_email;

-- Address-specific sequence and cancellation state own recurring cancellation freshness.
-- A later series edit replaces requests, but must not discard an owed cancellation.
UPDATE email_outbox AS mail SET payload_json=json_set(
 CASE WHEN json_extract(payload_json,'$.__calendarInvite.method')='CANCEL' THEN json_remove(payload_json,'$.__deliveryGuards')
 ELSE json_set(payload_json,'$.__deliveryGuards',json_array(json_object('id',delivery.series_id,'version',delivery.revision*2+CASE WHEN series.active=0 THEN 1 ELSE 0 END))) END,
 '$.__meetingCalendarDelivery',json_object(
 'seriesId',delivery.series_id,'email',delivery.recipient_email,'sequence',CAST(substr(mail.idempotency_key,length('meeting-series-invitation:' || delivery.series_id || ':' || delivery.recipient_email || ':')+1) AS INTEGER),
 'cancelled',CASE WHEN json_extract(payload_json,'$.__calendarInvite.method')='CANCEL' THEN json('true') ELSE json('false') END))
 FROM event_series_calendar_deliveries delivery JOIN event_series series ON series.id=delivery.series_id
 WHERE mail.status IN ('queued','sending','retrying') AND instr(mail.idempotency_key,'meeting-series-invitation:' || delivery.series_id || ':' || delivery.recipient_email || ':')=1;
UPDATE email_outbox AS mail SET payload_json=json_set(payload_json,'$.__deliveryGuard',json_object('id',invitation.id,'version',invitation.version*2))
 FROM meeting_invitations invitation WHERE mail.status IN ('queued','sending','sent','delivered','retrying','delivery_unknown','bounced') AND mail.recipient_user_id=invitation.user_id
 AND invitation.occurrence_id IS NOT NULL AND instr(mail.idempotency_key,'meeting-participant-invitation:' || invitation.occurrence_id || ':')=1;

-- A still-valid locator does not authorize delivery to an address the account removed.
UPDATE email_outbox SET payload_json=json_set(payload_json,'$.__currentRecipient',json_object(
 'userId',recipient_user_id,'email',recipient_email))
 WHERE status IN ('queued','sending','retrying') AND recipient_user_id IS NOT NULL
 AND template_key IN ('meeting-participant-invitation','meeting-series-invitation','meeting-occurrence-updated','meeting-occurrence-cancelled');

UPDATE email_outbox AS mail SET payload_json=json_set(payload_json,'$.__meetingLocator',json_object(
 'userId',mail.recipient_user_id,'token',substr(json_extract(payload_json,'$.joinUrl'),instr(json_extract(payload_json,'$.joinUrl'),'#token=')+7)))
 WHERE mail.status IN ('queued','sending','retrying') AND mail.recipient_user_id IS NOT NULL
 AND mail.template_key IN ('meeting-participant-invitation','meeting-series-invitation','meeting-occurrence-updated','meeting-occurrence-cancelled')
 AND instr(json_extract(payload_json,'$.joinUrl'),'#token=m2.')>0;

-- The original date invitation also becomes stale when its queued schedule is replaced.
WITH pending_sequence AS (
 SELECT id,CASE WHEN instr(json_extract(payload_json,'$.__calendarInvite.inlineContent'),char(10) || 'SEQUENCE:')>0
 THEN substr(json_extract(payload_json,'$.__calendarInvite.inlineContent'),instr(json_extract(payload_json,'$.__calendarInvite.inlineContent'),char(10) || 'SEQUENCE:')+10) END AS suffix
 FROM email_outbox WHERE status IN ('queued','sending','retrying') AND template_key='meeting-participant-invitation'
), parsed_sequence AS (
 SELECT id,rtrim(substr(suffix,1,instr(suffix,char(10))-1),char(13)) AS value FROM pending_sequence
)
UPDATE email_outbox AS mail SET payload_json=json_set(mail.payload_json,'$.__deliveryGuards',json_array(json_object(
 'id',invitation.occurrence_id,'version',CASE WHEN parsed.value!='' AND parsed.value NOT GLOB '*[^0-9]*'
 THEN CAST(parsed.value AS INTEGER)*2 ELSE -1 END)))
 FROM meeting_invitations invitation,parsed_sequence parsed
 WHERE parsed.id=mail.id AND invitation.id=json_extract(mail.payload_json,'$.__deliveryGuard.id');

-- Pending legacy date notices must follow the same invitation and schedule lifecycle.
UPDATE email_outbox AS mail SET payload_json=json_set(mail.payload_json,
 '$.__deliveryGuard',json_object('id',invitation.id,'version',invitation.version*2+CASE WHEN mail.template_key='meeting-occurrence-cancelled' THEN 1 ELSE 0 END),
 '$.__deliveryGuards',json_array(json_object('id',invitation.occurrence_id,'version',
 CAST(substr(mail.idempotency_key,length(mail.template_key || ':' || invitation.occurrence_id || ':' || mail.recipient_email || ':')+1) AS INTEGER)*2+CASE WHEN mail.template_key='meeting-occurrence-cancelled' THEN 1 ELSE 0 END)))
 FROM meeting_invitations invitation
 WHERE mail.status IN ('queued','sending','retrying') AND mail.recipient_user_id=invitation.user_id
 AND invitation.occurrence_id IS NOT NULL AND mail.template_key IN ('meeting-occurrence-updated','meeting-occurrence-cancelled')
 AND instr(mail.idempotency_key,mail.template_key || ':' || invitation.occurrence_id || ':' || mail.recipient_email || ':')=1;

-- Before explicit invitations existed, recurring subscribers also received date notices.
UPDATE email_outbox AS mail SET payload_json=json_set(mail.payload_json,
 '$.__meetingCalendarDelivery',json_object('seriesId',delivery.series_id,'email',delivery.recipient_email,'sequence',delivery.sequence,'cancelled',json('false')),
 '$.__deliveryGuards',json_array(json_object('id',occurrence.id,'version',
 CAST(substr(mail.idempotency_key,length(mail.template_key || ':' || occurrence.id || ':' || mail.recipient_email || ':')+1) AS INTEGER)*2+CASE WHEN mail.template_key='meeting-occurrence-cancelled' THEN 1 ELSE 0 END)))
 FROM event_occurrences occurrence JOIN event_series_calendar_deliveries delivery ON delivery.series_id=occurrence.series_id
 WHERE mail.status IN ('queued','sending','retrying') AND mail.recipient_user_id=delivery.user_id AND mail.recipient_email=delivery.recipient_email
 AND json_extract(mail.payload_json,'$.__deliveryGuard') IS NULL AND mail.template_key IN ('meeting-occurrence-updated','meeting-occurrence-cancelled')
 AND instr(mail.idempotency_key,mail.template_key || ':' || occurrence.id || ':' || mail.recipient_email || ':')=1;

-- No surviving invitation owns these historical notices; do not deliver orphaned work.
UPDATE email_outbox SET status='cancelled',last_error='Meeting invitation no longer exists',
 processing_token=NULL,lease_expires_at=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
 WHERE status IN ('queued','sending','retrying') AND recipient_user_id IS NOT NULL AND template_key IN ('meeting-occurrence-updated','meeting-occurrence-cancelled')
 AND json_extract(payload_json,'$.__deliveryGuard') IS NULL AND json_extract(payload_json,'$.__meetingCalendarDelivery') IS NULL;

CREATE INDEX idx_meeting_delivery_user_scope ON event_series_calendar_deliveries(series_id,user_id,cancelled,recipient_email);

-- Preserve delivery evidence separately from mutable provider status. Marker presence
-- permanently retires member payloads; true still identifies historical calendar holders.
UPDATE email_outbox SET payload_json=json_set(payload_json,'$.__meetingHistoricalDelivery',
 json(CASE WHEN status IN ('sent','delivered','delivery_unknown','bounced') THEN 'true' ELSE 'false' END))
 WHERE status IN ('sent','delivered','failed','delivery_unknown','bounced','cancelled') AND recipient_user_id IS NOT NULL
 AND template_key IN ('meeting-participant-invitation','meeting-series-invitation','meeting-occurrence-updated','meeting-occurrence-cancelled')
 AND json_extract(payload_json,'$.__meetingLinkFingerprint') IS NULL;

-- Grant backfill above preserves historical access before retiring unsafe replayable payloads.
UPDATE email_outbox SET status='cancelled',last_error='Historical meeting delivery requires a fresh invitation',
 processing_token=NULL,lease_expires_at=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
 WHERE status IN ('failed','delivery_unknown','bounced') AND recipient_user_id IS NOT NULL
 AND template_key IN ('meeting-participant-invitation','meeting-series-invitation','meeting-occurrence-updated','meeting-occurrence-cancelled')
 AND json_extract(payload_json,'$.__meetingLinkFingerprint') IS NULL;
