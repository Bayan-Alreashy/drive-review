// "Link with WhatsApp preview" in the home card (host and editors): a message that WhatsApp shows under
// the link's preview, made with POST /api/links. The links made are listed on /links.
import { h, mount, ltr } from "../dom.js";
import { icon } from "../icons.js";
import { errorText, t as tr } from "../i18n.js";
import { call } from "../net.js";
import { copyButton, toast } from "./feedback.js";
import { shareLinkButton } from "./share-link.js";
import { previewRequest } from "../preview-request.js";
import { BUILT_IN, MAX_NOTE, readTemplates, removeTemplate, saveTemplate } from "../link-templates.js";

/** A failed item: the text for its code in this language, else the server's text. */
export function itemError(x) {
  const key = `links.err.${x.code}`;
  const s = typeof x.code === "string" ? tr(key) : key;
  return s !== key ? s : x.error || tr("links.failed");
}

let uid = 0;

/**
 * @param {{ kind: "folder" | "video", id: string, name: string }} item
 * @returns {HTMLElement}
 */
export function previewLinkBlock(item) {
  const n = ++uid;
  const noteId = `preview-note-${n}`;
  const note = h("input", {
    id: noteId,
    type: "text",
    class: "field",
    maxlength: MAX_NOTE,
    dir: "auto",
    autocomplete: "off",
    enterkeyhint: "done",
    "aria-describedby": `${noteId}-count`,
  });
  const counter = h("span", { id: `${noteId}-count`, class: "links__counter" });
  const chips = h("div", { class: "chip-row links__chips" });
  const saveBtn = h("button", { type: "button", class: "btn btn--ghost btn--xs" }, icon("plus", { size: 16 }), tr("links.saveTemplate"));
  const whole = h("input", { type: "checkbox", role: "switch", id: `${noteId}-whole` });
  const wholeRow = item.kind === "video" ? h("label", { class: "check links__switch", for: `${noteId}-whole` }, whole, tr("links.wholeFolder")) : null;
  const go = h("button", { type: "submit", class: "btn btn--primary btn--block" }, icon("link", { size: 18 }), tr("links.create"));
  const result = h("div", { class: "preview-link__result", "aria-live": "polite" });

  const drawCounter = () => {
    counter.textContent = `${note.value.length}/${MAX_NOTE}`;
    const v = note.value.trim();
    saveBtn.disabled = !v || BUILT_IN.includes(v) || readTemplates().includes(v.replace(/\s+/g, " "));
  };
  const drawChips = () => {
    const pick = (text) => {
      note.value = text;
      drawCounter();
      note.focus();
    };
    mount(
      chips,
      BUILT_IN.map((v) => h("button", { type: "button", class: "chip chip--pick links__chip", onclick: () => pick(v) }, v)),
      readTemplates().map((v) =>
        h(
          "span",
          { class: "chip links__chip links__chip--own" },
          h("button", { type: "button", class: "links__chip-pick", onclick: () => pick(v) }, v),
          h(
            "button",
            {
              type: "button",
              class: "links__chip-x",
              "aria-label": tr("links.deleteTemplateLabel", { name: v }),
              title: tr("links.deleteTemplate"),
              onclick: () => {
                removeTemplate(v);
                drawChips();
                drawCounter();
              },
            },
            icon("close", { size: 14 }),
          ),
        ),
      ),
    );
  };
  saveBtn.addEventListener("click", () => {
    const r = saveTemplate(note.value);
    if (r === "saved") toast(tr("links.tplSaved"), { kind: "ok" });
    else if (r === "full") toast(tr("links.tplFull"));
    else if (r === "exists") toast(tr("links.tplExists"));
    else if (r === "failed") toast(tr("links.tplFailed"), { kind: "error" });
    drawChips();
    drawCounter();
  });
  note.addEventListener("input", drawCounter);
  drawCounter();
  drawChips();

  const form = h(
    "form",
    { class: "preview-link__form", novalidate: true },
    h("div", { class: "links__note-head" }, h("label", { for: noteId, class: "paste__label" }, tr("links.noteLabel")), counter),
    note,
    h("div", { class: "links__templates" }, chips, saveBtn),
    wholeRow,
    go,
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    go.disabled = true;
    form.classList.add("is-busy");
    try {
      const r = await call("/api/links", { method: "POST", body: previewRequest(item, note.value, whole.checked) });
      const x = (r.results ?? [])[0];
      if (!x) throw new Error("no result");
      if (!x.ok) {
        mount(result, h("p", { class: "links__bad", role: "alert" }, icon("alert", { size: 16 }), itemError(x)));
        return;
      }
      const url = location.origin + x.url;
      mount(
        result,
        h("p", { class: "preview-link__url" }, ltr(url)),
        h(
          "div",
          { class: "resolve-card__actions" },
          shareLinkButton(() => url, () => x.title, { cls: "btn btn--primary btn--block" }),
          copyButton(() => url, { label: tr("common.copy"), cls: "btn btn--secondary btn--block" }),
        ),
        h("p", { class: "links__hint" }, tr("links.madeHint")),
      );
    } catch (err) {
      const text = err && typeof err === "object" && "code" in err ? errorText(err) : tr("links.failed");
      mount(result, h("p", { class: "links__bad", role: "alert" }, icon("alert", { size: 16 }), text));
    } finally {
      go.disabled = false;
      form.classList.remove("is-busy");
    }
  });

  return h(
    "details",
    { class: "preview-link" },
    h("summary", { class: "preview-link__summary" }, icon("link", { size: 18 }), h("span", null, tr("links.withPreview"))),
    h("div", { class: "preview-link__body" }, form, result),
  );
}
