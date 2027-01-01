// The SQLite layer. Everything that touches bun:sqlite lives here, so a future
// Node port (better-sqlite3 / node:sqlite) only has to reimplement this file.
//
// SAFETY MODEL - read this before changing anything here.
//
// The permission boundary is the CONNECTION, not string-matching on the SQL.
// A read-only user runs on a handle opened { readonly: true }, so SQLite itself
// rejects any write - no amount of creative SQL ("WITH x AS (...) DELETE", a
// PRAGMA, a trigger) can get past it. Statement sniffing elsewhere exists only
// to give a friendly error and to pick read-vs-write intent; it is NEVER the
// security control.
//
// Two processes, one file: this tool is a SECOND process writing a file the
// host app also writes. SQLite is single-writer, so we require WAL (warn loudly
// if it isn't; never flip someone's journal mode silently) and set a
// busy_timeout so a write waits for the app's write instead of erroring.

import { Database } from "bun:sqlite";
import { DatabaseSync, backup } from "node:sqlite";   // for what bun:sqlite has no equivalent of
import { resolve, dirname, basename, join } from "node:path";
import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";

export const DEFAULT_BUSY_TIMEOUT_MS = 5000;
export const DEFAULT_SNAPSHOT_KEEP = 10;

// Monotonic suffix so two snapshots taken in the same millisecond can't collide
// on a filename (VACUUM INTO fails if the target already exists).
let _snapSeq = 0;

// before-<when>-<seq>-<database file>.sqlite. The name matters: databases in one
// folder share a snapshot folder, and restoring another's would be a disaster.
// Files from older versions have no database in their name.
const SNAPSHOT = /^before-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z-\d{4}(?:-(.+))?\.sqlite$/;

const q = (name) => `"${name.replaceAll('"', '""')}"`;
const str = (s) => `'${s.replaceAll("'", "''")}'`;

// Objects that are plumbing rather than data worth querying. sqlite_% is filtered
// in SQL; the sidecar workbench file (if it ever lands in the same dir) and these
// names are filtered here. PRESENTATIONAL ONLY - hiding a name is not access
// control, both are still queryable by anyone who types the name.
const DEFAULT_HIDDEN = new Set(["sqlite_sequence", "sqlite_stat1"]);

// Read the persistent journal mode WITHOUT changing it. Done on a throwaway
// readonly handle so probing can't have a side effect.
function probeJournalMode(path) {
  const probe = new Database(path, { readonly: true });
  try {
    const row = probe.query("PRAGMA journal_mode").get();
    return String(row?.journal_mode ?? "").toLowerCase();
  } finally {
    probe.close();
  }
}

/**
 * Open the workbench's connections to a SQLite file.
 *
 * @param {object} opts
 * @param {string} opts.dbPath      path to the target .sqlite file
 * @param {boolean} [opts.write]    whether a read/write handle may be opened
 * @param {boolean} [opts.setWal]   explicit opt-in to flip journal mode to WAL
 * @param {number} [opts.busyTimeout]
 * @param {Iterable<string>} [opts.hidden] extra table names to hide from listings
 * @returns handles + metadata; nothing is opened lazily until first use.
 */
