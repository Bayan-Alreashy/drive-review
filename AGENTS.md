# Instructions for AI agents installing Drive Review

You are installing Drive Review for its owner (the person you are talking to) on the owner's own free
Cloudflare account, with the owner's own Google Cloud project. Follow these steps in order. Do not skip the
checks. The human version of these steps is the "Installation steps" section of `README.md` (Arabic:
`README.ar.md`); keep both in mind, and point the owner to the matching step when it helps.

## Hard rules

1. Never type, enter or ask for a password, one-time code, Client secret, service-account key, or the contents
   of any `.json` key file. Never ask the owner to paste any of these into the chat. The owner types them only
   into Cloudflare, Google, or the tool's setup wizard in their own browser. If the owner pastes a secret
   into the chat anyway, tell them to rotate it (step 7 for the Client secret, step 8 for a key file;
   `npm run deploy -- --new-setup-code` for the setup code) and do not repeat it.
2. Never add a payment card, start a trial, enable billing, or switch to a paid plan (Workers Paid, Google
   Cloud billing, Google Workspace). If a page offers one, tell the owner to skip it.
3. Never commit or write secrets to the repository: `.dev.vars`, `wrangler.deploy.jsonc`, key files, Client
   IDs and secrets stay out of git. Do not edit `.gitignore` to allow them.
4. Ask the owner and wait for a clear yes before every `npm run deploy` (it creates resources in their
   Cloudflare account and publishes the tool).
5. Never change or delete the Cloudflare secrets `ENCRYPTION_KEY`, `VAPID_PUBLIC` or `VAPID_PRIVATE` after the
   first deploy. Never delete the D1 database or the KV namespace.
6. Do not click, sign in or accept terms on the owner's behalf in Cloudflare or Google. Those steps are the
   owner's.
7. Speak to the owner in their language (Arabic or English, or whatever they use). Give one owner step at a
   time, say what they should see when it worked, and wait for their confirmation.

The setup code printed by the deploy (alone, or inside the setup link) is the one secret you may relay: the
owner needs it once in the setup wizard. Show it to them once and do not store it anywhere. After setup they can replace it with
`npm run deploy -- --new-setup-code`.

## Placeholders

- `<sub>`: the owner's workers.dev subdomain (step 4).
- `<url>`: the tool's address, `https://drive-review.<sub>.workers.dev`, as printed by the deploy.

## Step 0: prerequisites

Run these checks and report the results to the owner in one short message.

| Check | Command | Expected |
|---|---|---|
| Node.js | `node --version` | `v22.12.0` or later (`v24` recommended). If older or missing, ask the owner to install the LTS version from https://nodejs.org, then open a new terminal. |
| npm | `npm --version` | any version printed |
| git | `git --version` | any version. If missing, use the ZIP download (README step 3, option B; the unzipped folder may be named `drive-review-main`, so work in that folder) or ask the owner to install Git from https://git-scm.com. |
| Project | `ls package.json wrangler.jsonc` (Windows: `dir package.json wrangler.jsonc`) | both files exist. If not, clone the repository into the current folder with `git clone https://github.com/Bayan-Alreashy/drive-review.git drive-review`, then `cd drive-review`. |

On Windows, if `npm` fails in PowerShell with "running scripts is disabled", run the commands through
`cmd /c npm …` or ask the owner to use Command Prompt.

## Step 1: install dependencies

```sh
npm ci
```

Expected: ends with `added N packages`, no `npm error`. If `npm ci` fails because the lockfile does not match,
run `npm install`.

Optional local check (no Cloudflare needed): `npm run typecheck` and `npm test` should both pass.

## Step 2: Cloudflare account (owner)

Ask: does the owner have a Cloudflare account? If not, tell them:

- EN: "Open https://dash.cloudflare.com/sign-up, create a free account with your email and a password, and
  confirm the email Cloudflare sends you. Do not add a payment method. Tell me when you are signed in."
- AR: «افتح https://dash.cloudflare.com/sign-up وأنشئ حساباً مجانياً ببريدك وكلمة مرور، ثم أكّد البريد الذي
  يصلك من Cloudflare. لا تضف أي وسيلة دفع. أخبرني حين تدخل إلى حسابك.»

## Step 3: Wrangler login

Check first:

```sh
npx wrangler whoami
```

If it shows an email and an account, skip to step 4. Otherwise run `npx wrangler login` and tell the owner:

