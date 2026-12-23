-- 0024: remember when the bot adds a sender to the help channel, tied to the
-- note that triggered it, so member_joined_channel can reply in that note's
-- review thread.
CREATE TABLE IF NOT EXISTS channel_invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  note_id    INTEGER,
  invited_at TEXT NOT NULL,
  joined_at  TEXT
);
CREATE INDEX IF NOT EXISTS channel_invites_lookup ON channel_invites (user_id, channel_id, invited_at);
