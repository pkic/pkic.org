-- A talk's reviewed transcript, kept as text so the session page carries it in
-- its own HTML for readers, search engines and language models. Each upload is
-- an immutable version; a session material selects one and its release follows
-- the material's own review. The Markdown's shape is validated by the shared
-- contract on every write.
CREATE TABLE session_transcript_versions (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  occurrence_id TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  markdown TEXT NOT NULL,
  digest TEXT NOT NULL,
  uploaded_by_user_id TEXT NOT NULL REFERENCES users(id),
  uploaded_at TEXT NOT NULL,
  UNIQUE(occurrence_id, version_number),
  FOREIGN KEY(event_id, occurrence_id) REFERENCES event_agenda_occurrences(event_id, id)
);
CREATE INDEX session_transcript_versions_owner ON session_transcript_versions(event_id, occurrence_id, id);
