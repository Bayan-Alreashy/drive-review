-- Interface language each person last used, saved by the app when they switch (PUT /api/me/lang)
-- or when the device's language differs from the saved one. Emails and push texts go out in it.
-- NULL: never saved; the instance default (settings "default_lang", itself "ar") is used.
ALTER TABLE users ADD COLUMN lang TEXT CHECK (lang IS NULL OR lang IN ('ar', 'en'));
