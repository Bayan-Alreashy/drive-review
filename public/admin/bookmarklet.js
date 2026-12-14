// The "Open in the tool" bookmarklet on the admin page. On a drive.google.com or docs.google.com page it
// swaps the domain for the tool's; the tool's server then redirects Drive paths to /f/<id> or /v/<id>
// (src/drive/redirect.ts). Anywhere else it opens the tool's home. GET only, nothing is sent elsewhere.

/**
 * @param {string} origin  the tool's origin (location.origin): https, or http on localhost
 * @returns {string} a javascript: URL
 */
export function bookmarkletHref(origin) {
  const u = new URL(origin);
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.origin !== origin || !(u.protocol === "https:" || (u.protocol === "http:" && local))) throw new Error("bad origin");
  const o = JSON.stringify(u.origin);
  const code =
    `(function(){var m=/^https:\\/\\/(?:drive|docs)\\.google\\.com(\\/[^#]*)/.exec(location.href);` +
    `location.href=${o}+(m?m[1]:"/");})()`;
  return `javascript:${encodeURIComponent(code)}`;
}
