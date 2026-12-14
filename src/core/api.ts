import { Hono } from "hono";
import type { AppEnv } from "./env";
import { safeEqual } from "./crypto";
import { apiError, readJson } from "./http";
import { rateLimit } from "./ratelimit";
import { redirectUri } from "./auth";
import { normLang } from "./i18n";
import { requireUser } from "./session";
import { getBool, getOAuthConfig, getSetting, setSetting, SETTING } from "./settings";
import { hasSetupGrant, hostExists, issueSetupGrant, markSetupCodeUsed, setupCodeUsable } from "./setup-grant";

/** Core endpoints: identity, public config and the setup steps before a host exists. */
export const coreApi = new Hono<AppEnv>();

coreApi.get("/me", (c) => {
  const u = c.get("user");
  return c.json({
    user: u ? { id: u.id, name: u.name, email: u.guest ? null : u.email, picture: u.picture, role: u.role, guest: u.guest, lang: u.lang ?? null } : null,
  });
});

/** Save the interface language on the caller's account (emails and push texts follow it). */
coreApi.put("/me/lang", requireUser, rateLimit("me-lang", 30, 3600), async (c) => {
  const body = await readJson(c);
  const lang = normLang(body?.lang);
  if (!lang) return apiError(c, 422, "invalid_input", "lang must be ar or en");
  await c.env.DB.prepare("UPDATE users SET lang = ? WHERE id = ?").bind(lang, c.get("user")!.id).run();
  return c.json({ lang });
});

/**
 * Public, non-secret configuration the UI needs on every screen. The service account's email is
 * filled in for the host only (only the host shares folders with it); everyone else gets "".
 */
coreApi.get("/config", async (c) => {
  const user = c.get("user");
  const [companyName, saEmail, transcription, complete, guestName, showCompany] = await Promise.all([
    getSetting(c.env, SETTING.companyName),
    getSetting(c.env, SETTING.serviceAccountEmail),
    getBool(c.env, SETTING.transcriptionEnabled),
    getBool(c.env, SETTING.setupComplete),
    getBool(c.env, SETTING.guestNameRequired),
    getBool(c.env, SETTING.showCompanyName),
  ]);
  return c.json({
    companyName: companyName ?? "",
    serviceAccountEmail: user && !user.guest && user.role === "host" ? (saEmail ?? "") : "",
    transcriptionEnabled: transcription,
    setupComplete: complete,
    guestNameRequired: guestName,
    showCompanyName: showCompany,
  });
});

coreApi.get("/setup/status", async (c) => {
  const [oauth, host, sa, company, complete, grant] = await Promise.all([
    getOAuthConfig(c.env),
    hostExists(c.env),
    getSetting(c.env, SETTING.serviceAccountEmail),
    getSetting(c.env, SETTING.companyName),
    getBool(c.env, SETTING.setupComplete),
    hasSetupGrant(c),
  ]);
  return c.json({
    complete,
    hasSetupGrant: grant,
    redirectUri: redirectUri(c.req.url),
    steps: { oauth: !!oauth, host, serviceAccount: !!sa, companyName: !!company },
  });
});

coreApi.post("/setup/verify", rateLimit("setup-verify", 10, 3600), async (c) => {
  const body = await readJson(c);
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  if (!c.env.SETUP_TOKEN) return apiError(c, 503, "not_deployed", "SETUP_TOKEN is missing; run the deploy script");
  if (!token || token.length > 200 || !(await safeEqual(token, c.env.SETUP_TOKEN))) {
    return apiError(c, 403, "bad_setup_token", "Setup code is not correct");
  }
  if (!(await setupCodeUsable(c.env))) {
    return apiError(c, 410, "setup_code_used", "This setup code was already used; create a new one with the deploy script");
  }
  // Recovery use after a host exists consumes the code too.
  if (await hostExists(c.env)) await markSetupCodeUsed(c.env);
  await issueSetupGrant(c);
  return c.json({ ok: true });
});

const CLIENT_ID_RE = /^[0-9]{6,20}-[a-z0-9]{10,64}\.apps\.googleusercontent\.com$/;
const CLIENT_SECRET_RE = /^[A-Za-z0-9_-]{16,80}$/;

/** Save Google sign-in credentials. Allowed with a setup grant, or for the host. */
coreApi.post(
  "/setup/oauth",
  // Permission first, so anonymous calls never reach the (D1-writing) rate limiter.
  async (c, next) => {
    if (c.get("user")?.role !== "host" && !(await hasSetupGrant(c))) {
      return apiError(c, 403, "forbidden", "Enter the setup code first");
    }
    return next();
  },
  rateLimit("setup-oauth", 20, 3600),
  async (c) => {
    const body = await readJson(c);
    const clientId = typeof body?.clientId === "string" ? body.clientId.trim() : "";
    const clientSecret = typeof body?.clientSecret === "string" ? body.clientSecret.trim() : "";
    if (!CLIENT_ID_RE.test(clientId)) return apiError(c, 422, "bad_client_id", "Client ID format is not valid");
    if (!CLIENT_SECRET_RE.test(clientSecret)) return apiError(c, 422, "bad_client_secret", "Client secret format is not valid");
    await setSetting(c.env, SETTING.oauthClientId, clientId);
    await setSetting(c.env, SETTING.oauthClientSecret, clientSecret);
    return c.json({ ok: true });
  },
);
