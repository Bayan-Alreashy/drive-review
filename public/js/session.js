// App-wide state: /api/config and the signed-in user (/api/me).
import { call, mockMode, mockSignOut } from "./net.js";

/** @typedef {{ id: string, name: string, email: string | null, picture: string | null, role: "member" | "editor" | "host", guest?: boolean }} User */

const DEFAULT_CONFIG = { companyName: "", serviceAccountEmail: "", transcriptionEnabled: false, setupComplete: true, guestNameRequired: true, showCompanyName: true };

let config = { ...DEFAULT_CONFIG };
/** @type {User | null} */
let user = null;
let loaded = false;
const listeners = new Set();

export async function loadSession() {
  const [cfg, me] = await Promise.allSettled([call("/api/config"), call("/api/me")]);
  if (cfg.status === "fulfilled" && cfg.value) config = { ...DEFAULT_CONFIG, ...cfg.value };
  if (me.status === "fulfilled") user = me.value?.user ?? null;
  loaded = true;
  emit();
}

export const getConfig = () => config;
export const getUser = () => user;
export const isLoaded = () => loaded;

/** Re-checks /api/me (used right before sending, so a session that expired is noticed). */
export async function refreshUser() {
  try {
    const me = await call("/api/me");
    user = me?.user ?? null;
  } catch {
    /* keep last known */
  }
  emit();
  return user;
}

export async function signOut() {
  await call("/auth/logout", { method: "POST" });
  if (mockMode) mockSignOut();
  try {
    // Unsent drafts belong to the person who just signed out.
    for (const k of Object.keys(sessionStorage)) if (k.startsWith("dr.draft:")) sessionStorage.removeItem(k);
  } catch {
    /* storage blocked */
  }
  user = null;
  emit();
}

/** @param {(u: User | null) => void} fn */
export function onUserChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit() {
  for (const fn of listeners) fn(user);
}

export const canModerate = (u = user) => !!u && (u.role === "host" || u.role === "editor");
