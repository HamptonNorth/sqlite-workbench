// The database the app had open last, which it opens again next time.

import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./paths.js";

const file = () => join(configDir(), "last-database");

export function rememberDatabase(path) {
  try {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(file(), path);
  } catch { /* only a convenience */ }
}

/** @returns {string|null} its path, or null if there is none or it no longer opens */
export function lastDatabase() {
  try {
    const path = readFileSync(file(), "utf8");
    const db = new Database(path, { readonly: true });
    try { db.query("SELECT count(*) FROM sqlite_master").get(); } finally { db.close(); }
    return path;
  } catch { return null; }
}
