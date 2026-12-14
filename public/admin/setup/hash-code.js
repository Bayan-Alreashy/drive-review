// The setup code in the link the deploy prints (<url>/admin/setup/#code=<code>). A fragment is never sent
// to the server, so the code stays out of request logs; the wizard clears it from the address at once.

/** @param {string} hash location.hash @returns {string | null} */
export function codeFromHash(hash) {
  const m = /^#code=([A-Za-z0-9_-]{8,200})$/.exec(hash ?? "");
  return m ? m[1] : null;
}
