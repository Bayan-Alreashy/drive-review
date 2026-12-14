import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "../src/core/crypto";
import { hooks } from "../src/notify/hooks";
import { call, loginAs } from "./helpers";

afterEach(() => vi.restoreAllMocks());

describe("onReplyCreated", () => {
  it("is called once per stored reply with the parent and the reply, and not for refused ones", async () => {
    const hook = vi.spyOn(hooks, "onReplyCreated");
    const jar = await loginAs({ sub: "sub-hook-a", email: "hook-a@example.test", name: "A" });
    const other = await loginAs({ sub: "sub-hook-b", email: "hook-b@example.test", name: "B" });
    const id = randomId();
    const t = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      `INSERT INTO notes (id, video_id, at_seconds, kind, body, status, author_id, author_name, created_at, updated_at)
       VALUES (?, 'vidHookAAAAAAAAA', 4, 'text', 'الأصل', 'open', 'sub-hook-a', 'A', ?, ?)`,
    )
      .bind(id, t, t)
      .run();
    const r = await call(`/api/notes/${id}/replies`, { method: "POST", jar, body: JSON.stringify({ body: "ردّي" }) });
    expect(r.status).toBe(201);
    const { reply } = (await r.json()) as { reply: { id: string } };
    expect(hook).toHaveBeenCalledTimes(1);
    const [, , event] = hook.mock.calls[0] as unknown as [unknown, unknown, { parent: Record<string, unknown>; reply: Record<string, unknown> }];
    expect(event.parent).toMatchObject({ id, videoId: "vidHookAAAAAAAAA", authorId: "sub-hook-a", body: "الأصل" });
    expect(event.reply).toMatchObject({ id: reply.id, body: "ردّي", author: { id: "sub-hook-a" } });

    expect((await call(`/api/notes/${id}/replies`, { method: "POST", jar: other, body: JSON.stringify({ body: "x" }) })).status).toBe(404);
    expect(hook).toHaveBeenCalledTimes(1);
  });
});
