-- 0014: admin DMs go through a queue drained a few at a time.
--
-- A Workspace on the Workers Free plan allows 50 subrequests per invocation
-- and each recipient needs four or five Slack calls, so a group send used to
-- die part way through. Each recipient is now a queue row that is processed
-- (and its progress saved) one at a time, so a slow or interrupted send can
-- resume without ever DMing the same person twice.

CREATE TABLE IF NOT EXISTS admin_dm_queue (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id      TEXT NOT NULL,
  admin_id      TEXT NOT NULL,
  recipient_id  TEXT NOT NULL,
  mode          TEXT NOT NULL,
  group_key     TEXT NOT NULL DEFAULT '',
  template      TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  dm_channel    TEXT NOT NULL DEFAULT '',
  dm_ts         TEXT NOT NULL DEFAULT '',
  rendered      TEXT NOT NULL DEFAULT '',
  review_ts     TEXT NOT NULL DEFAULT '',
  dm_record_id  INTEGER NOT NULL DEFAULT 0,
  thread_ts     TEXT NOT NULL DEFAULT '',
  attempts      INTEGER NOT NULL DEFAULT 0,
  error         TEXT NOT NULL DEFAULT '',
  claim_until   TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS admin_dm_queue_status ON admin_dm_queue (status, id);

CREATE TABLE IF NOT EXISTS admin_dm_batches (
  id           TEXT PRIMARY KEY,
  admin_id     TEXT NOT NULL,
  mode         TEXT NOT NULL,
  target       TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  summary_sent INTEGER NOT NULL DEFAULT 0
);
