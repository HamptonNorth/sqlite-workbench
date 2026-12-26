// Editing cells in the results grid: which ones can be, what typed text means as
// a value, and the changes as the server wants them (POST /edit).
//
// Edits wait in `result.edits`, a Map of "row:column" (indexes into the result)
// to the new value, until they're previewed and committed.

import { displayValue, isCutBlob } from "../shared/values.js";
import { splitStatements, isWord, isPunct } from "../shared/sql.js";
import { scopeAt } from "./scope.js";
import { findTable } from "./relations.js";

/**
 * Which cells of a result stand for something in a table.
 * SQLite says which column each one came from (`origins`), but not which ROW: it
 * reports the same for `(SELECT name FROM t LIMIT 1)`. So the query must also
 * read from one table, once, for a cell to be certain to belong to its row's key.
 * @returns {{ reason: string } | { table: string, key: string[], keyAt: number[], columns: (string|null)[] }}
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
  return { table: table.name, key, keyAt, columns: from.map((c) => (real.has(c) && !real.get(c).generated ? c : null)),
    types: columns.map((_, i) => real.get(from[i])?.type ?? "") };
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
  const edits = (result.edits ??= new Map()), at = `${row}:${col}`;
  edits.delete(at);   // so the latest edit is always last
  if (!same(value, result.rows[row][col])) edits.set(at, value);
}

/** A row as edited so far. */
export function editedRow(result, i) {
  const row = result.rows[i];
  if (!result.edits?.size) return row;
  return row.map((v, c) => (result.edits.has(`${i}:${c}`) ? result.edits.get(`${i}:${c}`) : v));
}

/** The body of POST /edit, plus the same changes for showing to a person. */
export function collectEdits(result, plan) {
  const byRow = new Map(), changes = [];
  for (const [at, now] of result.edits) {
    const [r, c] = at.split(":").map(Number), row = result.rows[r];
    const key = plan.keyAt.map((k) => row[k]);
    if (!byRow.has(r)) byRow.set(r, { key, set: [] });
    // The same column listed twice, edited in one place: once is enough.
    const set = byRow.get(r).set, column = plan.columns[c];
    const twin = set.findIndex((s) => s[0] === column);
    if (twin !== -1) set.splice(twin, 1);
    set.push([column, row[c], now]);
    changes.push({
      row: plan.key.map((k, i) => `${k} ${displayValue(key[i])}`).join(", "), column, was: row[c], now,
      warning: isNumber(row[c]) && typeof now === "string" ? "not a number" : "",
    });
  }
  return { body: { table: plan.table, key: plan.key, edits: [...byRow.values()] }, changes };
}
