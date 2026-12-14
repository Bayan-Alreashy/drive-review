# API reference

The HTTP API of the Worker, the rules every route follows, and where each part lives in the code. The
interface in `public/` uses only these endpoints.

## Conventions

- All endpoints are under `/api` (JSON) or `/auth` (browser redirects), served
  by the Worker. Everything else is a static file from `public/`, with SPA
  fallback to `public/index.html`.
- Request bodies are JSON (`Content-Type: application/json`) unless stated.
- **Every non-GET request** must send `X-Requested-With: drive-review` and come
  from the same origin. `src/core/http.ts` (`csrf`) rejects anything else with
  403 `csrf`. The UI's fetch wrapper adds the header.
- Errors always look like `{ "error": { "code": "snake_case", "message": "..." } }`.
  Messages are English for logs; the UI maps `code` to text in the interface
  language (`err.<code>` in `public/js/lang/*.js`).
- Times are Unix seconds. Video positions (`at`) are seconds as a float.
- IDs created by the server are 22-char base64url (`ID_PATTERN` in
  `src/core/crypto.ts`). Drive IDs match `^[A-Za-z0-9_-]{10,100}$`.
- Text is stored as given and **must be escaped when rendered** (use
  `textContent`, never `innerHTML` with user data).
- D1 queries are always parameterized (`.bind()`), never string-built.

### Shared helpers

- `public/js/api.js`: `api(path, { method, body, headers, raw, signal })`,
  `ApiError { status, code, message, data }`, `loginUrl(returnTo?)`.
- `public/js/i18n.js`: `errorText(err)`, `loginErrorText(reason)`. Use only
  the error codes listed there. Generic validation failures use
  `invalid_input` (422); size/length/type failures use `too_large` (413),
  `too_long` (422), `unsupported_type` (415).
- `src/drive/token.ts`: `getDriveAccessToken(env, keyOverride?)`,
  `DriveNotConfiguredError`, `ServiceAccountAuthError`,
  `clearDriveTokenCache()`. Used by the Drive routes and by setup (to test a new key).

### Rules

- **Never call `routes.use()` in a route file.** Every route file is mounted at `/api`,
  so sub-app middleware would run for every other file's endpoints too.
  Attach middleware per route.
- Note IDs match `ID_PATTERN`; **tag IDs do not** (seeded ones are 23 chars).
  Tag IDs are `^[A-Za-z0-9_-]{1,64}$`.
- **Recordings are stored in Workers KV, not R2** (R2 needs a payment card).
  `env.AUDIO` is a small bucket-like adapter over the `AUDIO_KV` binding
  (`src/core/audio-store.ts`): `put`, `get(key, { range })`, `head`, `delete`.
  Free KV allows 1,000 writes and 1,000 deletes a day.
- `audioKey` is the full store key `audio/<id>.<ext>` (= `audio_uploads.key`).
- `not_shared` puts `serviceAccountEmail` both in `error` and at the top level, for the signed-in host only.
  Everyone else gets a plain `not_shared` (the app says "Couldn't open this file. Ask whoever sent you the link.").
- Text-length validation failures use `invalid_input`; `too_long` is only for recordings.
- Drive: a broken service-account key or a Drive rate/quota 403 is 502
  `drive_error`; only a missing key is 503 `drive_not_configured`. A non-folder
  ID on `/api/folders/:id` and malformed path IDs are 422 `bad_link`.
- `POST /api/notes/delete`: members may call it for their own notes only
  (`ids` listing another person's note → 403, nothing deleted; `videoId`/
  `olderThanDays` silently limited to own notes). `{ olderThanDays, dryRun: true }`
  returns `{ count }` without deleting.
- `POST /api/setup/finish` 422 adds `error.missing: string[]`.
- The UI's dev mock mode (`?mock=1|member|anon`) only works on localhost.

### Security rules

- **Setup code is single-use once a host exists.** `/api/setup/verify` then
  answers 410 `setup_code_used`; recovery needs a fresh code
  (`npm run deploy -- --new-setup-code`), which also voids every grant made
  with an older code.
- Pending Google sign-ins live in an encrypted `__Host-oauth` cookie (no D1
  row). A new sign-in replaces the browser's previous session.
- Editors are bound to the first Google account (`sub`) that signs in with the
  listed email.
- Rate limiter reads before writing; over-limit calls cost no D1 write.
  JSON bodies over 32 KB are refused.
- `POST /api/videos/:videoId/notes`: the video must be a video the service
  account can read and from a trusted source (404 `not_shared`, 403
  `not_trusted`, 415 `not_video`, 502 `drive_error`, 503 `drive_not_configured`); max 2000 notes per video (422) and 300 notes per
  user per 24 h (429). `GET .../notes` returns at most 2000.
- `POST /api/notes/delete` with `{ videoId, all }` or `{ olderThanDays }`
  deletes at most 270 notes per call and returns `{ deleted, more }`; repeat
  while `more`. Audio keys go through an outbox in `deletion_failures`.
- `POST /api/audio`: 100 uploads per user and 400 in total per day; at most 5
  unattached uploads per user (the oldest is replaced); real duration parsed
  from WebM/MP4/Ogg headers (422 `too_long` if longer than declared + 2 s or
  over 3 min), otherwise a minimum bitrate (12 kbps, MP3 16 kbps, 422
  `invalid_input`). Transcription only while under 150 audio minutes a day,
  else status `disabled`. Audio responses are `Cache-Control: private, no-store`.
- Drive: only trusted sources are served (see "Trusted sources" under Drive);
  at most 27 shortcut look-ups per folder (the rest of the 50-subrequest budget goes to the trust check); thumbnail redirects only to
  `lh<n>.googleusercontent.com` / `drive.google.com`, token on the first hop
  only; stream refuses redirects.
- Frontend: HSTS,
  network-first service worker, URL scheme checks at link sinks.

### Privacy, guests and folder notes


- **Who sees a note** (`src/notes/visibility.ts`, setting `notes_visibility`,
  default `editors`): the host sees everything; the author sees their own
  notes; "staff" for the video see all its notes. Staff by mode:
  `editors` = anyone on the editor list (shown first on the admin page);
  `folder` = an editor assigned to one of the video's Drive parents
  (`folder_editors`; under "Advanced" on the admin page). The former `owner`
  mode was removed: migration `0010` rewrites a stored `owner` to `editors`,
  `getMode()` reads any unknown value as `editors`, and the admin API refuses it. Everyone else sees nothing, and hidden notes answer 404
  everywhere, including `GET /api/audio/:noteId`. Drive context is cached 10
  minutes per isolate; a Drive failure means empty context (host and author only).