export function openSqlite({
  dbPath,
  write = false,
  setWal = false,
  busyTimeout = DEFAULT_BUSY_TIMEOUT_MS,
  hidden = [],
  snapshotDir = null,
  snapshotKeep = DEFAULT_SNAPSHOT_KEEP,
} = {}) {
  const path = resolve(dbPath), unlisted = new Set([...DEFAULT_HIDDEN, ...hidden]);
  const snapDir = snapshotDir ? resolve(snapshotDir) : join(dirname(path), "sql-snapshots");

  let journalMode = probeJournalMode(path);

  // --set-wal is the ONLY path that changes the file's journal mode, and it is
  // an explicit user opt-in. WAL is persistent, so a writable handle is needed.
  if (setWal && journalMode !== "wal") {
    const rw = new Database(path, { readwrite: true });
    try {
      const row = rw.query("PRAGMA journal_mode = WAL").get();
      journalMode = String(row?.journal_mode ?? "").toLowerCase();
    } finally {
      rw.close();
    }
  }

  // A second, READONLY handle. This is the real gate for read-only users:
  // SQLite refuses any write on it regardless of the SQL. Lazy so a DB that's
  // never queried pays nothing.
  //
  // An app may restore a backup by putting another file in this one's place. The
  // handle would go on reading the old file, so it is opened again.
  let _ro = null, _roFile;
  const whichFile = () => { try { const s = statSync(path); return `${s.dev}:${s.ino}`; } catch { return _roFile; } };
  function readonlyDb() {
    const file = whichFile();
    if (_ro && file !== _roFile) { _ro.close(); _ro = null; }
    if (!_ro) {
      _roFile = file;
      _ro = new Database(path, { readonly: true });
      _ro.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
    }
    return _ro;
  }

  // Compile a statement without running it, and report what SQLite says about it.
  // On a throwaway readonly handle: some pragmas take effect while being
  // compiled, and those mustn't stick to the long-lived connection.
  function inspect(sql) {
    const probe = new Database(path, { readonly: true });
    try {
      probe.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
      const stmt = probe.prepare(sql);
      const info = { readonly: stmt.readonly, reader: stmt.reader, params: stmt.paramsCount };
      stmt.finalize();
      return info;
    } finally {
      probe.close();
    }
  }

  // How SQLite would run a statement, without running it. Also on a throwaway
  // handle, for the same reason.
  function plan(sql) {
    const probe = new Database(path, { readonly: true });
    try {
      probe.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
      return probe.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => ({ id: r.id, parent: r.parent, detail: r.detail }));
    } finally {
      probe.close();
    }
  }

  // Which table column each result column is read from; null if it's computed.
  function origins(sql) {
    const probe = new DatabaseSync(path, { readOnly: true });
    try {
      return probe.prepare(sql).columns().map((c) =>
        (c.database === "main" && c.table && c.column ? { table: c.table, column: c.column } : null));
    } finally {
      probe.close();
    }
  }

  // The read/write handle. Only reachable when the process was started --write,
  // so a read-only deployment can't even open a writable connection.
  let _rw = null;
  function writeDb() {
    if (!write) throw new Error("write access is disabled (start with --write)");
    if (!_rw) {
      _rw = new Database(path, { readwrite: true });
      _rw.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
      _rw.exec("PRAGMA foreign_keys = ON");
    }
    return _rw;
  }

  // ---- pre-write snapshots -------------------------------------------------
  // Before a statement is COMMITTED, the whole database is copied with
  // VACUUM INTO, giving an exact restore point for that one statement. Per
  // COMMIT (not per session): writes are rare and deliberate, VACUUM INTO of a
  // small DB is milliseconds, and a per-commit snapshot lets you undo exactly
  // the statement that went wrong. Dry runs are NOT snapshotted - they roll back
  // and change nothing, so there is nothing to restore to.
  //
  // Runs on the write handle and OUTSIDE any transaction (VACUUM can't run in
  // one); handleRun calls this before BEGIN. Throws if the snapshot can't be
  // taken, so the caller can FAIL CLOSED and not do the risky write.
  //
  // Follow it with pruneSnapshots() once the change is in, or dropSnapshot() if
  // nothing was changed after all: failed attempts mustn't push out real ones.
  function takeSnapshot() {
    mkdirSync(snapDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = join(snapDir, `before-${stamp}-${String(++_snapSeq).padStart(4, "0")}-${basename(path)}.sqlite`);
    writeDb().exec(`VACUUM INTO ${str(file)}`);
    return file;
  }
  function pruneSnapshots() {   // this database's only
    try { for (const s of listSnapshots().slice(snapshotKeep)) unlinkSync(join(snapDir, s.file)); }
    catch { /* housekeeping - never fail the write over it */ }
  }
  function dropSnapshot(file) {
    try { unlinkSync(file); } catch { /* it's only clutter */ }
  }

  // This database's snapshots, newest first. `known` holds the names our own audit
  // trail recorded, which is how one from an older version proves it's ours.
  function listSnapshots(known = new Set()) {
    let files;
    try { files = readdirSync(snapDir); } catch { return []; }
    return files.sort().reverse().flatMap((file) => {
      const m = SNAPSHOT.exec(file);
      if (!m || (m[6] === undefined ? !known.has(file) : m[6] !== basename(path))) return [];
      return [{ file, at: `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`, size: statSync(join(snapDir, file)).size }];
    });
  }

  function snapshotPath(file, known) {
    if (!listSnapshots(known).some((s) => s.file === file)) throw new Error("There's no such snapshot of this database.");
    return join(snapDir, file);
  }

  // What restoring a snapshot would change, table by table. A row that was edited
  // since counts once each way: the new version goes, the old one comes back.
  function compareSnapshot(file, known) {
    const from = snapshotPath(file, known);
    const db = new Database(path, { readonly: true });
    try {
      db.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
      db.exec(`ATTACH ${str(from)} AS snap`);
      const tables = (schema) => new Set(db.query(`PRAGMA ${schema}.table_list`).all()
        .filter((t) => t.schema === schema && (t.type === "table" || t.type === "virtual") && !t.name.startsWith("sqlite_")).map((t) => t.name));
      const columns = (schema, t) => db.query(`PRAGMA ${schema}.table_xinfo(${q(t)})`).all().filter((c) => c.hidden !== 1).map((c) => c.name);
      const count = (sql) => db.query(`SELECT count(*) AS n FROM ${sql}`).get().n;

      const now = tables("main"), then = tables("snap"), out = [];
      for (const name of [...new Set([...now, ...then])].sort()) {
        const t = { name, now: null, then: null };
        if (now.has(name)) t.now = count(`main.${q(name)}`);
        if (then.has(name)) t.then = count(`snap.${q(name)}`);
        if (now.has(name) && then.has(name)) {
          const cols = columns("main", name);
          if (cols.join("\0") !== columns("snap", name).join("\0")) t.columnsDiffer = true;
          else {
            // Byte for byte: a NOCASE column would call 'ann' and 'Ann' the same.
            const list = cols.map((c) => `${q(c)} COLLATE BINARY`).join(", ");
            const missing = (a, b) => count(`(SELECT ${list} FROM ${a}.${q(name)} EXCEPT SELECT ${list} FROM ${b}.${q(name)})`);
            t.removed = missing("main", "snap");
            t.returned = missing("snap", "main");
            if (!t.removed && !t.returned && t.now === t.then) continue;
          }
        }
        out.push(t);
      }
      const others = (a, b) => db.query(`
        SELECT type, name FROM (SELECT type, name, sql FROM ${a}.sqlite_master EXCEPT SELECT type, name, sql FROM ${b}.sqlite_master)
        WHERE type <> 'table' AND name NOT LIKE 'sqlite_%'`).all().map((o) => `${o.type} ${o.name}`);
      return { tables: out, others: [...new Set([...others("main", "snap"), ...others("snap", "main")])] };
    } finally {
      db.close();
    }
  }

  // Put a snapshot back, with SQLite's own backup: the whole file changes in one
  // transaction, and an app that has the database open just sees new contents.
  // The current state is snapshotted first, so a restore can itself be undone.
  async function restoreSnapshot(file, known) {
    const from = snapshotPath(file, known);
    const db = writeDb();
    const check = new Database(from, { readonly: true });
    try {
      const { quick_check: verdict } = check.query("PRAGMA quick_check").get();
      if (verdict !== "ok") throw new Error(`That snapshot is damaged, so nothing was restored: ${verdict}`);
    } finally { check.close(); }

    // Goes up when anyone else commits. If the app writes after our snapshot of
    // the current state, going ahead would lose that write for good.
    const version = () => db.query("PRAGMA data_version").get().data_version;
    const before = version();
    const undo = takeSnapshot();
    const source = new DatabaseSync(from, { readOnly: true });
    try {
      for (const deadline = Date.now() + busyTimeout; ;) {
        if (version() !== before) throw new Error("Nothing was restored: something else changed the database at that moment. Try again.");
        try { await backup(source, path, { rate: -1 }); break; } catch (e) {
          // Busy, nearly always: the app is part-way through a write.
          if (Date.now() < deadline) { await Bun.sleep(50); continue; }
          const why = /not an error/.test(e.message) ? "" : ` (${e.message})`;
          throw new Error(`Nothing was restored: the database stayed busy, probably because the app is using it${why}. Try again, or stop the app first.`);
        }
      }
    } catch (e) {
      dropSnapshot(undo);
      throw e;
    } finally { source.close(); }
    pruneSnapshots();
    return basename(undo);
  }

  // Tables + views + row counts, for the sidebar and the "connected: N" page.
  function listTables() {
    const ro = readonlyDb();
    const objs = ro
      .query(`
        SELECT name, type FROM sqlite_master
        WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'
        ORDER BY type, name
      `)
      .all()
      .filter((o) => !unlisted.has(o.name));
    return objs.map((o) => {
      let rows = null;
      // Names come from sqlite_master, but quote defensively anyway.
      try {
        rows = ro.query(`SELECT COUNT(*) AS n FROM "${o.name.replace(/"/g, '""')}"`).get().n;
      } catch {
        /* a view can fail to count; leave null */
      }
      return { name: o.name, type: o.type, rows };
    });
  }

  function close() {
    try { _ro?.close(); } catch { /* ignore */ }
    try { _rw?.close(); } catch { /* ignore */ }
    _ro = _rw = null;
  }

  return {
    dbPath: path,
    snapshotDir: snapDir,
    journalMode,
    isWal: journalMode === "wal",
    canWrite: write,
    readonlyDb,
    writeDb,
    inspect,
    plan,
    origins,
    takeSnapshot,
    pruneSnapshots,
    dropSnapshot,
    listSnapshots,
    compareSnapshot,
    restoreSnapshot,
    listTables,
    close,
  };
}
