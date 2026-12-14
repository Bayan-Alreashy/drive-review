// Pure helpers for scripts/deploy.mjs (tested in test/deploy-lib.test.js).

/** The KV namespace for voice recordings: "<worker name>-audio" ("drive-review-audio" by default). */
export const kvTitleFor = (workerName) => `${workerName}-audio`;

/**
 * This install's KV namespace in `wrangler kv namespace list` output: the exact title, or the
 * "<worker name>-<title>" form older wrangler versions created. Never a partial match, so a namespace of
 * another project on the same account is never adopted.
 */
export function findKvNamespace(list, workerName, title = kvTitleFor(workerName)) {
  return list.find((n) => n.title === title) ?? list.find((n) => n.title === `${workerName}-${title}`);
}

/** The tool's address in `wrangler deploy` output (its workers.dev line), or null. */
export function workerUrlFrom(output) {
  const m = /https:\/\/[a-z0-9.-]+\.workers\.dev\b/i.exec(output ?? "");
  return m ? m[0] : null;
}

/** The ready setup link: the code goes in the fragment, which browsers never send to a server. */
export const setupLink = (url, code) => `${url.replace(/\/+$/, "")}/admin/setup/#code=${code}`;

/** wrangler's output when the Worker does not exist yet (Cloudflare API error 10007). */
export const isMissingWorker = (output) => /\[code: 10007\]/.test(output ?? "");

/**
 * Whether deploying would replace a Worker that is not this install. An install made by this script
 * always has its D1 database (created before the first Worker deploy), so a Worker with this name but
 * without that database is someone else's. Returns the message to stop with, or null to go on.
 */
export function workerNameConflict({ workerExists, dbExists, workerName, dbName }) {
  if (!workerExists || dbExists) return null;
  return [
    `A Worker named "${workerName}" already exists on this Cloudflare account, and it is not a Drive Review`,
    `install (there is no D1 database "${dbName}"). Deploying would replace it, so nothing was changed.`,
    ``,
    `To install Drive Review next to it, open wrangler.jsonc and change "name" (the Worker's name, which is`,
    `also the first part of the tool's address: https://<name>.<your-subdomain>.workers.dev), for example to`,
    `"${workerName}-2", and "database_name" to match (for example "${workerName}-2-db"). Then run`,
    `npm run deploy again. Keep these names for every later update.`,
  ].join("\n");
}
