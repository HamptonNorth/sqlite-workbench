// The safety core. Framework-agnostic handlers: each takes the sqlite handle
// plus already-parsed inputs and returns a plain { status, body } object. The
// HTTP layer (server.js) maps requests onto these; keeping them pure means the
// safety logic can be unit-tested without a server or an auth stack.
//
// SAFETY MODEL - read src/server/sqlite.js first. The permission boundary is the
// CONNECTION, not the classification below. A read statement runs on the
// readonly handle, so SQLite rejects any write that slips past it. Classifying
// is UX only: a friendly error + choosing read-vs-write intent.

import { encodeValue, isCutBlob, formatRow } from "../shared/values.js";
import { splitStatements } from "../shared/sql.js";

// Hard caps so a runaway query can't flood the browser: rows, and (roughly) the
// characters in them, for tables that keep documents in a column.
export const MAX_ROWS = 10_000;
export const MAX_CHARS = 32_000_000;

// ---- statement classification (UX only - see the safety note above) --------

// Strip comments and leading whitespace so the first keyword is findable.
export function stripLeading(sql) {
  let s = String(sql ?? "");
  for (;;) {
    const t = s.replace(/^\s+/, "");
    if (t.startsWith("--")) { s = t.replace(/^--[^\n]*\n?/, ""); continue; }
    if (t.startsWith("/*")) { s = t.replace(/^\/\*[\s\S]*?\*\//, ""); continue; }
    return t;
  }
}

// Pragmas that take an argument but only report.
const REPORT_PRAGMAS = new Set([
  "table_info", "table_xinfo", "table_list", "index_list", "index_info", "index_xinfo",
  "foreign_key_list", "foreign_key_check", "integrity_check", "quick_check",
]);

// SQLite calls some setters read-only because they don't touch the file - e.g.
// `PRAGMA locking_mode = EXCLUSIVE`, which can lock the host app out. So a
// pragma is a read only if it's a known report, or a bare `PRAGMA name`.
function pragmaIsRead(sql) {
  const text = stripLeading(sql);
  if (!/^pragma\b/i.test(text)) return true;
  const m = /^pragma\s+(?:\w+\s*\.\s*)?(\w+)\s*([\s\S]*)$/i.exec(text);
  if (!m) return false;
  const name = m[1].toLowerCase();
  return REPORT_PRAGMAS.has(name) || (name !== "optimize" && /^;?\s*$/.test(m[2]));
}

/**
 * Does this statement only read? SQLite's own answer, from compiling it, so
 * `WITH ... UPDATE` is a write and `VALUES (1)` a read. BEGIN and ATTACH count as
 * "readonly" to SQLite but return no rows, hence the `reader` check.
 * Throws if the SQL doesn't compile.
 */
export function isRead(sqlite, sql) {
  const { readonly, reader } = sqlite.inspect(String(sql ?? ""));
  return readonly && reader && pragmaIsRead(sql);
}

// One statement per run. A trailing semicolon or comment is fine, and so are the
// semicolons inside a CREATE TRIGGER body; a second statement is not.
export function splitCount(sql) {
  return Math.max(1, splitStatements(sql).length);
}

export function rejectMultiple(sql) {
  return splitCount(sql) > 1
    ? "One statement per run. Use a separate tab for each statement."
    : null;
}

// ---- GET /tables ----
export function handleTables(sqlite) {
  return { status: 200, body: { tables: sqlite.listTables() } };
}

// ---- GET /catalog ----
// What the editor's autocomplete can offer: every visible table with its columns,
// plus the functions and pragmas this very SQLite has.

// Internals and extension plumbing that nobody types by hand.
const HIDDEN_FUNCTIONS = /^(fts\d|geopoly|rtree|match$|matchinfo|offsets|optimize|subtype|load_extension|sqlite_log|unistr|like(lihood|ly)$|unlikely)/;
const WINDOW_ONLY = new Set([
  "row_number", "rank", "dense_rank", "percent_rank", "cume_dist", "ntile", "lag", "lead",
  "first_value", "last_value", "nth_value",
]);

export function handleCatalog(sqlite) {
  const ro = sqlite.readonlyDb();
  // Pragmas as table-valued functions - one round trip instead of one per table.
  // A view whose source table is missing simply yields no rows.
  // table_xinfo rather than table_info, which leaves out generated columns
  // (hidden = 1 is a virtual table's internal column; those stay out).
  const columns = ro.query(`
    SELECT m.name AS tbl, m.type AS kind, p.name, p.type, p.pk, p.hidden
    FROM sqlite_master m JOIN pragma_table_xinfo(m.name) p
    WHERE m.type IN ('table','view') AND m.name NOT LIKE 'sqlite_%' AND p.hidden <> 1
    ORDER BY m.name, p.cid
  `).all();
  const keys = ro.query(`
    SELECT m.name AS tbl, f.id, f."from" AS col, f."table" AS ref, f."to" AS refCol
    FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
    WHERE m.type = 'table'
    ORDER BY m.name, f.id, f.seq
  `).all();

  // Keep the same visibility rules as the sidebar, so autocomplete never offers
  // a table the user can't see listed.
  const visible = new Set(sqlite.listTables().map((t) => t.name));
  const tables = {}, primary = {};
  for (const { tbl, kind, name, type, pk, hidden } of columns) {
    if (!visible.has(tbl)) continue;
    const col = { name, type };
    if (pk) { col.pk = true; (primary[tbl.toLowerCase()] ??= [])[pk - 1] = name; }
    if (hidden) col.generated = true;   // SQLite computes it; can't be written
    (tables[tbl] ??= { type: kind, columns: [] }).columns.push(col);
  }

  // Foreign keys, whole: a key can span several columns. One declared without
  // target columns means the other table's primary key.
  const grouped = new Map();
  for (const k of keys) {
    const id = `${k.id}:${k.tbl}`;
    if (!grouped.has(id)) grouped.set(id, { tbl: k.tbl, table: k.ref, from: [], to: [] });
    const g = grouped.get(id);
    g.from.push(k.col);
    g.to.push(k.refCol ?? primary[k.ref.toLowerCase()]?.[g.from.length - 1]);
  }
  for (const { tbl, ...key } of grouped.values()) {
    // Skip a key to a table or column that isn't there; SQLite allows declaring one.
    const target = Object.entries(tables).find(([n]) => n.toLowerCase() === key.table.toLowerCase())?.[1];
    const has = (name) => target?.columns.some((c) => c.name.toLowerCase() === name?.toLowerCase());
    if (!tables[tbl] || !key.to.every(has)) continue;
    (tables[tbl].foreignKeys ??= []).push(key);
    key.from.forEach((name, i) => {
      const c = tables[tbl].columns.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (c) c.fk = { table: key.table, column: key.to[i] };
    });
  }

  const functions = ro.query(`
    SELECT name, max(type IN ('a','w')) AS agg, max(narg) = 0 AND min(narg) = 0 AS noArgs
    FROM pragma_function_list GROUP BY name ORDER BY name
  `).all()
    .filter((f) => /^[a-z]\w*$/.test(f.name) && !f.name.startsWith("current_") && !HIDDEN_FUNCTIONS.test(f.name))
    .map((f) => ({
      name: f.name,
      kind: WINDOW_ONLY.has(f.name) ? "window function" : f.agg ? "aggregate" : "function",
      ...(f.noArgs ? { noArgs: true } : {}),
    }));
  const pragmas = ro.query("SELECT name FROM pragma_pragma_list ORDER BY name").all().map((p) => p.name);
  const tableFunctions = Object.fromEntries(["json_each", "json_tree"].map((fn) => [
    fn, ro.query("SELECT name FROM pragma_table_xinfo($fn) WHERE hidden = 0").all({ $fn: fn }).map((c) => c.name),
  ]));
  return { status: 200, body: { tables, functions, pragmas, tableFunctions } };
}

// ---- GET /schema/:table ----
export function handleSchema(sqlite, name) {
  const ro = sqlite.readonlyDb();
  const meta = ro
    .query(`SELECT name, type, sql FROM sqlite_master WHERE name = $n AND type IN ('table','view')`)
    .get({ $n: name });
  if (!meta) return { status: 404, body: { error: "not found" } };
  const q = name.replace(/"/g, '""');
  const columns = ro.query(`PRAGMA table_xinfo("${q}")`).all()
    .filter((c) => c.hidden !== 1)
    .map(({ hidden, ...c }) => ({ ...c, generated: hidden === 2 || hidden === 3 }));
  const indexes = ro.query(`PRAGMA index_list("${q}")`).all();
  const foreignKeys = ro.query(`PRAGMA foreign_key_list("${q}")`).all();
  return {
    status: 200,
    body: { name: meta.name, type: meta.type, ddl: meta.sql, columns, indexes, foreignKeys },
  };
}

// ---- POST /check ----  parse only; never executes.
export function handleCheck(sqlite, sql) {
  const multi = rejectMultiple(sql);
  if (multi) return { status: 200, body: { ok: false, error: multi } };
  try {
    return { status: 200, body: { ok: true, readOnly: isRead(sqlite, sql) } };
  } catch (e) {
    return { status: 200, body: { ok: false, error: e.message } };
  }
}

// ---- reading rows ----------------------------------------------------------
// Rows come back as ARRAYS in column order. As objects, `SELECT a.id, b.id`
// would keep only one of the two ids.
function openRows(db, sql) {
  const stmt = db.prepare(sql);
  stmt.safeIntegers(true);   // exact integers; encodeValue makes them JSON-safe
  const columns = stmt.columnNames;
  // iterate() streams but yields objects, so it's only safe when names are
  // unique. Otherwise values(), which holds the whole result in memory.
  const unique = new Set(columns).size === columns.length;
  const rows = unique
    ? stmt.iterate()
    : stmt.values();
  return { stmt, columns, rows, toArray: unique ? (r) => columns.map((c) => r[c]) : (r) => r };
}

// Keep the first rows, up to the caps above, and count the rest.
function collectRows(db, sql) {
  const { stmt, columns, rows, toArray } = openRows(db, sql);
  try {
    const kept = [];
    let rowCount = 0, chars = 0, blobsCut = false;
    for (const r of rows) {
      if (rowCount++ >= MAX_ROWS || chars >= MAX_CHARS) continue;
      const row = toArray(r).map((v) => encodeValue(v));
      for (const v of row) if (typeof v === "string") chars += v.length;
      blobsCut ||= row.some(isCutBlob);
      kept.push(row);
    }
    return { columns, rows: kept, rowCount, capped: rowCount > kept.length, maxRows: kept.length, blobsCut };
  } finally {
    stmt.finalize();
  }
}

/** A read, always on the readonly connection - which refuses anything else. */
export function runRead(sqlite, sql) {
  const started = Date.now();
  try {
    const result = collectRows(sqlite.readonlyDb(), sql);
    return { status: 200, body: { mode: "read", ...result, ms: Date.now() - started } };
  } catch (e) {
    return { status: 400, body: { error: e.message } };
  }
}

// ---- POST /export ----  the whole result, past MAX_ROWS, blobs in full.
export function handleExport(sqlite, { sql, format } = {}) {
  const kind = format === "csv" ? "csv" : "txt";
  const text = String(sql ?? "").trim();
  const multi = rejectMultiple(text);
  if (multi) return { status: 400, body: { error: multi } };
  try {
    if (!isRead(sqlite, text)) return { status: 400, body: { error: "Only a query's results can be exported." } };
    const { stmt, columns, rows, toArray } = openRows(sqlite.readonlyDb(), text);
    try {
      const lines = [formatRow(columns, kind)];
      for (const r of rows) {
        lines.push(formatRow(toArray(r).map((v) => encodeValue(v, { fullBlobs: true })), kind));
      }
      return { status: 200, body: { text: lines.join("\n"), rowCount: lines.length - 1 } };
    } finally {
      stmt.finalize();
    }
  } catch (e) {
    return { status: 400, body: { error: e.message } };
  }
}

// ---- POST /run ----  execute ONE statement.
// { sql, commit?, canWrite, who?, onExecute? }
//   commit  - false (default) is a DRY RUN: the write is rolled back and we
//             report what it WOULD have changed. true actually persists it.
//   who     - identity for the audit trail (from the auth policy; Slice 6).
//   onExecute - audit sink, called for every executed statement.
export function handleRun(sqlite, { sql, commit = false, canWrite = false, who = null, onExecute } = {}) {
  const text = String(sql ?? "").trim();
  if (!text) return { status: 400, body: { error: "no SQL supplied" } };

  const multi = rejectMultiple(text);
  if (multi) return { status: 400, body: { error: multi } };

  const started = Date.now();

  let read;
  try { read = isRead(sqlite, text); }
  catch (e) { return { status: 400, body: { error: e.message } }; }
  if (read) return runRead(sqlite, text);

  // ---- write path ----
  if (!canWrite) {
    return {
      status: 403,
      body: {
        error: "This looks like a write statement and your access is read-only.",
        code: "read_only",
      },
    };
  }

  let db;
  try {
    db = sqlite.writeDb(); // throws if the process wasn't started --write
  } catch (e) {
    return { status: 403, body: { error: e.message, code: "read_only" } };
  }

  // Snapshot BEFORE committing, and FAIL CLOSED if it can't be taken: the
  // snapshot is the safety net for an irreversible change, so if there's no net
  // (disk full, permissions) we don't do the risky thing. Must precede BEGIN -
  // VACUUM cannot run inside a transaction. Dry runs change nothing, so they get
  // no snapshot.
  let snapshot = null;
  if (commit) {
    try {
      snapshot = sqlite.takeSnapshot();
    } catch (e) {
      return {
        status: 500,
        body: {
          error: `Could not take a pre-write snapshot, so nothing was run: ${e.message}`,
          code: "snapshot_failed",
        },
      };
    }
  }
  const snapName = snapshot ? snapshot.split("/").pop() : null;

  const returnsRows = sqlite.inspect(text).reader;   // RETURNING, or a pragma

  // Always inside a transaction, ROLLED BACK unless commit:true - so a mistyped
  // UPDATE reports what it would change and changes nothing.
  try {
    db.exec("BEGIN IMMEDIATE");
    // `changes` is only what the statement itself touched; total_changes() also
    // counts rows changed by triggers and ON DELETE CASCADE. Someone deciding
    // whether to commit needs to hear about both.
    const count = () => db.query("SELECT total_changes() AS total, changes() AS own").get();
    let changes = 0, sideChanges = 0, returned = null;
    try {
      const before = count().total;
      if (returnsRows) returned = collectRows(db, text);
      else {
        // prepare(), not db.run(): it compiles one statement and no more, so
        // nothing after it - a stray COMMIT, say - could run even if miscounted.
        const stmt = db.prepare(text);
        try { stmt.run(); } finally { stmt.finalize(); }
      }
      const after = count();
      const total = after.total - before;
      changes = total > 0 ? after.own : 0;   // DDL leaves changes() at its old value
      sideChanges = total - changes;
      db.exec(commit ? "COMMIT" : "ROLLBACK");
    } catch (inner) {
      try { db.exec("ROLLBACK"); } catch { /* already unwound */ }
      throw inner;
    }

    // Record it - dry runs included, flagged uncommitted. Never fail the request
    // because auditing failed.
    try { onExecute?.({ who, sql: text, rowsAffected: changes, committed: commit, snapshot: snapName }); }
    catch { /* audit is best-effort */ }

    const side = sideChanges > 0 ? `, plus ${sideChanges} via triggers or cascades` : "";
    return {
      status: 200,
      body: {
        mode: "write",
        committed: commit,
        rowsAffected: changes,
        sideChanges,
        ...(returned ?? {}),
        snapshot: snapName,
        ms: Date.now() - started,
        message: commit
          ? `Committed. ${changes} row(s) changed${side}. Snapshot taken beforehand: ${snapName}`
          : `Rolled back — nothing saved. ${changes} row(s) would change${side}. Re-run with Commit to apply.`,
      },
    };
  } catch (e) {
    return { status: 400, body: { error: e.message } };
  }
}

// ---- snippets --------------------------------------------------------------
// Saved queries, shared across workbench users. The owner is recorded so only
// they (or an admin) can change/delete one. Snippets are just text - saving one
// grants no extra power - so plain read access is enough to create them.
//
// `store` is the sidecar snippet store (src/server/sidecar.js).

// In dev mode there's no auth, so identity is null and snippets are owned by
// null - a single local user, who may edit anything. With real auth (Slice 6)
// `owner` is the who, and only that who or an admin may change a snippet.
function canEditSnippet(row, who, isAdmin) {
  return !!isAdmin || row.owner == null || row.owner === who;
}

export function handleListSnippets(store) {
  return { status: 200, body: { snippets: store.listSnippets() } };
}

export function handleCreateSnippet(store, { name, sql, who = null } = {}) {
  const n = String(name ?? "").trim();
  const s = String(sql ?? "").trim();
  if (!n || !s) return { status: 400, body: { error: "name and sql are required" } };
  const snippet = store.createSnippet({ name: n.slice(0, 120), sql: s, owner: who });
  return { status: 201, body: { snippet } };
}

export function handleUpdateSnippet(store, id, { name, sql } = {}, { who = null, isAdmin = false } = {}) {
  const row = store.getSnippet(id);
  if (!row) return { status: 404, body: { error: "not found" } };
  if (!canEditSnippet(row, who, isAdmin)) return { status: 403, body: { error: "not yours to change" } };
  const next = {
    name: (typeof name === "string" && name.trim() ? name.trim() : row.name).slice(0, 120),
    sql: typeof sql === "string" && sql.trim() ? sql.trim() : row.sql,
  };
  return { status: 200, body: { snippet: store.updateSnippet(id, next) } };
}

export function handleDeleteSnippet(store, id, { who = null, isAdmin = false } = {}) {
  const row = store.getSnippet(id);
  if (!row) return { status: 404, body: { error: "not found" } };
  if (!canEditSnippet(row, who, isAdmin)) return { status: 403, body: { error: "not yours to delete" } };
  store.deleteSnippet(id);
  return { status: 200, body: { ok: true } };
}
