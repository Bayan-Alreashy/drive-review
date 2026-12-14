-- "Who sees notes": the "Drive file owner" mode was removed. Installs that used it move to "all editors"
-- (the default). src/notes/visibility.ts also reads any unknown stored value as "editors".
UPDATE settings SET value = 'editors' WHERE key = 'notes_visibility' AND value = 'owner';
