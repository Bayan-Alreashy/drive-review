-- Guests: people writing without Google, bound to one browser by their session cookie.
ALTER TABLE users ADD COLUMN is_guest INTEGER NOT NULL DEFAULT 0;

-- "One editor per folder" visibility mode: who is responsible for which folder.
CREATE TABLE folder_editors (
  folder_id    TEXT NOT NULL,
  email        TEXT NOT NULL,
  folder_name  TEXT NOT NULL,
  added_at     INTEGER NOT NULL,
  PRIMARY KEY (folder_id, email)
);
CREATE INDEX folder_editors_email ON folder_editors (email);