- EN: "A Cloudflare page has opened in your browser. Check that it is your account, then click Allow. Tell me
  when the page says you can close it."
- AR: «فُتحت صفحة من Cloudflare في متصفحك. تأكّد أنها حسابك، ثم اضغط Allow. أخبرني حين تقول الصفحة إنه يمكنك
  إغلاقها.»

Verify: `npx wrangler whoami` shows the owner's email.

Failures:

- Port 8976 in use: stop any other `wrangler login`, or run `npx wrangler login --callback-port 8977`.
- The browser cannot reach the callback (remote machine, container, WSL): `npx wrangler login --device` and
  give the owner the URL and code it prints.
- Several accounts listed by `whoami`: ask the owner which one to use and set `CLOUDFLARE_ACCOUNT_ID` to its
  ID for every later command (the deploy script cannot answer an account prompt).

## Step 4: workers.dev subdomain (owner)

The deploy fails if the account has no workers.dev subdomain. Tell the owner:

- EN: "Open https://dash.cloudflare.com, then Compute (Workers) → Workers & Pages. If it asks you to choose a
  subdomain, type a short name (letters, numbers, hyphens) and confirm. Skip any offer of a paid plan. Tell me
  the subdomain you see, the part before .workers.dev."
- AR: «افتح https://dash.cloudflare.com ثم Compute (Workers) ← Workers & Pages. إذا طُلب منك اختيار نطاق فرعي،
  فاكتب اسماً قصيراً من حروف إنجليزية وأرقام وشرطات وأكّده. تجاوز أي عرض لخطة مدفوعة. أخبرني بالنطاق الفرعي
  الظاهر، أي الجزء الذي قبل .workers.dev.»

Record `<sub>`.

## Step 5: deploy

Ask the owner for permission:

- EN: "I am ready to deploy. This creates a free D1 database and a KV namespace in your Cloudflare account,
  applies the database migrations, publishes the tool at https://drive-review.<sub>.workers.dev and creates
  its secret keys. Shall I go ahead?"
- AR: «أنا جاهز للنشر. سيُنشئ هذا قاعدة بيانات D1 ومخزن KV مجانيين في حسابك على Cloudflare، ويطبّق ترحيلات
  قاعدة البيانات، وينشر الأداة على https://drive-review.<sub>.workers.dev، وينشئ مفاتيحها السرية. هل أبدأ؟»

After a yes:

```sh
npm run deploy
```

Before it creates anything, the deploy checks the Worker name (`name` in `wrangler.jsonc`, `drive-review`). If
the account already has a Worker with that name that is not this install (it has no D1 database
`drive-review-db`), the deploy stops, changes nothing, and prints how to rename it. A repeat deploy of the same
install goes on as an update.

Expected output: `1/6` … `6/6`, a line with `https://drive-review.<sub>.workers.dev`, a box with
`Setup code: …` and a setup link `https://drive-review.<sub>.workers.dev/admin/setup/#code=…`, and `Done.`.
Give the owner the setup link (it carries the code) once and tell them to keep it until step 9. If the box
has no link, give them the code.

Verify:

```sh
curl -s https://drive-review.<sub>.workers.dev/api/setup/status
```

Expected JSON: `"complete":false`, `"redirectUri":"https://drive-review.<sub>.workers.dev/auth/callback"`.
A brand-new workers.dev address can take a minute or two to answer; retry before treating it as a failure.

Failures:

- "You need to register a workers.dev subdomain" or a subdomain error: step 4 was not done. Do it, then run
  the deploy again (it is safe to repeat; it reuses existing resources).
- `d1 create` or `kv namespace create` fails: run `npx wrangler d1 list` and `npx wrangler kv namespace list`.
  The free plan allows 10 D1 databases; if the limit is reached, ask the owner which unused database to
  delete in the dashboard (never delete one yourself). Authentication errors mean step 3 is not done.
- "Could not find the D1 database id" or KV id: run the deploy again; if it repeats, check
  `npx wrangler d1 list --json` for a database named `drive-review-db`.
- `fetch failed`, `UNABLE_TO_GET_ISSUER_CERT`, other TLS errors: a VPN, proxy or antivirus is intercepting
  HTTPS. Ask the owner to turn it off for the install, or set `NODE_EXTRA_CA_CERTS` to their company's CA file.
