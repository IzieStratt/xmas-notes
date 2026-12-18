-- 0011: images attached to notes. Stored in D1 as base64 chunks (no R2 on
-- this account) and served by the Worker at /img/<unguessable id>.
CREATE TABLE IF NOT EXISTS note_images (
  id         TEXT PRIMARY KEY,
  note_id    INTEGER NOT NULL,
  mime       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS note_images_note ON note_images(note_id);

CREATE TABLE IF NOT EXISTS image_chunks (
  image_id TEXT NOT NULL,
  idx      INTEGER NOT NULL,
  data     TEXT NOT NULL,
  PRIMARY KEY (image_id, idx)
);
