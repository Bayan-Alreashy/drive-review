-- Trusted sources. The tool serves a Drive item only when the host or an editor owns it, or when it
-- is (or lies inside) a folder on this list (src/drive/trust.ts). The host adds and removes folders
-- in admin. added_by: users.id of the host who added it; NULL for rows added by this migration.
CREATE TABLE trusted_folders (
  folder_id  TEXT PRIMARY KEY,
  name       TEXT NOT NULL,              -- the folder's name on Drive when it was added
  added_by   TEXT,
  added_at   INTEGER NOT NULL
);

-- Existing installs keep working: folders the tool already uses are trusted from the start.
-- 1. Folders the host assigned to editors ("one editor per folder").
INSERT OR IGNORE INTO trusted_folders (folder_id, name, added_by, added_at)
  SELECT folder_id, MAX(folder_name), NULL, CAST(strftime('%s', 'now') AS INTEGER)
  FROM folder_editors GROUP BY folder_id;

-- 2. Folder links made by the host or an editor on the /links page.
INSERT OR IGNORE INTO trusted_folders (folder_id, name, added_by, added_at)
  SELECT target_id, MAX(title), NULL, CAST(strftime('%s', 'now') AS INTEGER)
  FROM shared_links WHERE kind = 'folder' GROUP BY target_id;

-- 3. The folder of each video the host or an editor wrote a note or reply on, or made a link to.
--    An editor is matched by their bound Google account, or by email while not bound yet.
--    Notes written by anyone else (guests, other accounts) never make a folder trusted.
--    video_folders is filled by the notifications scan; videos it has not resolved are not covered.
INSERT OR IGNORE INTO trusted_folders (folder_id, name, added_by, added_at)
  SELECT vf.folder_id, COALESCE(MAX(vf.folder_name), ''), NULL, CAST(strftime('%s', 'now') AS INTEGER)
  FROM video_folders vf
  WHERE vf.folder_id IS NOT NULL
    AND (EXISTS (SELECT 1 FROM notes n JOIN users u ON u.id = n.author_id
                 JOIN hosts_editors he ON he.google_sub = n.author_id
                   OR (he.google_sub IS NULL AND u.is_guest = 0 AND he.email = lower(u.email))
                 WHERE n.video_id = vf.video_id)
         OR EXISTS (SELECT 1 FROM shared_links s WHERE s.kind = 'video' AND s.target_id = vf.video_id))
  GROUP BY vf.folder_id;
