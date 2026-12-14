// Shared fetch wrapper for every UI module. See docs/API.md.

export class ApiError extends Error {
  /** @param {number} status @param {string} code @param {string} message @param {unknown} data */
  constructor(status, code, message, data) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

/**
 * Calls the Worker API. Adds the CSRF header on writes, JSON-encodes plain
 * objects, and throws ApiError({ status, code, message, data }) on failure.
 * @param {string} path
 * @param {{ method?: string, body?: unknown, headers?: HeadersInit, raw?: boolean, signal?: AbortSignal }} [opts]
 */
export async function api(path, opts = {}) {
  const { method = "GET", body, headers, raw = false, signal } = opts;
  const h = new Headers(headers);
  if (method !== "GET" && method !== "HEAD") h.set("X-Requested-With", "drive-review");
  let payload = /** @type {BodyInit | undefined} */ (undefined);
  if (body instanceof Blob || body instanceof ArrayBuffer || body instanceof FormData) {
    payload = body;
  } else if (body !== undefined) {
    h.set("Content-Type", "application/json");
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, { method, headers: h, body: payload, credentials: "same-origin", signal });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    throw new ApiError(0, "network", "Network error", null);
  }
  if (!res.ok) {
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* not JSON */
    }
    const err = data && typeof data === "object" && "error" in data ? data.error : null;
    throw new ApiError(res.status, err?.code ?? `http_${res.status}`, err?.message ?? res.statusText, data);
  }
  if (raw) return res;
  if (res.status === 204) return null;
  return res.json();
}

/** Sign-in URL that returns to the current page (or `returnTo`). */
export function loginUrl(returnTo = location.pathname + location.search) {
  return `/auth/login?return_to=${encodeURIComponent(returnTo)}`;
}
