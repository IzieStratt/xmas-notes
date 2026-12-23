-- 0022: card maker login (Slack DM code + separate cookie session).
CREATE TABLE IF NOT EXISTS card_login_codes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS card_login_codes_user ON card_login_codes (user_id, created_at);
CREATE TABLE IF NOT EXISTS card_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS card_sessions_user ON card_sessions (user_id);
