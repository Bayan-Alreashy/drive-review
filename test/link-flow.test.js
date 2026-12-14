// One link flow: the home field gives a card (Open / Share link, and for staff a link with a WhatsApp
// preview); /links only lists the links made before. Pure checks of the modules, no DOM.
import { describe, expect, it } from "vitest";
import { previewRequest } from "../public/js/preview-request.js";
import homeSource from "../public/js/views/home.js?raw";
import linksSource from "../public/js/views/links.js?raw";
import previewSource from "../public/js/ui/preview-link.js?raw";
import routerSource from "../public/js/router.js?raw";
import swSource from "../public/sw.js?raw";

const V = "1VideoAlphaAbcdefghij";

describe("previewRequest", () => {
  it("is one item with the trimmed message", () => {
    expect(previewRequest({ kind: "video", id: V }, "  Final cut  ", false)).toEqual({ items: [{ id: V, kind: "video" }], note: "Final cut" });
  });
  it("leaves out an empty message, and asks for the whole folder only for a video", () => {
    expect(previewRequest({ kind: "video", id: V }, "   ", true)).toEqual({ items: [{ id: V, kind: "video", wholeFolder: true }] });
    expect(previewRequest({ kind: "folder", id: V }, "", true)).toEqual({ items: [{ id: V, kind: "folder" }] });
  });
});

describe("home card", () => {
  it("offers Open and Share link, and the preview link for staff only", () => {
    expect(homeSource).toContain("shareLinkButton(");
    expect(homeSource).toContain("previewLinkBlock(");
    expect(homeSource).toMatch(/canModerate\(/);
  });
  it("no longer opens a pasted Drive link before showing the card", () => {
    expect(homeSource).not.toContain("openWhenResolved");
  });
  it("the preview block posts to /api/links", () => {
    expect(previewSource).toContain('"/api/links"');
  });
});

describe("/links", () => {
  it("still exists, and only shows the history", () => {
    expect(routerSource).toMatch(/\\\/links/);
    expect(linksSource).not.toContain("links-input");
    expect(linksSource).not.toContain('method: "POST"');
    expect(linksSource).toContain('call("/api/links"');
  });
  it("the new modules are in the offline shell", () => {
    expect(swSource).toContain("/js/ui/preview-link.js");
    expect(swSource).toContain("/js/preview-request.js");
  });
});
