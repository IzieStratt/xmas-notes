-- 0012: images live on the Hack Club CDN now; store the public CDN url.
ALTER TABLE note_images ADD COLUMN url TEXT NOT NULL DEFAULT '';
