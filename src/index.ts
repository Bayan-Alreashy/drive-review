import { Hono } from "hono";
import type { AppEnv, Env } from "./core/env";
import { apiError, csrf, securityHeaders } from "./core/http";
import { loadSession, purgeExpiredSessions } from "./core/session";
import { purgeOldMembers } from "./drive/trust";
import { purgeExpiredRateLimits } from "./core/ratelimit";
import { authRoutes } from "./core/auth";
import { coreApi } from "./core/api";
import { guestRoutes } from "./core/guest";
import { routes as driveRoutes } from "./drive/routes";
import { routes as notesRoutes } from "./notes/routes";
import { routes as audioRoutes } from "./audio/routes";
import { routes as setupRoutes } from "./setup/routes";
import { routes as adminRoutes } from "./admin/routes";
import { routes as linksRoutes } from "./links/routes";
import { routes as notifyRoutes } from "./notify/routes";
import { gmailAuthRoutes } from "./notify/gmail";
import { unsubRoutes } from "./notify/unsub";
import { runScan, SCAN_CRON } from "./notify/scan";
import { dailyJob as notifyDaily } from "./notify/cron";
import { dailyJob as notesDaily } from "./notes/cron";
import { dailyJob as audioDaily } from "./audio/cron";
import { withAudioStore } from "./core/audio-store";
import { linkPage } from "./og";
import { driveLinkRedirect, shareTarget } from "./drive/redirect";

const app = new Hono<AppEnv>();

app.use("*", securityHeaders);
app.use("*", async (c, next) => {
  if (!c.env.ENCRYPTION_KEY) return apiError(c, 503, "not_deployed", "ENCRYPTION_KEY is missing; run the deploy script");
  return next();
});
app.use("*", csrf);
app.use("*", loadSession);

app.route("/auth/gmail", gmailAuthRoutes);
app.route("/auth", authRoutes);
app.route("/api", coreApi);
app.route("/api", guestRoutes);
app.route("/api", driveRoutes);
app.route("/api", notesRoutes);
app.route("/api", audioRoutes);
app.route("/api", setupRoutes);
app.route("/api", adminRoutes);
app.route("/api", linksRoutes);
app.route("/api", notifyRoutes);
// Email unsubscribe (token in the path; exempt from the CSRF check, see core/http.ts).
app.route("/u", unsubRoutes);

app.all("/api/*", (c) => apiError(c, 404, "not_found", "No such endpoint"));
app.all("/auth/*", (c) => apiError(c, 404, "not_found", "No such endpoint"));
// Tool links: crawlers get a preview (name + frame), people the app shell.
app.get("/f/:id", (c) => linkPage(c, "folder"));
app.get("/f/:id/*", (c) => linkPage(c, "folder"));
app.get("/v/:id", (c) => linkPage(c, "video"));
// Drive links on this domain ("swap the domain"): /drive/…, /file/…, /open?id=, /a/<domain>/… → /f or /v.
app.on(["GET", "HEAD"], ["/drive/*", "/file/*", "/open", "/uc", "/a/*"], driveLinkRedirect);
// The installed app's share target ("Share" in the Drive app): GET only, opens the shared link.
app.get("/share", shareTarget);
// Anything else is a static asset / SPA route.
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

app.onError((err, c) => {
  console.error("unhandled", err);
  return apiError(c, 500, "internal", "Something went wrong");
});

async function runDaily(env: Env): Promise<void> {
  const jobs: [string, (e: Env) => Promise<void>][] = [
    ["sessions", purgeExpiredSessions],
    ["rate_limits", purgeExpiredRateLimits],
    ["notes", notesDaily],
    ["audio", audioDaily],
    ["folder_members", purgeOldMembers],
    ["notifications", notifyDaily],
  ];
  for (const [name, job] of jobs) {
    try {
      await job(env);
    } catch (err) {
      console.error(`daily job ${name} failed`, err);
    }
  }
}

export { app };

export default {
  fetch(request, env, ctx) {
    return app.fetch(request, withAudioStore(env), ctx);
  },
  async scheduled(controller, env, ctx) {
    // Two triggers (wrangler.jsonc): the daily jobs, and the notifications scan every hour.
    if (controller.cron === SCAN_CRON) {
      ctx.waitUntil(
        runScan(withAudioStore(env)).then(
          () => undefined,
          (err: unknown) => console.error("notify scan failed", err),
        ),
      );
      return;
    }
    ctx.waitUntil(runDaily(withAudioStore(env)));
  },
} satisfies ExportedHandler<Env>;
