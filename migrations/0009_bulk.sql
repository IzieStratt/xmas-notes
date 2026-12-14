-- 0009: bulk-upload previews, kept between the upload modal and the confirm.
CREATE TABLE IF NOT EXISTS bulk_batches (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  rows_json  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bulk_batches_user ON bulk_batches(user_id);
