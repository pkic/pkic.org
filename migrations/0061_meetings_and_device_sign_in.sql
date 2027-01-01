-- One pending request to sign in on another device. Deleted when declined, canceled, or collected, and swept
-- once its five minutes pass. `session_id` is the id the session takes on approval: that session existing is the
-- approval, so no status, account, or browser column is stored and nothing else references this table.
CREATE TABLE device_sign_ins (
  code_hash TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  device TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