- Setup code lost: `npm run deploy -- --new-setup-code` (ask before running; it redeploys).
- `A Worker named "drive-review" already exists on this Cloudflare account, and it is not a Drive Review
  install`: another Worker uses the name. Ask the owner before changing anything. With a yes, set `name` and
  `database_name` in `wrangler.jsonc` to new values (for example `drive-review-2` and `drive-review-2-db`)
  and deploy again; `<url>` becomes `https://<name>.<sub>.workers.dev`. Keep the new names for every update.

## Step 6: Google Cloud project, Drive API, consent screen (owner)

Give these one at a time (README steps 7, 8 and 9 have the full wording). For each, wait for confirmation.

1. Project. EN: "Open https://console.cloud.google.com, sign in, accept the terms if asked, and skip any free
   trial or billing offer. Click the project picker at the top → New project, name it drive-review, click
   Create, and make sure it is selected in the top bar." AR: «افتح https://console.cloud.google.com وادخل
   بحسابك، ووافق على الشروط إن طُلبت، وتجاوز أي فترة تجريبية أو طلب فوترة. اضغط قائمة المشاريع أعلى الصفحة ←
   New project، وسمّه drive-review، واضغط Create، وتأكّد أنه المختار في الشريط العلوي.»
2. Drive API. EN: "Search for Google Drive API at the top, open it and click Enable. You should see Enabled
   or a Manage button." AR: «ابحث أعلى الصفحة عن Google Drive API وافتحها واضغط Enable. يجب أن تظهر حالة
   Enabled أو زر Manage.»
3. Consent screen. EN: "Open APIs & Services → OAuth consent screen → Get started. App name: Drive Review,
   support email: yours, Audience: External, contact email: yours, accept and Create. Then in Branding (no
   logo) set Application home page to <url>, privacy policy and terms links to <url>/privacy, and add
   Authorized domain <sub>.workers.dev, then Save. Branding is required: without it Google refuses Publish
   app with 'To publish your app, you must complete your configuration on the Branding page'. Finally in
   Audience click Publish app. You should see: In production." AR:
   «افتح APIs & Services ← OAuth consent screen ← Get started. اسم التطبيق Drive Review، وبريد الدعم بريدك،
   وAudience: External، وبريد التواصل بريدك، ثم وافق واضغط Create. بعدها في Branding، بلا شعار، اكتب في
   Application home page العنوان <url>، وفي رابطي السياسة والشروط <url>/privacy، وأضف Authorized domain
   <sub>.workers.dev، ثم Save. وخطوة Branding لازمة، فمن دونها ترفض Google زر Publish app وتقول: To publish
   your app, you must complete your configuration on the Branding page. وأخيراً في Audience اضغط Publish
   app. يجب أن تظهر حالة In production.»

Replace `<url>` and `<sub>` with the real values before you send the text.

The status must be **In production**, not Testing: in Testing only listed test users can sign in, and the
Gmail connection (step 11) is revoked after 7 days. Google does not require verification for these scopes.

## Step 7: OAuth client (owner)

- EN: "In Google Auth Platform → Clients → Create client. Type: Web application, name: drive-review. Under
  Authorized redirect URIs add exactly this one: <url>/auth/callback. Click
  Create. Copy the Client ID and Client secret somewhere private, or click Download JSON (that file can be
  uploaded as it is in step 2 of the setup page). Do not paste them here; you will enter them in the setup page."
- AR: «في Google Auth Platform ← Clients ← Create client. النوع Web application، والاسم drive-review. وتحت
  Authorized redirect URIs أضف هذا الرابط كما هو: <url>/auth/callback. اضغط
  Create. انسخ Client ID وClient secret إلى مكان خاص، أو اضغط Download JSON (ويمكن رفع هذا الملف كما هو في
  الخطوة 2 من صفحة الإعداد). لا تلصقهما هنا، فستُدخلهما في صفحة الإعداد.»

## Step 8: service account and key (owner)

- EN: "Open IAM & Admin → Service Accounts → Create service account. Name: drive-review, Create and continue,
  no roles, Done. Open it → Keys → Add key → Create new key → JSON → Create. A .json file downloads. Keep it
  outside the project folder and do not send it to anyone, including me."
- AR: «افتح IAM & Admin ← Service Accounts ← Create service account. الاسم drive-review، ثم Create and
  continue، بلا أدوار، ثم Done. افتح الحساب ← Keys ← Add key ← Create new key ← JSON ← Create. يُنزَّل ملف
  ‎.json. احفظه خارج مجلد المشروع، ولا ترسله لأحد، ولا لي.»

