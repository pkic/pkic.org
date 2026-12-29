-- Pending device locators and one-time browser collection. No profile copies or usable tokens.
CREATE TABLE device_sign_ins (
  id TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL UNIQUE,
  code_hash TEXT NOT NULL UNIQUE,
  device TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  source_session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  staff_last_activity_at INTEGER,
  acting_identity_id TEXT REFERENCES identities(id) ON DELETE SET NULL
);
CREATE INDEX idx_device_sign_ins_expiry ON device_sign_ins(expires_at, id);
CREATE INDEX idx_device_sign_ins_user ON device_sign_ins(user_id, id);
