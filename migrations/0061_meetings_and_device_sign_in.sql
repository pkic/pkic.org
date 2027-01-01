-- One pending request to sign in on another device. Deleted when declined, canceled, or collected, and swept
-- once its five minutes pass. `session_id` is the id the session takes on approval: that session existing is the
-- approval, so no status, account, or browser column is stored and nothing else references this table.
CREATE TABLE device_sign_ins (
  code_hash TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  device TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- People chosen for a meeting. The row is the invitation: withdrawing it deletes the row, and the outbox and
-- calendar deliveries keep what was sent. An empty occurrence_id covers every date in the series.
CREATE TABLE meeting_invitations (
  series_id TEXT NOT NULL REFERENCES event_series(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  occurrence_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (series_id, user_id, occurrence_id)
) WITHOUT ROWID;

-- Invitation-only meetings start requiring that row, so people already sent a link keep their access.
INSERT INTO meeting_invitations (series_id, user_id, occurrence_id)
SELECT DISTINCT series.id, invited.recipient_user_id, occurrence.id
  FROM events event
  JOIN event_series series ON series.event_id = event.id
  JOIN event_occurrences occurrence ON occurrence.series_id = series.id
  JOIN email_outbox invited ON instr(invited.idempotency_key, 'meeting-participant-invitation:' || occurrence.id || ':') = 1
  JOIN users person ON person.id = invited.recipient_user_id
 WHERE event.registration_mode = 'invitation_only'
   AND occurrence.ends_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
