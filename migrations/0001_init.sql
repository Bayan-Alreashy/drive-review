-- Initial schema. All timestamps are Unix epoch seconds (INTEGER).
-- All IDs that leave the server are random, 22-char base64url (128 bits).

-- Key/value settings. Values with encrypted = 1 are AES-256-GCM ciphertext
-- ("v1:<iv>:<ct>", base64url), bound to the key name as associated data.
CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  encrypted   INTEGER NOT NULL DEFAULT 0 CHECK (encrypted IN (0, 1)),
  updated_at  INTEGER NOT NULL
);

-- People who signed in with Google (identity only). id = Google "sub".
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL,
  name          TEXT NOT NULL,
  picture       TEXT,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL
);
CREATE INDEX users_email ON users (email);

-- The host (exactly one, matched by Google sub) and editors allowed to delete
-- (matched by verified email, lower-case).
CREATE TABLE hosts_editors (
  email       TEXT PRIMARY KEY,
  role        TEXT NOT NULL CHECK (role IN ('host', 'editor')),
  google_sub  TEXT,
  added_at    INTEGER NOT NULL
);
CREATE UNIQUE INDEX hosts_editors_one_host ON hosts_editors (role) WHERE role = 'host';

-- Login sessions. Only the SHA-256 of the cookie token is stored.
CREATE TABLE sessions (
  id_hash       TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_expires ON sessions (expires_at);

-- Pending Google sign-ins (single use, 10 minutes).
CREATE TABLE oauth_states (
  state_hash     TEXT PRIMARY KEY,
  code_verifier  TEXT NOT NULL,
  nonce          TEXT NOT NULL,
  return_to      TEXT NOT NULL,
  purpose        TEXT NOT NULL CHECK (purpose IN ('login', 'claim_host')),
  expires_at     INTEGER NOT NULL
);

-- Grants created by entering the one-time setup token (1 hour).
CREATE TABLE setup_grants (
  id_hash     TEXT PRIMARY KEY,
  expires_at  INTEGER NOT NULL
);

-- Uploaded voice recordings (owned by the audio module). A row exists from
-- upload time; note_id is set once a note references it. Unattached uploads
-- older than a day are removed by the daily job.
CREATE TABLE audio_uploads (
  key                TEXT PRIMARY KEY,          -- R2 key: audio/<id>.<ext>
  uploader_id        TEXT NOT NULL,
  mime               TEXT NOT NULL,
  size               INTEGER NOT NULL,
  duration           REAL NOT NULL,
  transcript         TEXT,
  transcript_status  TEXT NOT NULL DEFAULT 'pending'
                     CHECK (transcript_status IN ('pending', 'done', 'failed', 'disabled')),
  note_id            TEXT UNIQUE,
  created_at         INTEGER NOT NULL
);
CREATE INDEX audio_uploads_unattached ON audio_uploads (created_at) WHERE note_id IS NULL;

-- Review notes pinned to a second of a Drive video.
CREATE TABLE notes (
  id           TEXT PRIMARY KEY,
  video_id     TEXT NOT NULL,                   -- Drive file ID
  at_seconds   REAL NOT NULL CHECK (at_seconds >= 0),
  kind         TEXT NOT NULL CHECK (kind IN ('text', 'audio')),
  body         TEXT,                            -- text notes (and optional caption)
  audio_key    TEXT REFERENCES audio_uploads (key),
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  author_id    TEXT NOT NULL,                   -- Google sub
  author_name  TEXT NOT NULL,                   -- snapshot at write time
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  CHECK ((kind = 'text' AND body IS NOT NULL AND audio_key IS NULL)
      OR (kind = 'audio' AND audio_key IS NOT NULL))
);
CREATE INDEX notes_video ON notes (video_id, at_seconds);
CREATE INDEX notes_created ON notes (created_at);
CREATE INDEX notes_author ON notes (author_id);

CREATE TABLE tags (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL COLLATE NOCASE UNIQUE,
  color       TEXT NOT NULL,                    -- palette key, see docs/API.md
  created_at  INTEGER NOT NULL
);

CREATE TABLE note_tags (
  note_id  TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
  tag_id   TEXT NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
  PRIMARY KEY (note_id, tag_id)
);
CREATE INDEX note_tags_tag ON note_tags (tag_id);

-- R2 deletions that failed and must be retried by the daily job.
CREATE TABLE deletion_failures (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  audio_key        TEXT NOT NULL,
  error            TEXT NOT NULL,
  attempts         INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  last_attempt_at  INTEGER NOT NULL
);

-- Fixed-window rate-limit counters.
CREATE TABLE rate_limits (
  bucket      TEXT PRIMARY KEY,
  count       INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

-- Ready-made tags.
INSERT INTO tags (id, name, color, created_at) VALUES
  ('tag_urgent_000000000000', 'عاجل', 'red', 0),
  ('tag_important_000000000', 'مهم', 'orange', 0),
  ('tag_dev_note_0000000000', 'ملاحظة للتطوير', 'blue', 0);