Failure: "Service account key creation is disabled" (policy `iam.disableServiceAccountKeyCreation`, common
in Google Workspace organizations). Options for the owner: their Workspace admin allows key creation for
this project in IAM & Admin → Organization policies, or they create the project with a personal Google
account and share the Workspace folder with that service account's email.

If the key file ended up inside the project folder, tell the owner to move it out. Never read or open it.

## Step 9: setup wizard (owner)

- EN: "Open the setup link from the deploy (or <url>/admin/setup/). Step 1: with the link the code is checked
  by itself; otherwise enter the setup code and click Verify. Step 2: click Upload JSON file and
  choose the file from Download JSON, or paste the Client ID and Client secret. Step 3: click Sign in with Google with the account that should manage the tool; the first
  account that signs in becomes the admin. Step 4: choose the .json key file; the page shows the service
  account's email; below it, optionally paste the main videos folder link (it becomes the first trusted folder)
  or click Skip. Step 5: enter the company name (optional) and click Save and finish setup. Tell me when you
  see 'Setup is complete', then delete the .json file from your computer."
- AR: «افتح رابط الإعداد الذي ظهر بعد النشر (أو <url>/admin/setup/). الخطوة 1: مع الرابط يُتحقَّق من الرمز تلقائياً،
  ومن دونه اكتب رمز الإعداد واضغط تحقّق. الخطوة 2: اضغط «ارفع ملف JSON» واختر الملف
  المنزَّل من Download JSON، أو الصق Client ID وClient secret. الخطوة 3: اضغط تسجيل الدخول بـ Google بالحساب الذي سيدير الأداة، فأول حساب يدخل يصبح المسؤول. الخطوة
  4: اختر ملف المفتاح ‎.json، فتعرض الصفحة بريد الحساب الآلي، وتحته يمكنك لصق رابط مجلد الفيديوهات الرئيسي (يصبح أول مجلد معتمد) أو الضغط على تخطَّ. الخطوة 5: اكتب اسم الشركة (اختياري) واضغط حفظ وإنهاء
  الإعداد. أخبرني حين تظهر عبارة «اكتمل الإعداد»، ثم احذف ملف ‎.json من جهازك.»

Verify:

```sh
curl -s https://drive-review.<sub>.workers.dev/api/config
```

Expected: `"setupComplete":true`. (The service account's email is sent to the signed-in admin only; the
owner sees it on the admin page.)

Failures:

- `Error 400: redirect_uri_mismatch` at sign-in: the redirect URI in step 7 differs from
  `redirectUri` in `/api/setup/status` (scheme, subdomain, trailing slash). Have the owner fix it in Clients;
  changes can take a few minutes. With the JSON file, the wizard catches this before saving: it names the
  exact URI to add, and the owner adds it in Clients, saves, and downloads the file again.
- "Access blocked" / "app is being tested" at sign-in: the consent screen is still in Testing. Publish it.
- Bad setup code: get a new one with `npm run deploy -- --new-setup-code` (ask first).
- `bad_key` on the key upload: the wrong file (not a service-account key), or the Drive API is not enabled in
  the same project.

## Step 10: share a Drive folder and add editors (owner)

- EN: "In Google Drive, right-click your videos folder → Share, paste the service account's email
  (…@….iam.gserviceaccount.com), choose Viewer and Share. (Or, instead, set the folder's General access to
  Anyone with the link, Viewer: it works once the folder is trusted, but anyone with the link can also open
  it in Drive.) Then open <url>, paste the folder's link on the home
  page and click Open. You should see the folder's videos. Then open <url>/admin/ and, under Editors, add the
  Google email of each editor."
- AR: «في Google Drive اضغط بالزر الأيمن على مجلد الفيديوهات ← Share، والصق بريد الحساب الآلي (المنتهي بـ
  ‎.iam.gserviceaccount.com)، واختر Viewer ثم Share. (أو بدلاً من ذلك اجعل General access للمجلد Anyone with the link بصلاحية Viewer، فيعمل
  بعد اعتماده، لكن كل من لديه الرابط يستطيع أيضاً فتحه في Drive.) بعدها افتح <url> والصق رابط المجلد في الصفحة الرئيسية
  واضغط افتح. يجب أن تظهر فيديوهات المجلد. ثم افتح <url>/admin/ وأضف في قسم المونتيرون بريد Google لكل مونتير.»

