# Drive Review

Drive Review is a web app for reviewing videos stored in Google Drive. Your team opens a Drive folder or
video in the app, watches it on a phone or computer, and leaves text or voice notes pinned to an exact
second. Editors see the notes, reply, and mark them done. It is meant for small teams, agencies and
companies that already keep their videos in Google Drive and want a simple review step without a paid
service. Each copy runs on its owner's own free Cloudflare account, and the data stays in that account.
The interface is in Arabic and English.

<p>
  <img src="docs/screenshots/watch-en.png" width="240" alt="Watch page with the player, timeline and notes">
  <img src="docs/screenshots/folder-en.png" width="240" alt="Folder page with videos and note counts">
  <img src="docs/screenshots/notifications-en.png" width="240" alt="Notifications page">
</p>

The screenshots use the built-in demo data. Folder, video and people names are shown as they are in Drive and are never translated.

[اقرأ هذا الدليل بالعربية](README.ar.md)

## Contents

- [Installation steps](#installation-steps)
- [Installation with Claude Code](#installation-with-claude-code)
- [Installation with Claude chat](#installation-with-claude-chat)

Also: [Features](#features) · [Updating](#updating) · [Costs and limits](#costs-and-limits) ·
[Privacy](#privacy) · [Contributing](#contributing) · [License](#license)

## Installation steps

The whole installation uses free plans only. No step needs a payment card. When Cloudflare or Google offer
a paid plan, a trial or billing, skip it.

It takes about 45 minutes. In the steps below, `<your-subdomain>` is the name you choose for your
Cloudflare address in step 5, and the tool's address is `https://drive-review.<your-subdomain>.workers.dev`.

### 1. Accounts you need

- A Cloudflare account. Sign up at [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up) with an
  email and a password, then confirm the email Cloudflare sends you. The free plan is enough.
- A Google account. This account owns the Google Cloud project, signs in to the tool first and becomes its
  admin. A personal Gmail account or a Google Workspace account both work.

### 2. Install Node.js

1. Open [nodejs.org](https://nodejs.org) and download the version marked **LTS** (version 22.12 or later).
2. Run the installer and keep the default options.
3. Open a terminal: on Windows, open **Command Prompt** from the Start menu; on a Mac, open **Terminal** from
   Applications → Utilities.
4. Type `node --version` and press Enter.

You should see a version number such as `v24.11.0`. If you see "command not found" or "not recognized",
close the terminal, open it again, and repeat the command.

### 3. Download the project

Option A, with Git (needed for easy updates later): install Git from [git-scm.com](https://git-scm.com), then
run:

```sh
git clone https://github.com/Bayan-Alreashy/drive-review.git drive-review
cd drive-review
```

Option B, without Git: on the repository page, click **Code** → **Download ZIP** and unzip the file. The
unzipped folder may be named `drive-review-main`; open that folder and open a terminal in it (on Windows, type
`cmd` in the folder's address bar and press Enter).

Then, in the project folder (`drive-review`, or `drive-review-main` from the ZIP), run:

```sh
npm install
```

You should see `added … packages` at the end, with no line starting with `npm error`. Warnings are normal.

### 4. Sign in to Cloudflare from the terminal

```sh
npx wrangler login
```

A browser page from Cloudflare opens and asks to allow Wrangler to access your account. Click **Allow**.
The terminal should then show `Successfully logged in`. To check, run `npx wrangler whoami`: it shows your
email and your account name.

### 5. Choose your workers.dev address

1. Open [dash.cloudflare.com](https://dash.cloudflare.com) and, in the left menu, click **Compute (Workers)** →
   **Workers & Pages**.
2. If Cloudflare asks you to choose a subdomain, type a short name (letters, numbers and hyphens) and confirm.
   This is `<your-subdomain>`.
3. If Cloudflare offers the Workers Paid plan, skip it. The free plan is enough.

You should see your address `<your-subdomain>.workers.dev` on the Workers & Pages page (in the account
details or under **Subdomain**).

### 6. Deploy the tool

In the project folder, run:

```sh
npm run deploy
```

The command prints six steps (`1/6` to `6/6`). It creates the database (D1) and the storage for voice
recordings (KV), applies the database migrations, deploys the tool, and creates its secret keys.

You should see:

- a line with the tool's address, `https://drive-review.<your-subdomain>.workers.dev`;
- a box with **Setup code: …** and a setup link, `https://drive-review.<your-subdomain>.workers.dev/admin/setup/#code=…`,
  which already contains the code. Copy the link (or the code) to a safe place now. It is shown only once;
- `Done.` at the end.

Open the tool's address in your browser. You should see the home page with the message "The tool isn't set
up yet" and a **Start setup** link.

If you lose the setup code, run `npm run deploy -- --new-setup-code` to get a new one.

### 7. Create a Google Cloud project

1. Open [console.cloud.google.com](https://console.cloud.google.com) and sign in with your Google account.
   Accept the terms if Google asks. If Google offers a free trial or asks for billing details, skip it: this
   project does not need billing.
2. Click the project picker at the top of the page → **New project**. Name it `drive-review` and click
   **Create**.
3. Make sure the new project is selected in the project picker.

You should see `drive-review` in the top bar. Every following Google Cloud step happens in this project.

### 8. Turn on the Google Drive API

1. In the search bar at the top, type **Google Drive API** and open it (APIs & Services → Library).
2. Click **Enable**.

You should see the API page with the status **Enabled** (or a **Manage** button).

### 9. Set up the OAuth consent screen

People see the consent screen when they sign in to the tool with Google.

1. Open the menu → **APIs & Services** → **OAuth consent screen**. Google opens **Google Auth Platform**. Click
   **Get started**.
2. **App information:** App name `Drive Review` (or your company's name), User support email: your email.
   Click **Next**.
3. **Audience:** choose **External**. Click **Next**.
4. **Contact information:** your email. Click **Next**, accept the policy, and click **Create**.
5. Open **Branding**. This step is required: without it Google refuses **Publish app** with "To publish your
   app, you must complete your configuration on the Branding page". Do not upload a logo (a logo needs a
   review by Google). Fill in:
   - Application home page: `https://drive-review.<your-subdomain>.workers.dev`
   - Application privacy policy link: `https://drive-review.<your-subdomain>.workers.dev/privacy`
   - Application terms of service link: `https://drive-review.<your-subdomain>.workers.dev/privacy`
   - Authorized domains: click **Add domain** and enter `<your-subdomain>.workers.dev`

   Click **Save**.
6. Open **Audience**. Under Publishing status, click **Publish app** and confirm.

You should see **Publishing status: In production**. Google does not need to verify the app, because sign-in
asks only for name, email and photo. Do not leave it on **Testing**: in Testing, only listed test users can
sign in, and the email connection (step 15) stops after 7 days.

### 10. Create the OAuth client

1. In Google Auth Platform, open **Clients** → **Create client**.
2. Application type: **Web application**. Name: `drive-review`.
3. Under **Authorized redirect URIs**, click **Add URI** and enter exactly:
   - `https://drive-review.<your-subdomain>.workers.dev/auth/callback`

   Sign-in and the Gmail connection (step 15) both use this one link. Installs made before this change may
   also list `…/auth/gmail/callback`; leave it there, it keeps working.
4. Click **Create**.

You should see a window with the **Client ID** and the **Client secret**. The Client ID looks like
`123456789012-abc123def456ghi789.apps.googleusercontent.com` (digits, a hyphen, letters and digits, then
`.apps.googleusercontent.com`). The Client secret starts with `GOCSPX-` followed by letters, digits and hyphens. Copy both now, or click
**Download JSON**: Google may not show the secret again. The downloaded file (`client_secret_….json`) can be
uploaded as it is in step 2 of the setup wizard. Keep them private; you will enter them only into the setup
wizard.

### 11. Create the service account and its key

The tool reads videos through a service account with view-only access.

1. Open the menu → **IAM & Admin** → **Service Accounts** → **Create service account**.
2. Name: `drive-review`. Click **Create and continue**. Do not add any role. Click **Done**.
3. Click the new service account → **Keys** tab → **Add key** → **Create new key** → **JSON** → **Create**.

You should see a `.json` file downloaded to your computer. Do not put it in the project folder and do not
send it to anyone. You will upload it in the setup wizard and delete it afterwards.

If Google says that key creation is disabled by an organization policy, see
[Key creation is blocked](#key-creation-is-blocked) below.

### 12. Run the setup wizard

Open the setup link from step 6 (or `https://drive-review.<your-subdomain>.workers.dev/admin/setup/`) and
follow the five steps:

1. **Setup code:** with the setup link, the code is checked by itself and the page goes on to step 2. Without
   it, paste the code from step 6 and click **Verify**.
2. **Google sign-in credentials:** click **Upload JSON file** and choose the file from **Download JSON** in
   step 10, or paste the Client ID and the Client secret. The page also shows the redirect link; it must match
   the link you entered in step 10. The file is read in your browser; if its client lacks that exact link, or
   is not a Web application client, the page says so and saves nothing.
3. **Admin:** click **Sign in with Google** and sign in with your account. The first account that signs in
   here becomes the tool's admin (host).
4. **Service account:** choose the `.json` key file from step 11. The tool tests it with Google, stores it
   encrypted, and shows the service account's email. Copy that email. Below it, **Main videos folder link**
   is optional: paste the link of the folder that holds your videos (share it with that email first, as in
   step 13) and click **Save folder and continue**, or click **Skip**. It becomes the first trusted folder
   (see step 13).
5. **Company:** enter your company's name (optional; you can leave it empty and add it later on the admin
   page) and click **Save and finish setup**.

You should see **Setup is complete**. Now delete the `.json` key file from your computer.

The language you used in the wizard becomes the tool's default language (link previews, and emails to people
who have not picked a language). You can change it on the admin page under **Link preview language**.

### 13. Share your Drive folder with the service account

The tool must be able to read the folder. There are two ways:

- **Share it with the service account (recommended).** In Google Drive, right-click the folder that holds your
  videos → **Share**, paste the service account's email (it ends with `.iam.gserviceaccount.com`), choose
  **Viewer**, and click **Share** (or **Send**). If Drive warns that the address cannot receive email, continue.
- **Or set it to "Anyone with the link".** In the folder's **Share** dialog, under General access, choose
  **Anyone with the link** (Viewer). Such a folder works once it is a trusted folder (below). The trade-off:
  anyone who has the link can also open the folder in Drive.

Then:

1. Copy the folder's link from the browser's address bar.
2. Open the tool, paste the link on the home page, and click **Open**.

You should see the folder's videos, and the folders inside it that come from trusted sources. To send it to
your team, click **Share link** on the folder page.

Any Drive link also works with the tool's address in place of `drive.google.com`: for example
`https://drive-review.<your-subdomain>.workers.dev/drive/folders/<id>` opens that folder in the tool.

**Trusted sources.** The service account's email is visible to anyone you share with, and anyone can share
their own files with it. So the tool plays a file only when:

- the admin or an editor owns it in Drive, or
- it is in a **trusted folder** or in a folder inside one (up to 10 levels down).

Files in a shared drive have no owner, so they play only from a trusted folder. Anything else shows "This
file isn't from a trusted source for this tool." Anyone registered in the tool (the admin and the editors),
signed in with Google, sees a **Trust this folder** button on that message. The tool then asks to confirm,
showing the folder's name and its owner in Drive: trust only folders you know, because everything in them
becomes playable by anyone with a link. An editor can add up to 20 folders; only the admin can remove them.
Everyone else sees the admin's email, partly hidden. The tool records who added each folder.

In a folder set to "Anyone with the link", Drive does not tell the tool which folder a file is in. The tool
learns it when it lists a trusted folder: once a trusted folder's page has been opened in the tool, its videos
and the folders inside it (and their videos) play, also from a direct link, for 30 days after the folder was
last opened. A video opened from a folder page carries the folder in its address (`?f=`), so it plays even
before that. Removing the folder from the trusted list stops all of them at once. If you move a video or a
folder out of a trusted folder, open that trusted folder's page in the tool once: the tool then forgets what
is no longer there. Otherwise it keeps playing for up to 30 days. Manage the list on the admin page under **Trusted
folders**: paste a folder link or ID and click **Add**, or click **Remove**. If you shared a folder you do not
own, add it there. After an update, the folders the tool already used stay trusted (see [Updating](#updating)).

### 14. Add editors

Add the editors who edit the videos and act on the notes.

1. Open `https://drive-review.<your-subdomain>.workers.dev/admin/`.
2. Under **Editors**, enter an editor's Google email and click **Add**.

You should see "Editor added." The editor gets access when they sign in to the tool with that email. On the
same page, **Who sees notes** sets who can read the notes (see [Privacy](#privacy)).

### 15. Email notifications (optional)

The tool can send short emails from the admin's Gmail when notes are added (at most 400 a day, no paid
email service).

1. In Google Cloud, search for **Gmail API** and click **Enable**.
2. Check that the redirect link from step 10 (`…/auth/callback`) is in your OAuth client, and that the consent
   screen is **In production** (step 9).
3. In the tool, open `/admin/` → **Email** → **Connect Gmail**, and choose your account.
4. Google warns that it has not verified the app. This is expected, because the app is your own: click
   **Advanced** → **Go to … (unsafe)**, then **Continue**.

You should see **Connected to** with your email on the admin page.

### 16. Phone notifications (optional)

Phone notifications are ready after the deploy; each person turns them on for their own device.

1. On iPhone, first add the tool to the Home Screen: in Safari, tap **Share** → **Add to Home Screen**, then open
   the tool from the Home Screen icon. On Android, use Chrome → ⋮ → **Install app** (optional).
2. In the tool, tap the bell → **Turn on notifications on this device**, and allow notifications.

You should see "On for this device." **Turn off notifications on this device** stops them on that device only.
Daily emails have their own switch on the same page.

### 17. Updating later

See [Updating](#updating).

### Key creation is blocked

Google Workspace organizations often block service-account keys with the policy
`iam.disableServiceAccountKeyCreation`. Either ask your Workspace admin to allow key creation for this
project (IAM & Admin → Organization policies), or create the Google Cloud project with a personal Google
account. The Drive folder can still belong to the Workspace account; you only share it with the service
account's email.

### Other common problems

| What you see | What to do |
|---|---|
| `npm` "cannot be loaded because running scripts is disabled" (Windows PowerShell) | Use **Command Prompt** instead of PowerShell. |
| `wrangler login` says the port 8976 is in use | Close other terminals running `wrangler login`, or run `npx wrangler login --callback-port 8977`. |
| The deploy asks to register a workers.dev subdomain, or fails with a subdomain error | Do step 5, then run `npm run deploy` again. |
| Google shows `Error 400: redirect_uri_mismatch` | The link in step 10 must match exactly, with `https://`, the same subdomain, and no slash at the end. |
| The email connection stopped after a week | The consent screen is on Testing. Publish it (step 9), then click **Connect again** in `/admin/`. |
| The tool says a folder is not shared | Share the folder with the service account's email as Viewer (step 13). |
| The tool says a file isn't from a trusted source | Add its folder under **Trusted folders** in `/admin/`, or click **Trust this folder** on the message while signed in as the admin or an editor (step 13). For a folder set to "Anyone with the link", open the folder's page in the tool once. |
| `npm run deploy` stops with a message about more than one account | Set `CLOUDFLARE_ACCOUNT_ID` to the account ID shown by `npx wrangler whoami`, then run it again (Command Prompt: `set CLOUDFLARE_ACCOUNT_ID=<id>`; Mac: `export CLOUDFLARE_ACCOUNT_ID=<id>`). |
| `npm run deploy` says a Worker named `drive-review` already exists and is not a Drive Review install | Another Worker on the account uses this name. In `wrangler.jsonc`, change `"name"` and `"database_name"` (for example to `drive-review-2` and `drive-review-2-db`), then run `npm run deploy` again. The tool's address becomes `https://drive-review-2.<your-subdomain>.workers.dev`. |
| `fetch failed` or certificate errors from `wrangler` | A VPN, proxy or antivirus is intercepting the connection. Turn it off for the install, then try again. |

## Installation with Claude Code

Claude Code works in your terminal and can run the commands for you: it checks your
computer, installs the project, deploys it, and checks every step. It stops and tells you the steps only you
can do, such as signing in to Cloudflare and Google and the clicks in Google Cloud. You never paste
passwords, keys or secrets into the chat. Open Claude Code in an empty folder and paste this prompt:

```text
Install the Drive Review tool for me on my own free Cloudflare account.
Repository: https://github.com/Bayan-Alreashy/drive-review
If this folder does not contain the project yet, clone it here first.
Then follow the project's AGENTS.md exactly, from the first step to the last.
Talk to me in English. Tell me each step I have to do myself, one at a time, and wait until I confirm.
Never ask me for passwords, keys or secrets in the chat, never add a payment card or a paid plan,
and ask me before you deploy.
```

## Installation with Claude chat

In a chat with Claude (on claude.ai or the Claude app), the assistant cannot run commands on your computer.
It gives you the steps one by one, based on this README, and you carry them out and tell it what you see.
Paste this prompt in a new chat:

```text
I want to install the open-source tool Drive Review on my own free Cloudflare account.
Repository: https://github.com/Bayan-Alreashy/drive-review
Read the repository's README.md ("Installation steps") and guide me through the installation.
Give me one step at a time, tell me exactly what to click or type and what I should see,
and wait until I confirm before the next step. If something goes wrong, help me fix it first.
Never ask me to paste passwords, keys, secrets or the setup code into the chat,
and do not suggest any paid plan or payment card.
```

If Claude cannot open the link, copy the "Installation steps" section of this README into the chat.

## Features

- Watch Drive videos in the browser, on phone or computer, without a download button.
- Text notes and voice notes pinned to a second of the video, with timeline points.
- Voice notes are transcribed to text by Whisper on Cloudflare Workers AI (can be turned off).
- Colored tags, a status per note (open or done), replies, and bulk actions.
- Folder pages with search in video names and note text, and an "All notes" page to copy or print.
- Watching needs no sign-in. Notes are not public: each person sees their own notes, and the admin and editors
  see others' notes as set under **Who sees notes**; a visitor who has not signed in or written a note sees none. Writing uses a Google account
  (identity only, no Drive access), or no account at all: anyone with a link can write notes without signing
  in. The admin decides only whether those writers are asked for a name.
- Link previews in WhatsApp and other apps show the file name and a frame from the video. Staff can add a short
  message to the preview from the link card on the home page; **Preview links** lists the links they made.
- No link conversion: replace `drive.google.com` with the tool's address in any folder or file link. On
  Android, **Share** in the Drive app offers the installed tool; on a computer, the admin page has an
  **Open in Video review** bookmark that does the same on any Drive page.
- **Share link** on folder and video pages (the phone's share sheet, or a copy on a computer).
- Folder pages list the folders inside them (from trusted sources only) and link back to the parent folder.
- Notifications in the tool, by email (from the admin's Gmail), and on phones (Web Push).
- Arabic and English interface; each person picks the language on their own device.
- Installable as an app on the phone's Home Screen.
- Only trusted sources play: files the admin or an editor owns, and files in trusted folders. Files strangers
  share with the tool's email do not play.
- Admin page: company name (shown or hidden in the header), editors, trusted folders, who sees notes, whether
  people writing without an account are asked for a name, tags, transcription, automatic deletion of old notes,
  storage used.
- A file that the tool cannot open shows the sharing steps (with the service account's email) to the admin
  only. Everyone else sees "Couldn't open this file. Ask whoever sent you the link."

## Updating

If you downloaded the project with Git, run in the `drive-review` folder:

```sh
git pull
npm install
npm run deploy
```

If you used the ZIP, download the new ZIP, unzip it, and run `npm install` and `npm run deploy` in the new
folder (it may be named `drive-review-main`). The deploy finds your existing database and storage by name, applies any new database migrations,
and keeps your secrets and settings. It shows a new setup code only if you ask with `--new-setup-code`.

Never change the secret `ENCRYPTION_KEY` in Cloudflare: the stored Google keys could no longer be read.

Since the update that added trusted folders, the tool plays only files the admin or an editor owns, or files
in trusted folders. The update trusts the folders the tool already used: folders assigned to editors, folder
links made on the links page, and the folder of each video the admin or an editor wrote a note on or made a
link to. If a video stops playing, add its folder under **Trusted folders** on the admin page.

## Costs and limits

The tool runs on the free plans of Cloudflare and Google Cloud. When a free limit is reached, the action fails
for the rest of the day; nothing is charged, because no payment method is on file.

| Service | Free limit | In practice |
|---|---|---|
| Workers (requests) | 100,000 a day | More than enough for a team |
| D1 (database) | 5 GB storage, 5 million rows read and 100,000 rows written a day | Millions of text notes |
| KV (voice recordings) | 1 GB storage, 1,000 writes a day | Up to 400 recordings a day (100 per person), each up to 3 minutes and 5 MB |
| Workers AI (transcription) | 10,000 neurons a day | Up to 150 minutes of recordings a day; after that a voice note is saved without text |
| Cron triggers | 5 per account | The tool uses 2 |
| Gmail (email notifications) | The tool sends at most 400 a day | Emails are grouped every hour, never one per note |

If the daily transcription limit is used up, the voice note is still saved and shows "No text available". Google
Drive API and Gmail API have no charge at this use.

## Privacy

- All data (notes, recordings, accounts, settings) is stored in the owner's own Cloudflare account. Nothing is
  sent to the authors of this project.
- Sign-in with Google asks only for name, email and photo. The tool never gets access to anyone's Drive.
- The tool reads videos through the service account, with view-only access to the folders you share with it.
  It plays only files the admin or an editor owns, or files in the trusted folders the admin lists.
- Transcription runs on Cloudflare Workers AI, in the same account. The admin can turn it off.
- Who sees notes: anyone with a link can watch the video, but not everyone sees the notes. On the admin page,
  **All editors** is the default; **Only the folder's editor** is under **Advanced**:

| Mode | Who sees all the notes of a video |
|---|---|
| All editors (default) | Everyone in the editors list |
| Only the folder's editor (Advanced) | The editor the admin assigns to the folder |

The former "Drive file owner" mode was removed; installs that used it switch to **All editors** on update.

In every mode, the admin sees everything, and each author sees their own notes. Everyone else sees the video
without notes. The privacy page of each copy is at `/privacy`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup, the demo mode (`?mock=1`), tests and code
style. To report a security problem, see [SECURITY.md](SECURITY.md). The API is described in
[docs/API.md](docs/API.md).

## License

MIT. See [LICENSE](LICENSE).
