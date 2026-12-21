-- 0021: per-person opt-in to AI first-pass review. ai_asked marks that the
-- one-time prompt has been shown (so only the first note after this change
-- asks); ai_opt_in is the current preference and can be toggled in App Home.
ALTER TABLE people ADD COLUMN ai_opt_in INTEGER NOT NULL DEFAULT 0;
ALTER TABLE people ADD COLUMN ai_asked INTEGER NOT NULL DEFAULT 0;
