-- 0023: saved generated cards, public at /card/<user>/<4-digit generation>.
CREATE TABLE IF NOT EXISTS card_generations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      TEXT NOT NULL,
  generation   TEXT NOT NULL,
  to_name      TEXT NOT NULL DEFAULT '',
  options_json TEXT NOT NULL DEFAULT '{}',
  notes_json   TEXT NOT NULL DEFAULT '[]',
  created_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS card_generations_user_gen ON card_generations (user_id, generation);
CREATE INDEX IF NOT EXISTS card_generations_user ON card_generations (user_id, id);
