#!/usr/bin/env node
// Creates .dev.vars (git-ignored) with random local-only secrets for `wrangler dev`,
// and adds the Web Push keys (VAPID_PUBLIC / VAPID_PRIVATE) to an existing one that lacks them.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

/** Web Push (VAPID) P-256 key pair: public = raw uncompressed point, private = PKCS8; both base64url. */
function vapidLines() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  const priv = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url");
  return `VAPID_PUBLIC=${raw.toString("base64url")}\nVAPID_PRIVATE=${priv}\n`;
}

if (existsSync(".dev.vars")) {
  const current = readFileSync(".dev.vars", "utf8");
  if (/^VAPID_PUBLIC=/m.test(current) && /^VAPID_PRIVATE=/m.test(current)) {
    console.log(".dev.vars already exists; leaving it as is.");
  } else {
    appendFileSync(".dev.vars", (current === "" || current.endsWith("\n") ? "" : "\n") + vapidLines());
    console.log("Added VAPID_PUBLIC / VAPID_PRIVATE (phone notifications) to .dev.vars.");
  }
} else {
  const code = randomBytes(18).toString("base64url");
  writeFileSync(".dev.vars", `ENCRYPTION_KEY=${randomBytes(32).toString("base64")}\nSETUP_TOKEN=${code}\n${vapidLines()}`, {
    mode: 0o600,
  });
  console.log(`Created .dev.vars. Local setup code: ${code}`);
}
