-- Tool links made on the /links page by the host and editors. `code` goes in the link as ?m=<code>;
-- link-preview crawlers get `note` as og:description when the code matches the page's Drive ID.
CREATE TABLE shared_links (
  code        TEXT PRIMARY KEY,           -- 10 random base64url chars
  kind        TEXT NOT NULL CHECK (kind IN ('video', 'folder')),
  target_id   TEXT NOT NULL,              -- Drive ID in the link
  title       TEXT NOT NULL,              -- file or folder name when the link was made
  note        TEXT,                       -- message for the preview (<= 120 chars), NULL if none
  created_by  TEXT NOT NULL,              -- users.id
  created_at  INTEGER NOT NULL
);
CREATE INDEX shared_links_by_user ON shared_links (created_by, created_at);
