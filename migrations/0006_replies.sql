-- Replies on notes (batch 3). A reply is a notes row with parent_id set: text only, one level,
-- same video_id and at_seconds as its parent, status unused ('open'). Lists and counts of notes
-- filter on parent_id IS NULL; replies are only read through a parent the viewer may see.
ALTER TABLE notes ADD COLUMN parent_id TEXT REFERENCES notes (id) ON DELETE CASCADE;
CREATE INDEX notes_parent ON notes (parent_id);