- **Permissions**: host all; author all on their own; staff see, set status
  and delete but never edit someone else's text (`Note.canSetStatus`,
  `canDelete`, `canEdit`). Delete by age is host only.
- **Guests**: `POST /api/guest { name?, lang? }` creates a `users` row
  (`is_guest = 1`, id `g_<random>`, empty email) and a normal session cookie,
  so a guest is bound to the browser, never to an IP. Name 1–40 chars,
  required unless `guest_name_required = 0` (then «زائر», or "Guest" when `lang`
  is `en`; `lang` is the device's interface language and is saved as `users.lang`). 300 new guests a
  day for the whole tool. `PATCH /api/guest { name }` renames. Signing in with
  Google from the same browser moves the guest's notes and uploads to the
  account and deletes the guest. `/api/me` returns `guest: true`.
- **Folder notes**: `GET /api/folders/:id/notes` →
  `{ folder, videos, notes, summary, truncated }`: one Drive listing, the
  notes this person may see (at most 5000, newest kept), per-video counts.
  Replaces `/api/notes/summary` (removed).
- **Link previews**: `/f/*` and `/v/*` run the Worker first. Crawler
  user-agents (WhatsApp, Telegram, Facebook, …) get the shell with `og:` tags
  (file or folder name; frame from `/api/videos/:id/thumbnail?large=1`, the
  newest video for a folder). People get the plain shell with no Drive call.

## Auth and roles

Who sees and changes notes follows `src/notes/visibility.ts` ("Who sees a note" above).

| Role | Who | Can |
|---|---|---|
| anonymous | anyone with the link, not signed in | watch trusted videos, open in Drive. Sees **no** notes (`readScope` = `none`). Can write a note after `POST /api/guest`, and then is a guest |
| guest | wrote without Google (`users.is_guest = 1`), bound to one browser | write notes; see, edit, set status and delete **own** notes only |
| `member` | any signed-in Google account | the same on **own** notes |
| `editor` | email listed by the host | own notes, plus staff by mode (`editors`: every video; `folder`: videos in folders assigned to them): see every note there, set status and delete, never edit someone else's text. Manage tags, make preview links (home card; history on `/links`). Files they own are trusted sources |
| `host` | the account that claimed setup | sees and does everything, including settings and trusted folders. Files they own are trusted sources |

Server helpers (`src/core/session.ts`):

- `c.get("user")`: `SessionUser | null` (`{ id, email, name, picture, role }`), loaded on every request.
- `requireUser`, `requireRole("host")`, `requireRole("host","editor")`: middleware.
- Note permissions live in `src/notes/visibility.ts` (`perms`, `canSee`).
- `rateLimit(name, limit, windowSec)` (`src/core/ratelimit.ts`): middleware,
  keyed by user or IP. Use on every write/upload.

Settings (`src/core/settings.ts`): `getSetting`, `setSetting`, `getBool`,
`getOAuthConfig`, `getServiceAccountKey`, names in `SETTING`. Secret settings
are encrypted automatically.

### Implemented endpoints

| Method | Path | Auth | Request | Response |
|---|---|---|---|---|
| GET | `/auth/login?return_to=/path` | none | | 302 to Google. 503 `login_not_configured` before setup |
| GET | `/auth/callback` | none | Google params | 302 to `return_to`, or `/?login_error=<reason>` |
| POST | `/auth/logout` | none | | `{ ok: true }` |
| GET | `/api/me` | none | | `{ user: { id, name, email, picture, role, guest, lang: "ar" \| "en" \| null } \| null }` |
| PUT | `/api/me/lang` | signed in (guests too), 30/h | `{ lang: "ar" \| "en" }` | `{ lang }`; 422 `invalid_input`. Saves the interface language on the account (`users.lang`, migration `0008`) |
| GET | `/api/config` | none | | `{ companyName, serviceAccountEmail, transcriptionEnabled, setupComplete, guestNameRequired, showCompanyName }`; `serviceAccountEmail` is `""` except for the signed-in host |
| GET | `/api/setup/status` | none | | `{ complete, hasSetupGrant, redirectUri, steps: { oauth, host, serviceAccount, companyName } }` |
| POST | `/api/setup/verify` | none, 10/h | `{ token }` | `{ ok }` + setup cookie (1 h). 403 `bad_setup_token` |
| POST | `/api/setup/oauth` | setup grant or host | `{ clientId, clientSecret }` | `{ ok }`. 422 `bad_client_id` / `bad_client_secret` |

Login is required only when sending: the UI calls
`location.href = "/auth/login?return_to=" + encodeURIComponent(location.pathname + location.search)`
and keeps the draft in `sessionStorage` so it survives the round trip.

### Setup order

Signing in needs the Google OAuth credentials, so they come before sign-in:

1. Enter the setup code (`/api/setup/verify`).
2. Paste OAuth Client ID and Secret (`/api/setup/oauth`); the wizard shows
   `redirectUri` to register in Google Cloud.
3. Sign in: the first sign-in with a setup grant becomes the host.
4. Upload the service-account key (host); optionally paste the main videos
   folder (`/api/setup/trusted-folder`, the first trusted folder; "Skip" stores
   nothing). 5. Company name (host). Then finish.

The setup code stays valid as a recovery key for step 2 (if the OAuth
credentials break, the host could not sign in to fix them). It can only claim
the host role while no host exists.

---

## Drive (`src/drive/`)

Uses `getServiceAccountKey(env)`; signs a JWT (RS256, scope
`https://www.googleapis.com/auth/drive.readonly`), caches the access token in
module memory until 5 min before expiry. Always `supportsAllDrives=true` and
`includeItemsFromAllDrives=true`. Never serve a file the service account cannot
read; never accept a URL, only an ID extracted from it.

| Method | Path | Response |
|---|---|---|
| GET | `/api/resolve?url=<pasted text>` | `{ kind: "folder" \| "video", id, name, driveUrl }` |
| GET | `/api/folders/:folderId` | `{ id, name, driveUrl, videos: Video[], subfolders: { id, name }[], parent: { id, name } \| null }` (videos newest first, paginated server-side up to 1000; `subfolders`: direct subfolders from trusted sources, by name, at most 100; `parent`: the first parent when it is a trusted source too, `name` `""` past the look-up budget) |
| GET | `/api/videos/:videoId[?f=<folderId>]` | `Video`. `f`: the folder the video was opened from (the watch page sends it); see rule 3 below. `/stream` and `/thumbnail` accept it too |
| GET | `/api/videos/:videoId/stream` | video bytes. Passes `Range` through; answers 206 with `Content-Range`, `Accept-Ranges: bytes`, `Content-Type` from Drive, `Cache-Control: private, max-age=0` |
| GET | `/api/videos/:videoId/thumbnail` | image bytes (proxied, cached `private, max-age=3600`), 404 if none |

`Video = { id, name, mimeType, durationSec: number | null, size: number | null, modifiedTime, createdTime, hasThumbnail, driveUrl }`

`createdTime` is when the item was added to Drive (`""` if Drive sends none); in folder listings a shortcut's entry carries the shortcut's own `createdTime`.

`driveUrl` is `https://drive.google.com/file/d/<id>/view` or
`https://drive.google.com/drive/folders/<id>`.

Errors: 422 `bad_link` (no ID found), 404 `not_shared` (Drive 403/404 for the
service account; for the signed-in host the body also carries `serviceAccountEmail`), 403 `not_trusted`
(readable, but not from a trusted source; see below), 415 `not_video`,
503 `drive_not_configured`, 502 `drive_error`.

### Trusted sources (`src/drive/trust.ts`)

Anyone can share a file with the service account's email, and that email is
visible in sharing lists. So every route above, `GET /api/folders/:id/notes`,
`POST /api/videos/:id/notes`, link previews (`/f/*`, `/v/*`) and `POST
/api/links` serve an item only when at least one holds:

1. Drive's `owners[].emailAddress` includes the host's or a current editor's
   email (case-insensitive).
2. The item is a trusted folder, lies in a trusted Shared Drive (`driveId`),
   or lies inside a trusted folder: `parents` are walked upward at most 10
   levels, with at most 12 Drive look-ups per request (shared by the item's
   check and, for a folder, its listing). Hitting a limit, a cycle or a
   folder the service account cannot read denies. Shared-drive items have no
   owners, so only this rule makes them playable.
3. Membership, for folders shared only as "Anyone with the link" (Drive then
   hides the `parents` of what is inside, so rule 2 cannot connect them): the
   item was returned by a listing (`'<folder>' in parents`: folder page,
   folder notes, link preview, subfolder listing) of a folder that passed
   rule 2 or 3 at that moment. The server records it in D1 (`folder_members
   (item_id, folder_id, seen_at, kind)`, migrations `0011` and `0012`; `kind`
   is `video` or `folder`; every non-shortcut item of the listing, because
   files.list shows a link-shared item's parents while files.get, which the
   item's own check reads, omits them), and the row counts for 30 days after the last listing that saw it
   (rewritten at most once a day). At check time one recursive query follows
   the item's rows upward, at most 10 levels (cycles end there), and joins the
   trusted list itself (`trusted_folders`). If no chain reaches a trusted
   folder, each folder the item was listed in is checked by rule 2 (the walk,
   from the same budget). Subfolders are members too, so a whole link-shared
   tree plays once its pages were opened.
   **`?f=<folderId>`**: when the item fails rules 1–3 and the request names its
   folder, and that folder passes rule 2 or 3 now (a folder merely owned by
   staff does not count), the server lists it (IDs only, at most 5 pages of
   1000, each one of the request's 12 look-ups) and, when the item is there,
   records the row and serves it. A failed confirmation is remembered for 60 s
   per item and folder (per isolate), and a cached denial is retried with `?f`
   only for a signed-in caller and a folder not already tried, so anonymous
   repeats cost no Drive call. Rows are written only by these two paths, from
   Drive's own answer; a client cannot add one (an `f` that is not trusted, or
   that does not hold the item, writes nothing).
   **When a row stops counting:**
   - the trusted root is removed: at once, in every isolate, for chains that
     reach it (the query joins the live list, and cached rule-3 decisions are
     re-checked with one D1 query on each reuse, stream range requests
     included); when the chain ended in a folder trusted by the rule-2 walk,
     that walk result is cached like any other, so another isolate sees the
     removal within 60 s;
   - the item is moved out of (or deleted from) its folder: the next complete
     listing of that folder removes the folder's rows of that kind for items
     it no longer returned (a listing cut at 1000 videos, at 100 subfolders,
     or by a Drive error removes nothing); a subfolder's own rows then lead
     nowhere. If the former folder is not listed again, the row lapses 30 days
     after the last listing that saw it. To stop a moved item at once, open its
     former folder's page in the tool, or remove the root;
   - rows older than 30 days are also purged daily.
   In the isolate that records a row, cached "untrusted" answers for that item
   (and failed confirmations against it) are dropped, so it plays at once;
   other isolates notice within 60 s.

Subrequests of a folder request (free plan: 50): 1 token + 2 files.get + 12
trust look-ups + 1 files.list (videos) + 1 files.list (subfolders) + 27 shortcut look-ups = 44 at most; 46
when Google also rejects the cached token once (a second token and the retried call). `test/trust.test.ts`
counts the worst case (a folder opened through a shortcut, with the token retry) and asserts ≤ 46. Subfolders and the parent are checked after the videos, with what is left
of the 12 look-ups: a subfolder of a folder that is (inside) a trusted folder passes without a look-up, others
pass by their owners; an untrusted subfolder is left out, name included. A folder on the trusted-folder list
gets a parent link only when the parent is on the list too (no walk up from a trusted root). If Drive fails
the subfolder listing or the parent check, the page still loads without them.

**Drive links on the tool's domain** (`src/drive/redirect.ts`, routes in `run_worker_first`): GET
`/drive/folders/<id>`, `/drive/u/<n>/folders/<id>`, `/drive/mobile/folders/<id>`, `/file/d/<id>`,
`/file/d/<id>/view|edit|preview`, `/file/u/<n>/d/<id>…`, `/open?id=<id>`, `/uc?id=<id>`, and the same behind
`/a/<domain>`, answer 302 to `/f/<id>` (folders) or `/v/<id>` (files). The ID is checked with the same rule
as pasted links; the target is always a relative path built from it; the query (`usp`, `resourcekey`, …) is
dropped. `open?id=`/`uc?id=` ask the trusted-sources check for the kind (a folder → `/f`, anything else or any
failure → `/v`, whose page shows the error). Other shapes get the app's not-found page.
`GET /share?url=&text=&title=` (the installed app's Web Share Target, `share_target` in the manifest) does the
same with the first Drive link, or link to this tool, in `url`, `text` or `title`; nothing is stored. The admin
page offers a bookmarklet (`public/admin/bookmarklet.js`) that swaps `drive.google.com`/`docs.google.com` for
the tool's origin in the current address.

A shortcut passes only when the shortcut and its target both pass. Folder
listings drop the entries that do not pass (direct children of a folder that
is itself under a trusted folder pass without a look-up; shortcut targets are
checked with what is left of the request's 12 look-ups, and left out past it;
a shortcut listed past the 27-look-up budget is kept by its own ownership, and
its target is checked when it is opened). Link previews of untrusted items get
the plain shell. On `/links`, an item whose check ran out of look-ups answers
`too_many`, not `not_trusted`. Assigning an editor to a folder ("one editor
per folder") also trusts that folder; when the list is full it stores nothing
and answers 422 `trusted_folders_full`. A shortcut whose own folder and target's
folder both fail needs two "Trust this folder" clicks: after each reload the
page offers the next folder that fails.

Rejection: 403 `{ error: { code: "not_trusted", message, canTrust, ... } }`,
never with the service-account email. From the session only (never a request
flag, never the address): registered staff (a signed-in Google account, not a
guest, whose current role is host or editor; a folder-editor assignment
requires an editor, so it adds nobody) get `canTrust: true, trustFolder: { id,
name, owner } | null` (the rejected folder itself, else the item's first
parent, else, when Drive hides the parents, the request's `?f=` folder but
only when that folder's listing holds the item (at most 5 pages); each only
when the service account can read it; `owner`: the folder's first Drive owner, in
full for the host and masked like `ownerContact` for editors, `null` for shared
drives; `null` → the page points the host to settings and
others to the folder's link). The page asks for confirmation first, naming the
folder and its owner and saying that everything in it becomes playable by
anyone with a link, then trusts it with `POST /api/admin/trusted-folders`. Everyone else gets `canTrust: false,
ownerContact`: the host's email masked on the server (first and last
character of the local part, `•••` between, domain in full: `a•••8@example.com`;
local parts of 1–2 characters keep only the first), or `null` before a host
exists. The unmasked address never appears in their responses.

Caches, per isolate and in memory: the trusted list and host/editor emails
(re-read every 30 s); folder walk results, "too deep" walks (a folder whose
walk passed 10 levels is denied without a walk for later files under it),
per-item allow/deny decisions and stream metadata (so range requests repeat
no look-up). Every decision expires 60 s after the lists it was made from
were read, so a change made in another isolate shows within 60 s. Adding or
removing a trusted folder or an editor, or claiming the host role, clears all
of them in the isolate that made the change, and a check already running then
stores nothing (generation counter). A decision or stream entry that used rule
3 is checked again with one D1 query each time it is reused, and a cached
denial is dropped when the item has since been recorded or the request carries
`?f=`. No KV is used for this.

Storage: table `trusted_folders (folder_id, name, added_by, added_at)`,
migration `0009` (`added_by`: `users.id` of whoever added it); `folder_members`, migrations `0011` and `0012`,
purged daily of rows older than 30 days. The name is the folder's Drive name when added, shown as is.
On upgrade, the migration trusts the folders an install already used: folders
assigned to editors (`folder_editors`), folder links made on `/links`
(`shared_links`), and the folder (`video_folders`) of every video the host or
an editor wrote a note or reply on, or made a link to (an editor not yet bound
to a Google account is matched by email). Folders where only guests or other
accounts wrote notes are not trusted. Not covered: videos the notifications
scan never resolved into `video_folders` (an install that never ran the scan
grandfathers no folders for them), and folders only ever opened. A staff link
to a video trusts that video's whole parent folder.

Accepted links: `/file/d/<id>`, `/drive/folders/<id>`, `/drive/u/N/folders/<id>`,
`open?id=<id>`, `uc?id=<id>`, a bare ID.

## Notes (`src/notes/`)

Tables: `notes`, `tags`, `note_tags`, `deletion_failures` (and reads
`audio_uploads`). Writes need `requireUser` + `rateLimit("notes", 60, 60)`.

`Note = { id, videoId, at, kind: "text" | "audio", body: string | null, status: "open" | "done", author: { id, name, guest }, createdAt, updatedAt, tags: Tag[], audio: Audio | null, canDelete: boolean, canEdit: boolean, canSetStatus: boolean, replies: Reply[] }`

`Reply = { id, noteId, body, author: { id, name }, createdAt, updatedAt, canEdit: boolean, canDelete: boolean }`.
`replies` is oldest first and holds every reply of that note: a note is listed only for people who see it,
and whoever sees a note sees its replies.

`Audio = { url: "/api/audio/<noteId>", mime, duration, size, transcriptStatus: "pending" | "done" | "failed" | "disabled", transcript: string | null }`

`Tag = { id, name, color }`. `color` is a palette key:
`red, orange, amber, green, teal, blue, indigo, purple, pink, gray`.

| Method | Path | Auth | Request | Response |
|---|---|---|---|---|
| GET | `/api/videos/:videoId/notes?tag=<tagId>&status=open\|done` | none | | `{ notes: Note[] }` ordered by `at`; only notes this person may see |
| GET | `/api/folders/:folderId/notes` | none | | `{ folder, videos: Video[], notes: Note[], summary: { [videoId]: { open, urgent, total } }, truncated }`; only notes this person may see |
| POST | `/api/videos/:videoId/notes` | user | `{ at, kind: "text", body }` or `{ at, kind: "audio", audioKey, body? }`, optional `tagIds` | `{ note: Note }` 201. `body` ≤ 5000 chars. For audio: `audioKey` must be an unattached upload by the same user; set its `note_id` |
| PATCH | `/api/notes/:id` | author or host (body, at, tags); author, staff or host (status). Hidden → 404 | `{ body?, at?, status?, tagIds? }` | `{ note }` |
| DELETE | `/api/notes/:id` | author, staff or host. Hidden → 404 | | `{ deleted: 1 }` |
| POST | `/api/notes/delete` | host: any; others only notes they may delete (403 otherwise); ≤20 videos per `ids` request outside `editors` mode (422 `too_many_videos`); `olderThanDays` host only | `{ ids: string[] }` (≤500) or `{ videoId, all: true }` or `{ olderThanDays: 30 \| 60 \| 90 }` | `{ deleted: n }` |
| POST | `/api/notes/status` | user; host: any; others only notes whose status they may change (403 otherwise, nothing changes); ≤20 videos per request outside `editors` mode (422 `too_many_videos`); unknown IDs ignored | `{ ids: string[] (≤500), status: "open" \| "done" }` | `{ updated: n }` |
| POST | `/api/notes/:id/replies` | user who sees the note (guests too). Hidden or missing → 404; `:id` is a reply → 422 if the caller sees it, else 404 | `{ body }` (1..2000 chars, trimmed) | `{ reply: Reply }` 201. Counts toward the same daily and per-video caps as notes (429 / 422). Calls `onReplyCreated` (`src/notify/hooks.ts`) |
| PATCH | `/api/replies/:id` | reply's author or host (403 for others who see it; hidden → 404) | `{ body }` (1..2000) | `{ reply }` |
| DELETE | `/api/replies/:id` | reply's author, host, or staff for the video (403 for others who see it; hidden → 404) | | `{ deleted: 1 }` |
| GET | `/api/tags` | none | | `{ tags: Tag[] }` |
| POST | `/api/tags` | host/editor | `{ name (≤40), color }` | `{ tag }` 201, 409 `tag_exists` |
| PATCH | `/api/tags/:id` | host/editor | `{ name?, color? }` | `{ tag }` |
| DELETE | `/api/tags/:id` | host/editor | | `{ ok }` |
| GET | `/api/admin/usage` | host | | `{ notes, replies, audioFiles, audioBytes, d1Bytes? }` (`notes` excludes replies) |

**Replies:** a reply is a `notes` row with `parent_id` set (migration `0006`), text only, one level,
with its parent's `video_id` and `at_seconds`. It is seen by whoever sees its parent, and by its own author
(who may still edit or delete it through `/api/replies/:id`). Replies are never listed or counted as notes:
the note lists, folder notes and `summary`, the age dry run and `admin/usage` skip
them. `/api/notes/:id` answers 404 for a reply ID; `/api/notes/status` and `/api/notes/delete { ids }`
ignore reply IDs like unknown IDs. Deleting a note (any route, or the daily job) deletes its replies.

**Deletion rule:** deleting a note deletes its `note_tags`, its
`audio_uploads` row, and the stored recording (`env.AUDIO.delete(key)`) in the same
operation. If the store fails, retry once, then insert into `deletion_failures`; the
daily job retries those. The helper is `deleteNotes(env, ids)` in
`src/notes/delete.ts`.

**Daily job** (`src/notes/cron.ts`): if `auto_delete_enabled`, delete notes
older than `auto_delete_days`; retry `deletion_failures`.

## Audio (`src/audio/` and `public/js/audio/`)

Store key: `audio/<randomId>.<ext>`. Upload first, then create the note (`POST /api/videos/:videoId/notes`).

| Method | Path | Auth | Request | Response |
|---|---|---|---|---|
| POST | `/api/audio` | user, `rateLimit("audio", 20, 600)` | raw body, `Content-Type: audio/mp4 \| audio/webm \| audio/ogg \| audio/mpeg`, header `X-Audio-Duration: <seconds>` | `{ audioKey, mime, size, duration }` 201 |
| GET | `/api/audio/:noteId` | none | `Range` supported | audio bytes, 206 for ranges, `Content-Disposition: inline; filename="note-<id>.<ext>"`; with `?download=1` → `attachment` |

Limits: ≤ 3 minutes, ≤ 5 MB, check magic bytes match the declared type.
Transcription with Workers AI Whisper (`@cf/openai/whisper-large-v3-turbo`,
`language: "ar"`) runs in `ctx.waitUntil` after upload when
`transcription_enabled`; result goes to `audio_uploads.transcript`,
status `done` / `failed`, or `disabled` when off. Daily job
(`src/audio/cron.ts`): delete unattached uploads older than 1 day (row and stored recording).

UI component (`public/js/audio/player.js`) exports
`createAudioPlayer(audio: Audio) => HTMLElement` and
`createRecorder({ maxSeconds }) => { element, onDone(cb: (blob, duration, mime) => void) }`,
`uploadRecording(blob, duration, mime) => Promise<{ audioKey, mime, size, duration }>`.
The player does not poll; the watch screen re-fetches notes while a transcript is pending.
Player: play/pause, −5 s, +5 s, speeds 0.75/1/1.25/1.5/2 remembered in
`localStorage["dr.audioSpeed"]`, seekable bar, download, collapsible transcript
or "لا يتوفر نص".

## UI (`public/`, except `public/js/audio/` and `public/admin/`)

Plain ES modules, no build step, no inline scripts or styles (CSP). Arabic (RTL) and English (LTR).

**Languages.** Every interface string is in `public/js/lang/ar.js` and `public/js/lang/en.js` (same keys;
`test/i18n.test.js` checks), read with `t(key, params)` from `public/js/i18n.js`: `{name}` placeholders,
plural objects `{ zero?, one, two?, few?, many?, other }` chosen with `Intl.PluralRules` (`zero` wins for 0),
and a missing key falls back to English, then to the key. Static pages (admin, setup, privacy) carry
`data-i18n` / `data-i18n-attr` keys filled by `public/js/i18n-dom.js`. The language is per device:
`localStorage["dr.lang"]`, else `navigator.language` (`ar*` → Arabic, anything else → English);
`public/js/lang-boot.js` sets `<html lang dir>` before the first paint. The switch («English» / «العربية»)
is in the account menu, on the home page and on the admin and setup pages; it saves the choice, calls
`PUT /api/me/lang` when signed in, and reloads. On load the app also calls `PUT /api/me/lang` when the
account's `lang` differs from the device's, so emails and pushes follow the language last used.
Dates, relative times and plurals use `Intl` with the active locale (Western digits in Arabic). The player
and timeline stay left to right in both languages; the "next video" chevron is on the left in Arabic and on
the right in English. The service worker is registered as `/sw.js?lang=ar|en` for its fallback texts.

| Route | Screen |
|---|---|
| `/` | paste box (a pasted or typed Drive link, even inside a message, shows a card; a link to this tool opens at once), card with «افتح هنا» and «مشاركة الرابط», and for the host and editors «رابط بمعاينة واتساب»; device history in `localStorage["dr.history"]` (max 30) |
| `/f/<folderId>` | back link (to the parent folder when the server sends one, else home), «مشاركة الرابط», subfolders (trusted only) above the folder video list with status, open/urgent counts, "open in Drive" per row |
| `/v/<videoId>?t=<sec>` | player (`/api/videos/:id/stream`), markers bar, notes list with filters, compose box, record button, «مشاركة الرابط» (the clean `/v/<id>`), "open in Drive" |
| `/links` | «روابط المعاينة»: the preview links this person made (host and editors) |
| `/notifications` | the person's notifications (one row each: icon by kind, `text`, session name when the line does not name it, relative time, unread dot; a click marks it read and opens `url`), «علّم الكل مقروءاً», the switch «رسائل البريد» (not for guests), and «إشعارات الجوال» with one control for this device: «تفعيل الإشعارات على هذا الجهاز» (asks the browser, subscribes; the server turns `push_on` on) or «إيقاف الإشعارات على هذا الجهاز» (removes the device; the server turns `push_on` off when no device is left). A bell with the unread count sits in the header for anyone signed in (guests too); the count is refreshed on navigation and when the tab comes back (at most every 30 s), never by a timer |

Shared files for every UI module: `public/js/api.js` exports
`api(path, { method, body })` (adds the CSRF header, parses errors into
`{ status, code, message }`), and `errorText(err)` in `public/js/i18n.js` maps error codes to text (`err.<code>`).
PWA: `public/manifest.webmanifest` (`display: "standalone"`), icons.
Service worker (`public/sw.js`): app shell cache, and Web Push. On `push` it fetches `/api/notifications/latest` and always shows a notification (fallback «لديك إشعار جديد» / "You have a new notification", by its `?lang=`), tagged per session (`dr-f-<folderId>` / `dr-v-<videoId>`) so a session's pushes replace each other; `notificationclick` focuses a tab already on the url, else asks an open tab to route there (`postMessage { type: "dr:open" }`), else opens a window. Only same-origin paths are opened. `pushsubscriptionchange` re-registers the new endpoint.

## Setup and admin (`src/setup/`, `src/admin/`, `public/admin/`)

| Method | Path | Auth | Request | Response |
|---|---|---|---|---|
| POST | `/api/setup/service-account` | host | `{ keyJson: string }` (≤ 10 KB) | `{ email }` after a live token test against Drive; 422 `bad_key` |
| POST | `/api/setup/trusted-folder` | host | `{ folderUrl }` (link or ID) | `{ folders }`, as `POST /api/admin/trusted-folders`. Optional wizard step |
| POST | `/api/setup/company` | host | `{ name (≤80) }` | `{ ok }` |
| POST | `/api/setup/finish` | host | `{ lang?: "ar" \| "en" }` | `{ ok }` sets `setup_complete` when OAuth, host and service account are done (the company name is optional); the first time, `lang` (the wizard's language) becomes `defaultLang` |
| GET | `/api/admin/settings` | host | | `{ companyName, serviceAccountEmail, oauthClientIdSet: bool, transcriptionEnabled, autoDeleteEnabled, autoDeleteDays, editors: string[], notesVisibility: "editors" \| "folder", guestNameRequired, defaultLang: "ar" \| "en", showCompanyName }` |
| PATCH | `/api/admin/settings` | host | any of `{ companyName, transcriptionEnabled, autoDeleteEnabled, autoDeleteDays: 30\|60\|90, notesVisibility: "editors"\|"folder", guestNameRequired, defaultLang: "ar"\|"en", showCompanyName: boolean }` | same as GET |
| POST | `/api/admin/editors` | host | `{ email }` | `{ editors }` |
| DELETE | `/api/admin/editors/:email` | host | | `{ editors }` |
| GET | `/api/admin/trusted-folders` | host | | `{ folders: { id, name, addedAt }[] }` |
| POST | `/api/admin/trusted-folders` | registered staff (host, editors, folder-editor emails), 60/10 min | `{ folderUrl }` (link or ID; a shortcut stores its folder) | host: `{ folders }`; other staff: `{ folder: { id, name } }` (the list stays host-only). Other staff may add at most 20 folders each (they cannot remove any), checked in the same statement as the insert: 422 `trusted_folders_staff_full` past that (re-adding a trusted folder is allowed). 422 `bad_link` (no ID, or not a folder), 404 `not_shared`, 422 `trusted_folders_full` past 200 folders |
| DELETE | `/api/admin/trusted-folders/:folderId` | host, 60/10 min | | `{ folders }` |
| POST | `/api/admin/ai-check` | host | | `{ ok, error? }` runs a 1-second Whisper test |

`defaultLang` (setting `default_lang`; set from the host's language when setup finishes, else `ar`) is the
instance language: link previews (the default
`og:description` «مراجعة فيديو · <company>» / "Video review · <company>" and the `<title>` suffix), and emails,
push texts, notification lines and the unsubscribe page for people whose `users.lang` is `NULL`.

Never return a secret (service-account key, client secret) from any endpoint.
Screens: `/admin/setup` (wizard), `/admin` (settings, tags, deletion tools,
usage counter).


## Shared links (`src/links/`)

The `/links` page («حوّل الروابط») lets the host and editors turn Drive links into tool links with an
optional message for link previews. Table `shared_links` (migration `0005`). Writes use the notes
`writeLimit` (`rateLimit("notes", 60, 60)`); all three routes are host/editor only (401 signed out,
403 guests and members).

`SharedLink = { code, kind: "video" | "folder", targetId, title, note: string | null, url, createdAt }`

| Method | Path | Request | Response |
|---|---|---|---|
| POST | `/api/links` | `{ items: [{ id, kind?, wholeFolder? }] (1..20), note? (≤120 chars after trimming) }` | `{ results: ({ ok: true, id, url, title, kind, code } \| { ok: false, id, code, error })[] }` in item order |
| GET | `/api/links` | | `{ links: SharedLink[] }`: own links, newest first, at most 50 |
| DELETE | `/api/links/:code` | | `{ deleted: 1 }`; own links only, the host any; 404 otherwise, 422 for a malformed code |

- `id` is a Drive ID (the page extracts it from the pasted link). `kind` is the page's guess and is ignored:
  the server reads the item from Drive (shortcuts followed one level) and decides folder vs video.
- `wholeFolder: true` on a video links the video's first Drive parent instead (ignored for folders).
- `url` is a path: `/v/<id>?m=<code>` or `/f/<id>?m=<code>`; `code` is 10 random base64url characters.
  A row is stored even without a message (for the history).
- `note` is flattened to one line (control characters and line breaks become spaces) and trimmed; empty → `null`.
- At most 20 Drive lookups per request (cached per ID). Item errors (`code`, and `error` in the caller's
  language: `users.lang`, else the instance default; the page shows its own text for the code):
  `not_video_or_folder` «ليس فيديو أو مجلداً», `not_shared`, `no_folder` (whole folder asked but the
  video's folder is missing or not shared), `not_trusted` (the item, or for a whole folder the folder,
  is not from a trusted source; see Drive, "Trusted sources"), `drive_error`, `too_many` (lookup budget
  spent; send again).
  Drive not configured → 503 `drive_not_configured` for the whole request.
- Previews (`src/og.ts`): for crawlers, `?m=<code>` matching `^[A-Za-z0-9_-]{10}$` is looked up; when the row
  exists, its `target_id` equals the page's ID and it has a note, `og:description` is the note (escaped,
  ≤120 chars) and `og:url` keeps `?m=`. Otherwise the default description. The app ignores `m`.

Making a link: the home page's link card, for the host and editors, has «رابط بمعاينة واتساب»
(`public/js/ui/preview-link.js`): message with counter and template chips (own templates in
`localStorage["dr-link-templates"]`, max 10, per device), «افتح المجلد كاملاً بدل الفيديو» for a video, and
the result with Share link and Copy. It posts one item to `POST /api/links`.
Screen `/links` «روابط المعاينة» (`public/js/views/links.js`): the history only (copy, delete), and a link to
the home page to make a new one. Reached from the account menu (host and editors) and `/admin`; old `/links`
URLs keep working.

## Notifications (`src/notify/`)

In-app notifications, email through the host's Gmail, and Web Push without payload. Tables in migration
`0007` (`video_folders`, `notify_prefs`, `push_subscriptions`, `notifications`, `notify_runs`). A **session** is
the Drive folder that holds the video. Notifications and emails never carry note or reply text: only names,
counts and session names. The one exception is a reply notification, which shows the first 40 characters of
the recipient's **own** note (read at display time from `note_id`, checked against the recipient as author).

Everything below needs a session (`requireUser`; guests included) and only reads or writes the caller's own
rows. Writes use `writeLimit` (`rateLimit("notes", 60, 60)`) and the usual CSRF header. Guests never get
email (their `emailOn` is always `false`, and setting it is 403).

`Notification = { id, kind: "notes_added" | "edits_done" | "reply", folderId: string | null, folderName: string | null,
videoId: string | null, actors: string[], count: number, createdAt, readAt: number | null, text: string, url: string }`

- `text` is the ready line in the caller's language (`users.lang`, else the instance default `defaultLang`);
  English: "Layla added 4 notes to session "X"", "Notes done on session "X"", "Sami replied to your note: "…"". Arabic: `notes_added` «أضاف ليلى 4 ملاحظات على جلسة "X"», `edits_done`
  «أُنجزت التعديلات على جلسة "X"», `reply` «سامي ردّ على ملاحظتك: "<start of your note>"» (or without the quote
  when the note is gone). Render with `textContent`.
- `url` is a ready path; the UI never builds links itself. `/f/<folderId>/notes` (the session) only for people
  who are staff for that folder: the host, every editor in `editors` mode, the editors assigned to the folder in
  `folder` mode. Everyone else gets `/v/<videoId>`: for `notes_added` the newest
  video with notes for them, for `edits_done` the video of their most recently closed note in the session, and
  for `reply` the video. For those rows `folderId` is `null` and the folder ID appears nowhere (not in the
  email either). `folderName` stays (it is in the text). Reply rows never carry a folder (`folderId` and
  `folderName` are `null`).
- One row per (recipient, kind, session) per scan; one row per reply. The list page shows rows as they come.

| Method | Path | Request | Response |
|---|---|---|---|
| GET | `/api/notifications` | | `{ notifications: Notification[] (newest 50), unread: number }` |
| GET | `/api/notifications/latest` | | `{ title, body, url, tag, unread }`: what the service worker shows on a push |
| POST | `/api/notifications/read` | `{ ids: string[] (1..100) }` or `{ all: true }` | `{ updated, unread }`; other people's IDs are ignored |
| GET | `/api/notify/prefs` | | `Prefs` |
| PUT | `/api/notify/prefs` | `{ emailOn?: boolean, pushOn?: boolean }` (at least one) | `Prefs`; guests sending `emailOn` → 403 `forbidden` |
| GET | `/api/push/key` | | `{ key }` (VAPID public key, base64url, for `applicationServerKey`); 503 `push_not_configured` |
| POST | `/api/push/subscribe` | `{ endpoint, enable?: true }` | 201 `{ ok: true, devices }`; with `enable: true` (only the page's explicit "Turn on notifications on this device") also `push_on` = 1 for the account; without it (the page-load re-claim, the service worker's key renewal) `push_on` is unchanged; 422 `bad_endpoint`; 503 `push_not_configured` |
| DELETE | `/api/push/subscribe` | `{ endpoint }` | `{ deleted: 0 \| 1, devices }` (only the caller's own endpoint; `devices` left) |

`Prefs = { emailOn, pushOn, emailAllowed (false for guests: hide the email switch), emailAvailable (the host
connected Gmail), pushAvailable (VAPID keys exist), devices (this person's push subscriptions) }`.

- `/latest`: sums up the unread rows created within a minute of the newest unread one (one scan, or one
  reply): one row → its own `text`/`url`; several `notes_added` sessions → «أُضيفت ملاحظات على 3 جلسات»;
  several `edits_done` → «أُنجزت التعديلات على 3 جلسات»; a mix → «لديك N إشعارات جديدة» (`url` `/notifications`).
  Nothing unread → `body` «لديك إشعار جديد», `url` `/notifications`. `title` is the company name (or
  «أداة المراجعة»). All in the caller's language, like `text` (English: "Notes added to 3 sessions",
  "You have N new notifications", "You have a new notification", "Review tool").
- Emails go out in each recipient's `users.lang` (else `defaultLang`), with `<html lang dir>` to match; the
  unsubscribe page `/u/<token>` uses the same rule. `tag` is `dr-<id>` for one row, else `dr-notifications`. Signed out → 401 (show the fallback).
- Push: the browser subscribes with `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })`
  and sends only `subscription.endpoint`. Pushes are **empty** (no payload, no encryption keys needed): the
  service worker's `push` handler fetches `/api/notifications/latest` (same origin, credentials) and calls
  `showNotification(title, { body, tag, data: { url } })`; `notificationclick` focuses or opens `data.url`.
- Endpoints must be `https:` on `fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.notify.windows.com` or
  `web.push.apple.com` (no port, no user info), at most 1000 characters. At most 5 devices per person (oldest
  dropped). Re-subscribing an endpoint moves it to the caller (same browser, other account). A 404/410 from the
  push service deletes the subscription; 5 other failures in a row delete it too.
- A guest who signs in with Google keeps their notifications and push subscription (moved with their notes).
- The device subscription follows whoever is signed in. At app start and on every sign-in/out the app re-posts
  the browser's endpoint (`POST /api/push/subscribe` moves it to the current person) or, when the server
  confirms nobody is signed in (401), unsubscribes the browser. When `/latest` answers 401 the service worker
  shows «سجّل الدخول لترى إشعاراتك» and unsubscribes the device. Pushes go only to people with a live session,
  and the daily job deletes the subscriptions of people with none.

**Admin (host only):**

| Method | Path | Response |
|---|---|---|
| GET | `/api/admin/gmail` | `GmailStatus` |
| POST | `/api/admin/gmail/disconnect` | `GmailStatus` (token forgotten and revoked at Google; pending emails → none) |
| GET | `/auth/gmail/connect` | browser navigation: 302 to Google (host only; others → `/admin/?gmail_error=forbidden`, signed out → sign-in) |
| GET | `/auth/callback` (state `g.…`) | Google's answer to the connect request: 302 to `/admin/?gmail=connected` or `/admin/?gmail_error=<reason>` |
| GET | `/auth/gmail/callback` | the same (the former redirect URI; kept for installs that registered it and flows already started) |

`GmailStatus = { connected, sender: string | null, connectedAt: number | null, error: "invalid_grant" | null,
needsReconnect, sentToday, dailyCap: 400, redirectUri }`. `sentToday` counts attempts (the cap is counted before
sending). While `needsReconnect` is true (`error` set) no email is queued (new rows get email `none`) and no token
refresh is tried. `redirectUri` is the sign-in redirect URI (`https://<origin>/auth/callback`), already in the
OAuth client's Authorized redirect URIs: one URI for the whole tool. A connection started before this change
(no `r` in its cookie) uses `https://<origin>/auth/gmail/callback` for the token request. `error: "invalid_grant"`: Google refused the token (revoked, or
the consent screen is still in Testing, which expires it after 7 days): show «اربط من جديد».
Callback `gmail_error` reasons: `cancelled`, `state`, `expired`, `forbidden`, `not_configured`, `token`, `scope`
(gmail.send not granted), `no_refresh_token`, `id_token`.

The connect flow asks for `openid email https://www.googleapis.com/auth/gmail.send` with `access_type=offline`,
`prompt=consent`, PKCE and a single-use state (starting with `g.`, which a sign-in state never does) in an
encrypted `__Host-gmail-oauth` cookie bound to the host's user ID; `/auth/callback` passes a `g.` state to the
Gmail handler. The refresh token is stored encrypted (setting `gmail`, AAD `gmail`); the sender is the ID token's
verified email. The host's own sign-in scope (`openid email profile`) is unchanged.

**Unsubscribe (no sign-in):** every email has `List-Unsubscribe: <https://<origin>/u/<token>>` and
`List-Unsubscribe-Post: List-Unsubscribe=One-Click`. `token = base64url(userId) "." base64url(HMAC-SHA256(k,
"unsub:" userId))`, `k` derived from `ENCRYPTION_KEY` (HKDF). `GET /u/:token` is a small RTL page with a
«أوقف الرسائل» button (form POST to the same URL); `POST /u/:token` sets `email_on = 0` (also the one-click
target). Bad token → 404 page, nothing written. POST is limited to 10 an hour per token (rate-limit key is a
hash of the token, never the IP) → 429 page. Tokens do not expire (they change only if ENCRYPTION_KEY does). `/u/*` is exempt from the CSRF check (the token is the
credential; mail providers post cross-site) and is in `run_worker_first`.

**When rows are made:**
- Scan, cron `0 * * * *`, every hour (`src/notify/scan.ts`): notes (not replies) created since `last_scan_at`, grouped by
  session. A session is sent once its newest new note is 30 minutes old; otherwise it waits, and so does the
  window start. `notes_added`: one row per (staff member, session) with the authors' names and the count, the
  authors themselves excluded. Staff: the host always; mode `editors`: every editor; `folder`: editors
  assigned to that folder. Only
  people who signed in at least once (a `users` row). `edits_done`: an author whose notes in a session were set
  to done since the last scan (`notes.status_at`) and who has no open note left there; once until they write a
  new note there; and not when the author closed their own most recently closed note (`notes.status_by`;
  NULL on old rows counts as someone else). `status_by`/`status_at` are set by `PATCH /api/notes/:id` and
  `POST /api/notes/status` only when the status really changes.
- The scan reads notes up to 2 minutes before it runs (a note still being written is taken next time). A
  window held back more than 7 days is cut; this is logged and recorded in `notify_runs` key `window_cut`.
- Each video's folder is learned from Drive by the scan (`video_folders`), at most 8 `files.get` per run; the
  rest wait for the next run. Not found / no access saves the video without a folder (skipped). A per-file
  failure (400, a malformed answer) does too, retried after a day. A transient error (5xx, 429, rate-limit 403,
  401 after the token retry, network, token, config) stops the lookups and saves nothing: the notes wait for the
  next run, and a video that kept them waiting for more than a day is given up (no folder). A known folder is
  only cleared by "not found / no access".
- Delivery, per person per run: one email for all their pending `notes_added`/`edits_done` rows (if Gmail is
  connected, they are not a guest and `emailOn`), one empty push to each of their devices for all pending rows
  (if `pushOn`). Budgets per run: 20 emails (and 400 a day), 15 pushes; the rest stays pending for the next
  run. The attempt is recorded before sending, so a run that dies after sending never repeats a send more than
  3 times. A failure is retried on the next runs, 3 tries in all, then `failed`.
- Reply (`onReplyCreated`): a `reply` row for the parent's author (not for replying to oneself) and one push
  right away, at most one push per recipient per note every 10 minutes (later replies only get a row). A failed
  push stays pending for the scan.
- The daily job deletes notifications older than 60 days.

Row states (`email_state`, `push_state`): `none` (not wanted or not possible), `pending`, `sent`, `failed`.
They are internal and not returned by the API.

Secrets: `VAPID_PUBLIC` (raw P-256 public key, base64url) and `VAPID_PRIVATE` (PKCS8, base64url), generated by
`scripts/deploy.mjs` / `scripts/dev-secrets.mjs` when missing. Without them push is off (`pushAvailable: false`).
Settings: `gmail` (encrypted refresh token), `gmail_sender`, `gmail_connected_at`, `gmail_error`, `site_origin`
(saved when Gmail is connected and when the host subscribes to push; the scan has no request URL).

Also: `POST /api/notes/delete { videoId, all: true }` by someone who is not staff for the
video also deletes their own replies under other people's notes on that video.
