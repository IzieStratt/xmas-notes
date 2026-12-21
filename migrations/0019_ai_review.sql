-- 0019: AI first-pass review. ai_decision is approved / flagged / rejected /
-- returned (an AI decision sent back to manual human review) / NULL (not
-- reviewed, e.g. AI off or unavailable).
ALTER TABLE notes ADD COLUMN ai_score INTEGER;
ALTER TABLE notes ADD COLUMN ai_note TEXT;
ALTER TABLE notes ADD COLUMN ai_decision TEXT;
ALTER TABLE notes ADD COLUMN ai_model TEXT;
ALTER TABLE notes ADD COLUMN ai_reviewed_at TEXT;
