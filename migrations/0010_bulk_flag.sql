-- 0010: flag notes that came from a bulk upload. The uploader is not allowed
-- to review those themselves (single notes sent by hand stay self-reviewable).
ALTER TABLE notes ADD COLUMN bulk INTEGER NOT NULL DEFAULT 0;
UPDATE notes SET bulk = 1 WHERE reviewed_by = 'bulk';
