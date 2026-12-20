-- 0017: mark a note whose review card edit failed, so the cron can retry it.
-- A card left showing approve/deny buttons after its note was approved (or
-- outdated after any other decision) is repaired from the note's real status.

ALTER TABLE notes ADD COLUMN card_dirty INTEGER NOT NULL DEFAULT 0;
