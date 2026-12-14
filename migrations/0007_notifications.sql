-- Notifications (batch 4): in-app list, email through the host's Gmail, Web Push without payload.
-- A "session" is the Drive folder that holds the video.

-- Each video's folder, filled by the 5-hourly scan (a few Drive lookups per run).
-- folder_id NULL: Drive could not tell (not shared, no parent); retried after a while.
-- notified_until: notes on this video created at or before it were already counted in a notes_added row.
CREATE TABLE video_folders (
  video_id        TEXT PRIMARY KEY,
  folder_id       TEXT,
  folder_name     TEXT,
  owner_emails    TEXT NOT NULL DEFAULT '[]',    -- JSON, lower-case; "owner" visibility mode
  resolved_at     INTEGER NOT NULL,
  notified_until  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX video_folders_folder ON video_folders (folder_id);

-- Per-person switches (no row = both on). Guests never get email whatever email_on says.
CREATE TABLE notify_prefs (
  user_id     TEXT PRIMARY KEY,
  email_on    INTEGER NOT NULL DEFAULT 1 CHECK (email_on IN (0, 1)),
  push_on     INTEGER NOT NULL DEFAULT 1 CHECK (push_on IN (0, 1)),
  updated_at  INTEGER NOT NULL
);

-- Web Push endpoints (no payload is ever sent, so no p256dh/auth keys are kept).
CREATE TABLE push_subscriptions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  endpoint    TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL,
  last_ok_at  INTEGER,
  failures    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX push_subscriptions_user ON push_subscriptions (user_id);

-- One row per (recipient, kind, session) per scan, or per reply. Never holds note or reply text:
-- note_id (reply rows) points at the recipient's own note, whose start is read at display time.
-- folder_link = 1 only when the recipient is staff for the folder (host, or editors per the visibility
-- mode); otherwise the folder ID is never shown to them and the row links video_id instead.
-- Reply rows keep no folder at all.
CREATE TABLE notifications (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('notes_added', 'edits_done', 'reply')),
  folder_id    TEXT,
  folder_name  TEXT,
  video_id     TEXT,
  note_id      TEXT,
  folder_link  INTEGER NOT NULL DEFAULT 0 CHECK (folder_link IN (0, 1)),
  actors       TEXT NOT NULL DEFAULT '[]',        -- JSON array of names
  count        INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL,
  read_at      INTEGER,
  email_state  TEXT NOT NULL DEFAULT 'none' CHECK (email_state IN ('none', 'pending', 'sent', 'failed')),
  email_tries  INTEGER NOT NULL DEFAULT 0,
  push_state   TEXT NOT NULL DEFAULT 'none' CHECK (push_state IN ('none', 'pending', 'sent', 'failed')),
  push_tries   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX notifications_user ON notifications (user_id, created_at);
CREATE INDEX notifications_created ON notifications (created_at);
CREATE INDEX notifications_email_pending ON notifications (created_at) WHERE email_state = 'pending';
CREATE INDEX notifications_push_pending ON notifications (created_at) WHERE push_state = 'pending';
CREATE INDEX notifications_edits_done ON notifications (user_id, folder_id, created_at) WHERE kind = 'edits_done';

-- Scan state: last_scan_at, and gmail_sent:<YYYY-MM-DD> daily counters.
CREATE TABLE notify_runs (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- Who last changed a note's status, and when (set only on a real open/done change; updated_at also
-- moves on text edits). NULL on rows from before this migration. The scan uses them for edits_done.
ALTER TABLE notes ADD COLUMN status_by TEXT;
ALTER TABLE notes ADD COLUMN status_at INTEGER;
CREATE INDEX notes_status_at ON notes (status_at);
