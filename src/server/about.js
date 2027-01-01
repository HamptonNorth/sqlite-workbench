// What the About box shows, in the order it's shown: what someone would need to
// know to look into a problem. Nothing from inside the database but its settings.

import { existsSync, statSync } from "node:fs";
import { release } from "node:os";
import { basename } from "node:path";
import { sidecarPath } from "./sidecar.js";
import { BUILD, VERSION } from "./version.js";

const size = (path) => { try { return statSync(path).size; } catch { return 0; } };
const megabytes = (n) => (n < 1e6 ? `${Math.ceil(n / 1e3).toLocaleString("en")} KB` : `${(n / 1e6).toLocaleString("en", { maximumFractionDigits: 1 })} MB`);

// Left out inside another app: where things are on its server isn't for everyone.
const PRIVATE = new Set(["Running as", "Program", "System", "Desktop", "Address", "Process", "Options", "Sidecar"]);

/** @returns {{ version, built, commit, details: [string, string][] }} */
export function about(sqlite, { app, options, url, canWrite = sqlite.canWrite, embedded = false }) {
  const db = sqlite.readonlyDb();
  const pragma = (name) => Object.values(db.query(`PRAGMA ${name}`).get() ?? {})[0];
  const path = sqlite.dbPath, wal = size(`${path}-wal`), sidecar = sidecarPath(path);
  let snapshots = [];
  try { snapshots = sqlite.listSnapshots(); } catch { /* none to count */ }
  const all = {
    version: VERSION, built: BUILD?.date ?? null, commit: BUILD?.commit ?? null,
    details: [
      ["Running as", `${BUILD ? "compiled app" : "source"}, ${app ? "in its own window" : "in a browser"}`],
      ["Program", BUILD ? process.execPath : process.argv[1] ?? ""],
      ["Bun", Bun.version],
      ["SQLite", db.query("SELECT sqlite_version() AS v").get().v],
      ["System", `${process.platform} ${process.arch}, ${release()}`],
      ["Desktop", [process.env.XDG_CURRENT_DESKTOP, process.env.XDG_SESSION_TYPE].filter(Boolean).join(", ") || "none"],
      ["Address", url],
      ["Process", `${process.pid}, up ${Math.floor(process.uptime() / 60)} min`],
      ["Options", options],
      ["Database", embedded ? basename(path) : path],
      ["Size", `${megabytes(size(path))}${wal ? `, plus ${megabytes(wal)} in the WAL file` : ""}`],
      ["Mode", canWrite ? "read / write" : "read-only"],
      ["Journal mode", String(pragma("journal_mode"))],
      ["Page size", `${pragma("page_size")} bytes`],
      ["Encoding", String(pragma("encoding"))],
      ["Schema version", `${pragma("schema_version")} (user_version ${pragma("user_version")})`],
      ["Snapshots", embedded ? String(snapshots.length) : `${snapshots.length} in ${sqlite.snapshotDir}`],
      ["Sidecar", existsSync(sidecar) ? sidecar : "none yet"],
    ],
  };
  return embedded ? { ...all, details: all.details.filter(([k]) => !PRIVATE.has(k)) } : all;
}
