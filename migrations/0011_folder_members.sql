-- Membership of items in trusted folders (src/drive/trust.ts). A folder shared only as "Anyone with the
-- link" hides the parents of what is inside it, so the parent walk cannot connect a video to its trusted
-- folder. When a folder that is trusted at that moment is listed (`'<folder>' in parents`), the items the
-- listing returned are recorded here: item_id is in folder_id. A row counts only while it is younger than
-- 30 days (refreshed by each listing) and only while its chain of rows reaches a folder that is trusted
-- now; the trusted list is joined at check time, so removing a folder makes its rows ineffective at once.
-- Rows are written only by the server from Drive's own listings, never from what a client sends.
CREATE TABLE folder_members (
  item_id    TEXT NOT NULL,
  folder_id  TEXT NOT NULL,
  seen_at    INTEGER NOT NULL,
  PRIMARY KEY (item_id, folder_id)
);
CREATE INDEX folder_members_seen ON folder_members (seen_at);
