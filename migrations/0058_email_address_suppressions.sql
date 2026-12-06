ALTER TABLE email_outbox ADD COLUMN provider_attempt_id TEXT;
ALTER TABLE email_outbox ADD COLUMN provider_fallback TEXT;
ALTER TABLE email_outbox ADD COLUMN retry_provider TEXT;
ALTER TABLE email_outbox ADD COLUMN provider_delivery_event_at TEXT;

CREATE TABLE email_address_suppressions (
  email TEXT PRIMARY KEY NOT NULL,
  reason TEXT NOT NULL,
  observed_at TEXT NOT NULL
);
