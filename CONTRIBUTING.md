# Contributing

Bug reports, fixes and translations are welcome. For a larger change, open an issue first and describe what
you want to change and why.

## Development setup

Requirements: Node.js 22.12 or later, and Git. No Cloudflare or Google account is needed for local work.

```sh
npm install
npm run dev:secrets        # creates .dev.vars with random local-only secrets and prints a local setup code
npm run db:migrate:local   # creates the local D1 database
npm run dev                # http://localhost:8787
```

- Demo mode: open http://localhost:8787/?mock=1. The interface runs on built-in demo data (`public/js/mock/`)
  with no Google sign-in, Drive or Cloudflare services. It works only on `localhost`, `127.0.0.1` and `[::1]`.
- `npm run dev` runs `wrangler dev --local`. Workers AI (transcription) does not run locally; test it after a
  deploy to your own account.
- To try the real flow locally, open http://localhost:8787/admin/setup/ with the setup code printed by
  `npm run dev:secrets`, and add `http://localhost:8787/auth/callback` to the redirect URIs of a test OAuth
  client.
- `.dev.vars` and `wrangler.deploy.jsonc` are git-ignored. Never commit them, or any key file.

## Tests

```sh
npm test            # vitest in the Workers runtime (@cloudflare/vitest-plugin), with local D1 and KV
npm run typecheck   # tsc --noEmit
```

Both must pass before a pull request. Tests never call Google or Cloudflare: network calls are mocked. Add a
test with every behaviour change and every bug fix.

## Project layout

- `src/`: the Worker (TypeScript, [Hono](https://hono.dev)). One folder per area (`drive`, `notes`, `audio`,
  `notify`, `links`, `setup`, `admin`) and shared code in `src/core/`.
- `public/`: the web app (plain JavaScript modules, HTML and CSS, no build step).
- `migrations/`: D1 migrations, applied in order by the deploy script.
- `test/`: tests.
- `docs/API.md`: the HTTP API. Update it when you change a route or its response.
- `docs/design/DESIGN.md`: the design rules (colours, type, spacing). Follow them for any UI change.

## Code style

- TypeScript in strict mode (`noUncheckedIndexedAccess` on). No `any` without a comment saying why.
- Keep to the free Cloudflare plan: no bindings or products that need a paid plan or a payment card.
- Keep dependencies few. Discuss a new runtime dependency in an issue first.
- Never return a secret (service-account key, client secret) from an endpoint, and never log one.
- Migrations: never edit a migration that has been released; add a new numbered file instead.
- Match the formatting of the surrounding code (2 spaces, double quotes, semicolons, lines up to about 120
  characters).
- Comments explain why, not what.

## Interface text: both languages are required

The interface is in Arabic and English. Every text a person sees must exist in both.

- Interface strings live in `public/js/lang/ar.js` and `public/js/lang/en.js`, with the same keys in both.
  `test/i18n.test.js` fails if the two files differ in keys, plural forms or placeholders, or if a page uses a
  key that does not exist.
- Text written by the server (emails, push notifications, the unsubscribe page, link previews, error
  messages) is kept next to the code as `{ ar, en }` pairs; see `src/core/i18n.ts`.
- Arabic is Modern Standard Arabic, short and plain. English is plain, in sentence case.
- Check every UI change in both directions (Arabic right-to-left, English left-to-right) and in light and dark
  themes, on a phone width and a desktop width.

## Pull requests

- One topic per pull request, with a short description of what changed and how you tested it.
- Include screenshots for UI changes (both languages).
- Do not include personal data, real email addresses or real Drive IDs in code, tests or screenshots. Use
  `example.com` and `.test` addresses.

## For maintainers

- Private vulnerability reporting must be on, or the **Report a vulnerability** button that
  [SECURITY.md](SECURITY.md) points to does not exist: repository **Settings** → **Code security** →
  **Private vulnerability reporting** → **Enable**.

