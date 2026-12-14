// Body of POST /api/links for the home card's "Link with WhatsApp preview" (public/js/ui/preview-link.js).
// Pure; unit-tested in test/link-flow.test.js.

/**
 * @param {{ kind: "folder" | "video", id: string }} item @param {string} note @param {boolean} wholeFolder
 * @returns {{ items: { id: string, kind: string, wholeFolder?: true }[], note?: string }}
 */
export function previewRequest(item, note, wholeFolder) {
  const text = String(note ?? "").trim();
  return {
    items: [{ id: item.id, kind: item.kind, ...(wholeFolder && item.kind === "video" ? { wholeFolder: true } : {}) }],
    ...(text ? { note: text } : {}),
  };
}
