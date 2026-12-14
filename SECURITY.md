# Security policy

## Reporting a vulnerability

Please report security problems privately. Do not open a public issue.

Reports go through GitHub's private vulnerability reporting: on the repository page, open the **Security**
tab and click **Report a vulnerability**. Describe the problem, the steps to reproduce it, and its impact.
Only the maintainers can see the report.

You should get a first answer within 7 days. When a fix is ready, it is released and the advisory is published,
with credit to you if you wish.

## Supported versions

Only the latest version on the default branch is supported. Owners of a copy update it with `git pull` and
`npm run deploy` (see the README, "Updating").

## Scope

In scope: the Worker code (`src/`), the web app (`public/`), the deploy and setup scripts (`scripts/`), and the
setup wizard. For example: access to notes or recordings someone should not see, sign-in or session flaws,
CSRF, XSS, exposure of the stored Google keys or other secrets.

Also in scope: playing, listing or previewing a Drive file that is not from a trusted source (see below).

Out of scope: problems in Cloudflare, Google or other third-party services themselves, and attacks that need
access to the owner's Cloudflare or Google account.

## How secrets are handled

- The service-account key and the OAuth client secret are stored encrypted (AES-256-GCM) in D1. The encryption
  key is a Cloudflare secret (`ENCRYPTION_KEY`) created by the deploy script, and is never in the code.
- No endpoint returns a stored secret.
- `.dev.vars`, `wrangler.deploy.jsonc` and key files are git-ignored.

## Trusted sources

Anyone can share files with the service account's email, which is visible in Drive sharing lists. So the
tool serves a Drive item (resolves, lists, streams, shows a thumbnail or a link preview of it) only when the
admin or a current editor owns it, or when it is, or lies inside, a folder on the admin's **Trusted folders**
list (parents walked at most 10 levels). Shared-drive items have no owners and play only from a trusted
folder. Anything else answers 403 `not_trusted`, without the service-account email. Only the admin and the
editors, decided from the signed-in session, are offered the folder to trust (after a confirmation naming the
folder and its owner; an editor may add at most 20); everyone else gets the admin's email masked on the
server. Folders shared as "Anyone with the link" hide their files' parents, so the tool records which items a
trusted folder's listing returned (D1). Known window: an item moved out of a trusted folder keeps playing
until that folder is listed again in the tool, or at most 30 days after it was last listed; removing the
trusted root stops it at once. Details: `docs/API.md`, "Trusted sources".
