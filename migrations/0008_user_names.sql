-- 0008: a lowercase name directory filled by the cron, so /send-note @name can
-- prefill without paginating users.list inside Slack's 3-second deadline.
CREATE TABLE IF NOT EXISTS user_names (
  user_id TEXT PRIMARY KEY,
  name    TEXT NOT NULL DEFAULT '',
  display TEXT NOT NULL DEFAULT '',
  real    TEXT NOT NULL DEFAULT '',
  bot     INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0
);