Failure: the tool says the folder is not shared → it was shared with another address or not as Viewer, or the
link is to a different folder. Ask the owner to check the folder's Share dialog.

Trusted sources: the tool plays only files the admin or an editor owns, or files inside a folder on the
admin page's **Trusted folders** list (also shared-drive files, which have no owner). If the tool says "This
file isn't from a trusted source", tell the owner to add the folder under Trusted folders in `<url>/admin/`
(or click **Trust this folder** on the message while signed in as the admin or an editor). For a folder set to
Anyone with the link, open the folder's page in the tool once after trusting it: Drive hides which folder its
files are in, and the tool records that when it lists a trusted folder. The button asks for confirmation
(folder name and Drive owner); an editor may add up to 20 folders. A file moved out of a trusted folder keeps
playing until that folder's page is opened again in the tool (at most 30 days). AR: «تعرض الأداة الملفات التي
يملكها المسؤول أو أحد المونتيرين فقط، أو الملفات الموجودة في مجلد معتمد. إذا ظهرت رسالة «هذا الملف خارج
المصادر المعتمدة» فأضف المجلد في قسم المجلدات المعتمدة في ‎<url>/admin/‎، أو اضغط «اعتمد هذا المجلد» على
الرسالة وأنت داخل بحساب المسؤول أو أحد المونتيرين. وإذا كان المجلد متاحاً لكل من لديه الرابط، فافتح صفحته في
الأداة مرة بعد اعتماده.»

After an update (`npm run deploy` applies migration `0009`), folders the install already used stay trusted
(editor folder assignments, folder links from `/links`, folders of videos the admin or editors wrote notes on
or linked). Other videos may stop playing until their folder is added.

## Step 11: optional notifications (owner)

Email (Gmail API, from the admin's Gmail, at most 400 a day):

- EN: "In Google Cloud, search for Gmail API and click Enable. Check that <url>/auth/callback is in the
  OAuth client and the consent screen is In production. Then open <url>/admin/ → Email → Connect Gmail.
  Google will say the app is not verified; that is expected for your own app: click Advanced → Go to … (unsafe)
  → Continue. You should see 'Connected to' and your email."
- AR: «في Google Cloud ابحث عن Gmail API واضغط Enable. تأكّد أن <url>/auth/callback موجود في عميل OAuth،
  وأن شاشة الموافقة In production. ثم افتح <url>/admin/ ← البريد ← اربط Gmail. ستقول Google إن التطبيق غير
  موثّق، وهذا متوقع لأن التطبيق تطبيقك: اضغط Advanced ← Go to … (unsafe) ← Continue. يجب أن تظهر عبارة «مربوط بـ»
  وبعدها بريدك.»

If the connection stops after about 7 days ("Google refused the permission"), the consent screen was in
Testing: publish it and connect again.

Phone notifications need no setup: the deploy created the VAPID keys. Each person taps the bell → "Turn on
notifications on this device". On iPhone the tool must first be added to the Home Screen from Safari.

## Step 12: finish

Tell the owner, in their language:

- the tool's address `<url>` and the admin page `<url>/admin/`;
- to keep the Google Cloud project, the OAuth client and the service account (deleting them breaks sign-in or
  video access);
- how to update: `git pull`, `npm install`, `npm run deploy` in the project folder (README "Updating");
- that anyone with a link can write notes without a Google account (writing without an account cannot be
  turned off); the admin page ("Writing without an account") only decides whether such writers are asked for
  a name;
- that everything runs on free plans and nothing is charged when a limit is reached.

## Local development (only if the owner asks)

`npm run dev:secrets`, `npm run db:migrate:local`, `npm run dev`, then http://localhost:8787/?mock=1 for
demo data. `npm run dev` uses `wrangler dev --local`; do not switch it to remote mode, which needs a
working TLS path to Cloudflare and fails behind VPNs and HTTPS-inspecting antivirus. Workers AI does not run
locally. See `CONTRIBUTING.md`.

## Repository maintainers

`SECURITY.md` sends vulnerability reports to GitHub's private vulnerability reporting. It must be enabled in the
repository: Settings → Code security → Private vulnerability reporting → Enable. See `CONTRIBUTING.md`,
"For maintainers".
