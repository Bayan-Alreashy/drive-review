-- Security review fixes.

-- Setup grants are bound to the setup code that created them, so rotating the
-- code (npm run deploy -- --new-setup-code) revokes every outstanding grant.
DELETE FROM setup_grants;
ALTER TABLE setup_grants ADD COLUMN token_hash TEXT NOT NULL DEFAULT '';

-- Pending Google sign-ins now live in an encrypted, short-lived cookie, so an
-- anonymous visit to /auth/login no longer writes to D1.
DROP TABLE oauth_states;

-- Editors are bound to their Google account on first sign-in (google_sub);
-- look-ups match on it.
CREATE INDEX hosts_editors_sub ON hosts_editors (google_sub);

-- Cheap per-user daily note count (security caps).
CREATE INDEX notes_author_created ON notes (author_id, created_at);

-- Per-upload 24 h quota checks (audio caps).
CREATE INDEX audio_uploads_created ON audio_uploads (created_at);
CREATE INDEX audio_uploads_uploader_created ON audio_uploads (uploader_id, created_at);
