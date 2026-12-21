-- 0018: grouped bulk sends. A bulk group is one note body and anonymity choice
-- sent to many people as individual notes. Notes stay individual rows; the
-- group only ties them together for the one-click review and group card.
CREATE TABLE IF NOT EXISTS bulk_groups (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id     TEXT NOT NULL,
  body          TEXT NOT NULL,
  anonymous     INTEGER NOT NULL DEFAULT 0,
  recipients_json TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'draft',
  created_at    TEXT NOT NULL,
  review_channel TEXT,
  review_ts     TEXT,
  approved_by   TEXT,
  approved_at   TEXT,
  reject_reason TEXT,
  reject_detail TEXT,
  card_dirty    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS bulk_groups_sender ON bulk_groups (sender_id, created_at);
CREATE INDEX IF NOT EXISTS bulk_groups_status ON bulk_groups (status);
ALTER TABLE notes ADD COLUMN bulk_group INTEGER;
