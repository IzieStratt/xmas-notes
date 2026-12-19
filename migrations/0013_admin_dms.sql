-- 0013: admin "Send DM" log. One row per person messaged, holding the DM's
-- own ts (so it can be deleted on retract) and the review-channel thread.
CREATE TABLE IF NOT EXISTS admin_dms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'direct',
  group_key TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  dm_channel TEXT NOT NULL,
  dm_ts TEXT NOT NULL,
  review_channel TEXT NOT NULL,
  review_ts TEXT NOT NULL,
  thread_ts TEXT NOT NULL DEFAULT '',
  retracted_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_dms_group ON admin_dms (group_key, recipient_id);
