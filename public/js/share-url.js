// Pure helpers of the "Share link" button (public/js/ui/share-link.js); unit-tested in test/share-link.test.js.

/** @param {"folder" | "video"} kind @param {string} id @param {string} origin */
export function shareUrl(kind, id, origin) {
  return `${origin}/${kind === "folder" ? "f" : "v"}/${encodeURIComponent(id)}`;
}

/**
 * Shares or copies. The share sheet is used on touch devices only (on computers it would cover the page).
 * @param {{ url: string, title?: string }} data
 * @param {{ share?: (d: { url: string, title?: string }) => Promise<void>, copy: (s: string) => Promise<boolean>, coarse: boolean }} env
 * @returns {Promise<"shared" | "copied" | "cancelled" | "failed">}
 */
export async function shareOrCopy(data, env) {
  if (env.coarse && typeof env.share === "function") {
    try {
      await env.share(data);
      return "shared";
    } catch (e) {
      if (e && /** @type {any} */ (e).name === "AbortError") return "cancelled";
      /* not allowed here: copy instead */
    }
  }
  return (await env.copy(data.url)) ? "copied" : "failed";
}
