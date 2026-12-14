#!/usr/bin/env node
// Deploys the tool to your own Cloudflare account.
//
//   npx wrangler login        (once)
//   npm run deploy            (first time and every update)
//   npm run deploy -- --new-setup-code   (print a fresh setup code)
//
// It creates the D1 database and the KV namespace (voice recordings) if missing, applies migrations,
// deploys the Worker, and generates the secrets ENCRYPTION_KEY, SETUP_TOKEN and the Web Push keys
// VAPID_PUBLIC / VAPID_PRIVATE (phone notifications).
// Resource IDs go to wrangler.deploy.jsonc, which is git-ignored.
// It stops, changing nothing, if a Worker with the same name already exists on the account and is not a
// Drive Review install (see workerNameConflict in deploy-lib.mjs); change "name" in wrangler.jsonc then.
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { findKvNamespace, isMissingWorker, kvTitleFor, setupLink, workerNameConflict, workerUrlFrom } from "./deploy-lib.mjs";

const CONFIG = "wrangler.deploy.jsonc";
const args = new Set(process.argv.slice(2));
// Run the project's own wrangler with this Node binary: no shell, no npx.
const WRANGLER = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));

function wrangler(argv, { input, quiet, allowFail } = {}) {
  const r = spawnSync(process.execPath, [WRANGLER, ...argv], {
    input,
    encoding: "utf8",
    stdio: [input === undefined ? "inherit" : "pipe", "pipe", "pipe"],
  });
  if (!quiet && r.stdout) process.stdout.write(r.stdout);
  if (r.status !== 0 && allowFail?.(`${r.stdout ?? ""}\n${r.stderr ?? ""}`)) return null;
  if (r.status !== 0) {
    process.stderr.write(r.stderr || "");
    throw new Error(`wrangler ${argv[0]} ${argv[1] ?? ""} failed`);
  }
  return r.stdout;
}

function json(out) {
  const start = out.search(/[[{]/);
  return JSON.parse(out.slice(start));
}

const base = JSON.parse(
  readFileSync("wrangler.jsonc", "utf8")
    .split("\n")
    .filter((l) => !/^\s*\/\//.test(l))
    .join("\n"),
);
const workerName = base.name;
const dbName = base.d1_databases[0].database_name;
const kvTitle = kvTitleFor(workerName);

console.log("1/6 Checking Cloudflare login…");
wrangler(["whoami"], { quiet: true });
// null when the account has no Worker with this name yet.
const workerExists =
  wrangler(["deployments", "list", "--name", workerName, "--json"], { quiet: true, allowFail: isMissingWorker }) !== null;

console.log(`2/6 D1 database "${dbName}"…`);
let db = json(wrangler(["d1", "list", "--json"], { quiet: true })).find((d) => d.name === dbName);
const conflict = workerNameConflict({ workerExists, dbExists: Boolean(db), workerName, dbName });
if (conflict) {
  console.error(`\n${conflict}\n`);
  process.exit(1);
}
if (!db) {
  wrangler(["d1", "create", dbName]);
  db = json(wrangler(["d1", "list", "--json"], { quiet: true })).find((d) => d.name === dbName);
}
if (!db?.uuid) throw new Error("Could not find the D1 database id");

console.log(`3/6 KV namespace "${kvTitle}" (voice recordings)…`);
const findKv = () => findKvNamespace(json(wrangler(["kv", "namespace", "list"], { quiet: true })), workerName, kvTitle);
let kv = findKv();
if (!kv) {
  wrangler(["kv", "namespace", "create", kvTitle], { quiet: true });
  kv = findKv();
}
if (!kv?.id) throw new Error("Could not find the KV namespace id");

base.d1_databases[0].database_id = db.uuid;
base.kv_namespaces[0].id = kv.id;
delete base.$schema;
writeFileSync(CONFIG, JSON.stringify(base, null, 2));

console.log("4/6 Applying database migrations…");
wrangler(["d1", "migrations", "apply", "DB", "--remote", "--config", CONFIG], { input: "y\n" });

console.log("5/6 Deploying the Worker…");
const siteUrl = workerUrlFrom(wrangler(["deploy", "--config", CONFIG]));

console.log("6/6 Secrets…");
const existing = new Set(
  json(wrangler(["secret", "list", "--format", "json", "--config", CONFIG], { quiet: true })).map((s) => s.name),
);
if (!existing.has("ENCRYPTION_KEY")) {
  wrangler(["secret", "put", "ENCRYPTION_KEY", "--config", CONFIG], { input: randomBytes(32).toString("base64"), quiet: true });
  console.log("   ENCRYPTION_KEY created. Never change it: stored keys could no longer be decrypted.");
}
if (!existing.has("SETUP_TOKEN") || args.has("--new-setup-code")) {
  const code = randomBytes(18).toString("base64url");
  wrangler(["secret", "put", "SETUP_TOKEN", "--config", CONFIG], { input: code, quiet: true });
  console.log("\n   ==============================================");
  console.log(`   Setup code: ${code}`);
  if (siteUrl) {
    console.log("   Open this link to start the setup (the code is already in it):");
    console.log(`   ${setupLink(siteUrl, code)}`);
  } else {
    console.log("   Open the site, go to /admin/setup and enter it.");
  }
  console.log("   It is shown only now. Get a new one with:");
  console.log("   npm run deploy -- --new-setup-code");
  console.log("   ==============================================\n");
}
if (!existing.has("VAPID_PUBLIC") || !existing.has("VAPID_PRIVATE")) {
  // Both together: a public key must match its private key. Changing them drops every phone subscription.
  const { pub, priv } = vapidKeys();
  wrangler(["secret", "put", "VAPID_PRIVATE", "--config", CONFIG], { input: priv, quiet: true });
  wrangler(["secret", "put", "VAPID_PUBLIC", "--config", CONFIG], { input: pub, quiet: true });
  console.log("   VAPID_PUBLIC / VAPID_PRIVATE created (phone notifications). Keep them: new keys unsubscribe every phone.");
}
console.log("Done.");

/** Web Push (VAPID) P-256 key pair: public = raw uncompressed point, private = PKCS8; both base64url. */
function vapidKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  return { pub: raw.toString("base64url"), priv: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url") };
}
