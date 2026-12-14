-- What a folder_members row records (src/drive/trust.ts): 'video' (from the folder's video listing or a
-- ?f confirmation) or 'folder' (from its subfolder listing). A complete listing deletes the folder's
-- rows of its own kind whose items it no longer returned (moved out or deleted), so a video listing
-- never removes subfolder rows and the other way round.
ALTER TABLE folder_members ADD COLUMN kind TEXT NOT NULL DEFAULT 'video' CHECK (kind IN ('video', 'folder'));
CREATE INDEX folder_members_folder ON folder_members (folder_id, kind);
