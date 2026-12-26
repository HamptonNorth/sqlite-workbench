// Query history kept by the browser, when the server isn't keeping it (--history).
// sessionStorage, so it goes when the browser tab closes: a query can hold
// personal data, and shouldn't outlive the session unasked. One list per database.

const MAX_ENTRIES = 200;
const key = (db) => `sqlite-workbench.history:${db}`;

export function loadHistory(db) {
  try {
    const list = JSON.parse(sessionStorage.getItem(key(db)) || "[]");
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

export function addHistory(db, entry) {
  let list = loadHistory(db);
  // Running the same thing again moves it up rather than listing it twice.
  if (list[0]?.sql === entry.sql && list[0].kind === entry.kind) list.shift();
  list = [entry, ...list].slice(0, MAX_ENTRIES);
  // Out of space: let the older half go.
  while (list.length) {
    try { sessionStorage.setItem(key(db), JSON.stringify(list)); return; }
    catch { list = list.slice(0, Math.floor(list.length / 2)); }
  }
}

export function clearHistory(db) {
  try { sessionStorage.removeItem(key(db)); } catch { /* nothing was stored */ }
}

/** Entries containing every word typed, in the SQL or the error. */
export function searchHistory(list, text) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  return words.length ? list.filter((e) => {
    const hay = `${e.sql}\n${e.error ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  }) : list;
}
