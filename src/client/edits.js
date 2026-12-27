// Editing cells in the results grid: which ones can be, what typed text means as
// a value, and the changes as the server wants them (POST /edit).
//
// Edits wait in `result.edits`, a Map of "row:column" (indexes into the result)
// to the new value, until they're previewed and committed. So do whole rows:
// `result.added` holds new ones (undefined = left for SQLite to fill in) and
// `result.deleted` the indexes of those to go. The grid numbers a new row on from
// the last real one.

import { displayValue, isCutBlob } from "../shared/values.js";
import { splitStatements, isWord, isPunct } from "../shared/sql.js";
import { scopeAt } from "./scope.js";
import { findTable } from "./relations.js";

/**
 * Which cells of a result stand for something in a table.
 * SQLite says which column each one came from (`origins`), but not which ROW: it
 * reports the same for `(SELECT name FROM t LIMIT 1)`. So the query must also
 * read from one table, once, for a cell to be certain to belong to its row's key.
 * @returns {{ reason: string } | { table: string, key: string[], keyAt: number[], columns: (string|null)[],
 *   types: string[], hints: string[], auto: boolean[], missing: string[] }}
 *   hints say what a new row gets where nothing is typed; missing are columns it
 *   can't do without that the query leaves out.
 */
export function editPlan({ mode, columns, origins }, sql, catalog) {
  if (mode !== "read" || !origins) return { reason: "Only a query's results can be edited." };
  const [stmt] = splitStatements(sql);
  if (!stmt || !isWord(stmt.tokens[0], "SELECT", "WITH")) return { reason: "Only the results of a SELECT can be edited." };
  if (stmt.tokens.some((t) => isWord(t, "UNION", "EXCEPT", "INTERSECT"))) {
    return { reason: "These rows are combined from several SELECTs, so it isn't clear which table to change." };
  }
  if (subqueryInColumns(stmt.tokens)) return { reason: "There's a subquery among the columns, so it isn't clear which row each value is from." };

  const { sources } = scopeAt(sql, stmt.end, catalog);
  if (sources.length !== 1) return { reason: "Only rows from a single table can be edited, not a join." };
  const table = sources[0].kind === "table" ? findTable(catalog, sources[0].name) : null;
  if (!table || table.type !== "table") return { reason: "These rows don't come straight from a table." };

  const from = origins.map((o) => (o?.table === table.name ? o.column : null));
  const real = new Map(table.columns.map((c) => [c.name, c]));
  const primary = table.columns.filter((c) => c.pk).map((c) => c.name);
  const key = primary.length ? primary : ["rowid"];
  const keyAt = key.map((k) => from.indexOf(k));
  if (keyAt.includes(-1)) {
    return { reason: primary.length
      ? `To edit these rows, include the primary key (${primary.join(", ")}) in the query.`
      : `${table.name} has no primary key. To edit its rows, use SELECT rowid, * FROM …` };
  }
  const cols = columns.map((_, i) => real.get(from[i]));
  const required = (c) => Boolean((c.notnull || (c.pk && !c.auto)) && c.dflt === undefined && !c.auto && !c.generated);
  const hint = (c, i) => (!c ? (from[i] === "rowid" ? "auto" : "") : c.generated ? "computed" : c.auto ? "auto"
    : c.dflt !== undefined ? `default ${c.dflt}` : required(c) ? "required" : "null");
  return { table: table.name, key, keyAt, columns: from.map((c) => (real.has(c) && !real.get(c).generated ? c : null)),
    types: cols.map((c) => c?.type ?? ""), hints: cols.map(hint), auto: cols.map((c) => Boolean(c?.auto)),
    missing: table.columns.filter((c) => required(c) && !from.includes(c.name)).map((c) => c.name) };
}

function subqueryInColumns(tokens) {
  let depth = 0, listing = false;
  for (const [i, t] of tokens.entries()) {
    if (isPunct(t, "(")) depth++;
    else if (isPunct(t, ")")) depth--;
    else if (isWord(t, "SELECT")) {
      if (listing) return true;
      listing = depth === 0;
    } else if (depth === 0 && isWord(t, "FROM") && !isWord(tokens[i - 1], "DISTINCT")) listing = false;
  }
  return false;
}

/** Can this cell be edited? Blobs can't be typed. */
export const canEdit = (plan, col, value) => Boolean(plan?.columns?.[col]) && value?.$blob === undefined && !isCutBlob(value);

const isNumber = (v) => typeof v === "number" || v?.$num !== undefined;

/**
 * Typed text as a value: a number where there was one, or where the column is
 * for numbers. Otherwise text, which SQLite itself converts to suit the column.
 */
