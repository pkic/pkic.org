-- How many people gave a live session each number of stars, as the session's
-- room last copied it. Who gave which stars, and what they wrote, stays in the
-- room and is erased with it, so this table holds nobody.
CREATE TABLE event_session_rating_tallies (
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  occurrence_id TEXT NOT NULL,
  score INTEGER NOT NULL,
  vote_count INTEGER NOT NULL CHECK(vote_count >= 0),
  copied_at TEXT NOT NULL,
  PRIMARY KEY(event_id, occurrence_id, score)
);
