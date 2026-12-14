// Device-only history of opened folders and videos: localStorage["dr.history"], max 30, newest first.

const KEY = "dr.history";
const MAX = 30;

/** @typedef {{ kind: "folder" | "video", id: string, name: string, at: number }} HistoryItem */

/** @returns {HistoryItem[]} */
export function readHistory() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "[]");
    if (!Array.isArray(v)) return [];
    return v.filter(
      (x) => x && (x.kind === "folder" || x.kind === "video") && typeof x.id === "string" && typeof x.name === "string",
    );
  } catch {
    return [];
  }
}

function write(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX)));
  } catch {
    /* storage full or blocked: history is a convenience */
  }
}

/** @param {"folder" | "video"} kind @param {string} id @param {string} name */
export function remember(kind, id, name) {
  if (!id) return;
  const list = readHistory().filter((x) => !(x.kind === kind && x.id === id));
  list.unshift({ kind, id, name: name || id, at: Date.now() });
  write(list);
}

export function forget(kind, id) {
  write(readHistory().filter((x) => !(x.kind === kind && x.id === id)));
}

export function clearHistory() {
  write([]);
}

export const toolPath = (kind, id) => (kind === "folder" ? `/f/${encodeURIComponent(id)}` : `/v/${encodeURIComponent(id)}`);
export const driveUrlFor = (kind, id) =>
  kind === "folder"
    ? `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`
    : `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`;
