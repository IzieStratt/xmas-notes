-- 0016: an admin or reviewer can ask for one person to review a note they
-- send. NULL means the usual review route. The worker also adds this column
-- on demand, so a deploy whose token cannot migrate still works.
ALTER TABLE notes ADD COLUMN reviewer_id TEXT;
