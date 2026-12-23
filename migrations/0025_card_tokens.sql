-- 0025: card PDFs move from a 4-digit generation code (10 guesses per user,
-- no login) to a long random token in the URL, and every guess-worthy
-- endpoint gets a reusable rate-event log for per-user and per-IP caps.
ALTER TABLE card_generations ADD COLUMN token TEXT;
UPDATE card_generations SET token = lower(hex(randomblob(16))) WHERE token IS NULL OR token = '';
CREATE UNIQUE INDEX IF NOT EXISTS card_generations_token ON card_generations (token);
CREATE TABLE IF NOT EXISTS rate_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,
  key        TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_events_window ON rate_events (kind, key, created_at);
