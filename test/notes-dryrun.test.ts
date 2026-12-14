import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { call, loginAs } from "./helpers";

async function insertNote(id: string, author: string, ageDays: number) {
  const t = Math.floor(Date.now() / 1000) - ageDays * 86_400;
  await env.DB.prepare(
    `INSERT INTO notes (id, video_id, at_seconds, kind, body, author_id, author_name, created_at, updated_at)
     VALUES (?, 'videoDryRun0001', 1, 'text', 'x', ?, 'A', ?, ?)`,
  )
    .bind(id, author, t, t)
    .run();
}

describe("bulk delete dry run", () => {
  it("counts old notes without deleting them; only the host may ask", async () => {
    const host = await loginAs({ sub: "dry-host", email: "dryhost@example.com", role: "host" });
    const member = await loginAs({ sub: "dry-mem", email: "drymem@example.com" });
    await insertNote("dryNote0000000000000001", "dry-mem", 40);
    await insertNote("dryNote0000000000000002", "someone", 40);
    await insertNote("dryNote0000000000000003", "someone", 5);

    const body = JSON.stringify({ olderThanDays: 30, dryRun: true });
    const h = await (await call("/api/notes/delete", { method: "POST", body, jar: host })).json<{ count: number }>();
    expect(h.count).toBe(2);
    const m = await call("/api/notes/delete", { method: "POST", body, jar: member });
    expect(m.status).toBe(403);

    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM notes WHERE video_id = 'videoDryRun0001'").first<{ n: number }>();
    expect(left!.n).toBe(3);
  });
});
