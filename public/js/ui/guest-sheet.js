// Writing without an account: ask for a name once (if the host wants one),
// then the browser gets a guest session. Google sign-in stays one tap away.
import { h } from "../dom.js";
import { call, goToLogin } from "../net.js";
import { getConfig, getUser, refreshUser } from "../session.js";
import { errorText, getLang, t } from "../i18n.js";

const MAX_NAME = 40;

/**
 * Resolves true once someone can write (already signed in, or just became a
 * guest). Resolves false if the sheet is closed, or after leaving for Google.
 * @param {{ returnTo?: string, beforeGoogle?: () => void }} [o]
 * @returns {Promise<boolean>}
 */
export async function ensureWriter(o = {}) {
  if (getUser()) return true;
  if (await refreshUser()) return true;
  return openGuestSheet(o);
}

/** @param {{ returnTo?: string, beforeGoogle?: () => void }} o */
function openGuestSheet(o) {
  return new Promise((resolve) => {
    const needName = getConfig().guestNameRequired !== false;
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      dialog.close();
      dialog.remove();
      resolve(ok);
    };

    const input = h("input", {
      type: "text",
      class: "field",
      id: "guest-name",
      maxlength: MAX_NAME,
      autocomplete: "name",
      dir: "auto",
      required: needName,
      enterkeyhint: "done",
    });
    const error = h("p", { class: "sheet__error", role: "alert", hidden: true });
    const submit = h("button", { type: "submit", class: "btn btn--primary btn--block" }, t("guest.continue"));

    const form = h(
      "form",
      { class: "sheet__body", method: "dialog", novalidate: true },
      h("h2", { class: "sheet__title", id: "guest-title" }, t("guest.title")),
      needName
        ? h(
            "div",
            { class: "sheet__field" },
            h("label", { for: "guest-name", class: "sheet__label" }, t("guest.nameLabel")),
            input,
            h("p", { class: "sheet__hint" }, t("guest.nameHint")),
          )
        : h("p", { class: "sheet__hint" }, t("guest.deviceHint")),
      error,
      submit,
      h(
        "button",
        {
          type: "button",
          class: "btn btn--ghost btn--block",
          onclick: () => {
            o.beforeGoogle?.();
            finish(false);
            goToLogin(o.returnTo);
          },
        },
        t("guest.orGoogle"),
      ),
    );

    const dialog = h(
      "dialog",
      { class: "sheet", "aria-labelledby": "guest-title" },
      h(
        "button",
        { type: "button", class: "sheet__close btn btn--ghost", "aria-label": t("common.close"), onclick: () => finish(false) },
        "×",
      ),
      form,
    );
    dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      finish(false);
    });
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) finish(false); // tap on the backdrop
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = input.value.replace(/\s+/g, " ").trim();
      if (needName && !name) {
        error.textContent = t("err.name_required");
        error.hidden = false;
        input.focus();
        return;
      }
      submit.disabled = true;
      error.hidden = true;
      try {
        await call("/api/guest", { method: "POST", body: needName ? { name, lang: getLang() } : { lang: getLang() } });
        await refreshUser();
        finish(true);
      } catch (err) {
        // Someone else's tab may have signed in meanwhile.
        if (err?.code === "already_signed_in" && (await refreshUser())) return finish(true);
        error.textContent = errorText(err);
        error.hidden = false;
        submit.disabled = false;
      }
    });

    document.body.appendChild(dialog);
    dialog.showModal();
    if (needName) input.focus();
  });
}

/** Rename sheet for a guest (from the header menu). */
export function renameGuest() {
  const user = getUser();
  if (!user?.guest) return;
  const input = h("input", { type: "text", class: "field", id: "guest-rename", maxlength: MAX_NAME, dir: "auto", value: user.name });
  const error = h("p", { class: "sheet__error", role: "alert", hidden: true });
  const form = h(
    "form",
    { class: "sheet__body", novalidate: true },
    h("h2", { class: "sheet__title", id: "rename-title" }, t("guest.renameTitle")),
    h("div", { class: "sheet__field" }, h("label", { for: "guest-rename", class: "sheet__label" }, t("guest.nameLabel")), input),
    error,
    h("button", { type: "submit", class: "btn btn--primary btn--block" }, t("common.save")),
  );
  const dialog = h(
    "dialog",
    { class: "sheet", "aria-labelledby": "rename-title" },
    h("button", { type: "button", class: "sheet__close btn btn--ghost", "aria-label": t("common.close"), onclick: () => close() }, "×"),
    form,
  );
  const close = () => {
    dialog.close();
    dialog.remove();
  };
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) close();
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = input.value.replace(/\s+/g, " ").trim();
    if (!name) {
      error.textContent = t("err.name_required");
      error.hidden = false;
      return;
    }
    try {
      await call("/api/guest", { method: "PATCH", body: { name } });
      await refreshUser();
      close();
    } catch (err) {
      error.textContent = errorText(err);
      error.hidden = false;
    }
  });
  document.body.appendChild(dialog);
  dialog.showModal();
  input.select();
}