export function parseInput(text, was, type = "") {
  if (!isNumber(was) && !(was === null && /INT|REAL|FLOA|DOUB|NUM|DEC/i.test(type))) {
    // A text box drops the carriage returns of Windows line endings; put them back.
    return typeof was === "string" && was.includes("\r\n") ? text.replace(/\r?\n/g, "\r\n") : text;
  }
  const t = text.trim();
  if (/^[+-]?\d+$/.test(t)) {
    const n = BigInt(t.replace("+", ""));
    if (n >= Number.MIN_SAFE_INTEGER && n <= Number.MAX_SAFE_INTEGER) return Number(n);
    if (BigInt.asIntN(64, n) === n) return { $num: String(n) };
  }
  if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(t) && Number.isFinite(Number(t))) return Number(t);
  return text;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Note an edit, or forget it if it puts back what was there. */
export function setEdit(result, row, col, value) {
  if (isAdded(result, row)) { result.added[row - result.rows.length][col] = value; return; }
  const edits = (result.edits ??= new Map()), at = `${row}:${col}`;
  edits.delete(at);   // so the latest edit is always last
  if (!same(value, result.rows[row][col])) edits.set(at, value);
}

// ---- whole rows, and undo ----------------------------------------------------
export const isAdded = (result, i) => i >= result.rows.length;

/** How many things are waiting to be saved. */
export const pendingCount = (r) => (r?.edits?.size ?? 0) + (r?.added?.length ?? 0) + (r?.deleted?.size ?? 0);

export function clearPending(result) {
  result.edits = new Map(); result.added = []; result.deleted = new Set(); result.undo = [];
}

/** Call before each change: undo() then takes back that whole change. */
export function remember(result) {
  (result.undo ??= []).push({
    edits: new Map(result.edits), added: (result.added ?? []).map((row) => [...row]), deleted: new Set(result.deleted),
  });
}
export function undo(result) {
  const before = result.undo?.pop();
  if (before) Object.assign(result, before);
  return Boolean(before);
}

/** A new row, blank or like row `like`. Returns its index. */
export function addRow(result, plan, like) {
  const from = like === undefined ? null : editedRow(result, like);
  // Not the primary key, which has to differ, nor a blob, which can't be sent.
  const row = result.columns.map((_, c) => (from && canEdit(plan, c, from[c]) && !plan.key.includes(plan.columns[c]) ? from[c] : undefined));
  (result.added ??= []).push(row);
  return result.rows.length + result.added.length - 1;
}

/** Mark rows for deletion, or if they all are already, keep them after all. New ones just go. */
export function toggleDeleted(result, rows) {
  const gone = (result.deleted ??= new Set()), real = rows.filter((i) => !isAdded(result, i));
  const restore = rows.length === real.length && real.every((i) => gone.has(i));
  for (const i of real) if (restore) gone.delete(i); else gone.add(i);
  const drop = new Set(rows.filter((i) => isAdded(result, i)).map((i) => i - result.rows.length));
  if (drop.size) result.added = result.added.filter((_, k) => !drop.has(k));
  if (!restore) for (const at of [...(result.edits?.keys() ?? [])]) if (gone.has(Number(at.split(":")[0]))) result.edits.delete(at);
}

/** A row as edited so far. */
export function editedRow(result, i) {
  if (isAdded(result, i)) return result.added[i - result.rows.length];
  const row = result.rows[i];
  if (!result.edits?.size) return row;
  return row.map((v, c) => (result.edits.has(`${i}:${c}`) ? result.edits.get(`${i}:${c}`) : v));
}

/** The body of POST /edit, plus the same changes for showing to a person. */
export function collectEdits(result, plan) {
  const byRow = new Map(), changes = [];
  const named = (row) => plan.key.map((k, i) => `${k} ${displayValue(row[plan.keyAt[i]])}`).join(", ");
  for (const [at, now] of result.edits ?? []) {
    const [r, c] = at.split(":").map(Number), row = result.rows[r];
    const key = plan.keyAt.map((k) => row[k]);
    if (!byRow.has(r)) byRow.set(r, { key, set: [] });
    // The same column listed twice, edited in one place: once is enough.
    const set = byRow.get(r).set, column = plan.columns[c];
    const twin = set.findIndex((s) => s[0] === column);
    if (twin !== -1) set.splice(twin, 1);
    set.push([column, row[c], now]);
    changes.push({
      row: named(row), column, was: row[c], now,
      warning: isNumber(row[c]) && typeof now === "string" ? "not a number" : "",
    });
  }
  // What the grid shows of a deleted row goes along too, so one that has changed
  // since is left alone. Blobs may be cut short here, so they can't be compared.
  const deletes = [], removed = [];
  for (const i of result.deleted ?? []) {
    const row = result.rows[i];
    const was = row.map((v, c) => [plan.columns[c], v]).filter(([c, v]) => c && v?.$blob === undefined);
    deletes.push({ key: plan.keyAt.map((k) => row[k]), was });
    removed.push({ row: named(row), text: row.map((v) => (v === null ? "NULL" : displayValue(v))).join(" · ") });
  }
  const inserts = (result.added ?? []).map((row) =>
    [...new Map(row.map((v, c) => [plan.columns[c], v]).filter(([c, v]) => c && v !== undefined))]);
  return { body: { table: plan.table, key: plan.key, edits: [...byRow.values()], deletes, inserts }, changes, removed };
}
