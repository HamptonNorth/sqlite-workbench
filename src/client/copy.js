// Rows from the grid as text for the clipboard.

import { displayValue, formatTable, isCutBlob } from "../shared/values.js";
import { splitStatements, isWord } from "../shared/sql.js";
import { scopeAt } from "./scope.js";
import { findTable } from "./relations.js";
import { quoteIdent } from "./names.js";

// A join can return two columns called id; an object can't hold both.
function uniqueNames(columns) {
  const used = new Set(columns), seen = new Set();
  return columns.map((c) => {
    let name = c;
    for (let n = 2; seen.has(name) || (name !== c && used.has(name)); n++) name = `${c}_${n}`;
    seen.add(name);
    return name;
  });
}

// What Ctrl+C gives: tab-separated, quoted only where a spreadsheet would need it.
// One cell on its own is just its value.
function toTsv(columns, rows) {
  if (rows.length === 1 && rows[0].length === 1) return displayValue(rows[0][0]);
  const cell = (v) => {
    const s = displayValue(v);
    return /[\t\n\r]|^"/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return rows.map((r) => r.map(cell).join("\t")).join("\n");
}

// Integers past 2^53 go as strings: most JSON readers would round them.
function toJson(columns, rows) {
  const names = uniqueNames(columns);
  const plain = (v) => v?.$num ?? v?.$blob ?? v ?? null;
  return JSON.stringify(rows.map((r) => Object.fromEntries(names.map((n, i) => [n, plain(r[i])]))), null, 2);
}

function toMarkdown(columns, rows) {
  const cell = (s) => s.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r\n|\r|\n/g, "<br>");
  const line = (cells) => `| ${cells.join(" | ")} |`;
  const numeric = columns.map((_, i) => rows.some((r) => r[i] !== null) &&
    rows.every((r) => r[i] === null || typeof r[i] === "number" || r[i].$num !== undefined));
  return [
    line(columns.map(cell)),
    line(numeric.map((n) => (n ? "---:" : "---"))),
    ...rows.map((r) => line(r.map((v) => cell(v === null ? "NULL" : displayValue(v))))),
  ].join("\n");
}

const hex = (s) => Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, "0")).join("");

export function sqlLiteral(v) {
  if (v === null || v === undefined) return "NULL";
  if (v.$blob !== undefined) return `x'${v.$blob}'`;
  if (v.$num !== undefined) return v.$num === "Inf" ? "9e999" : v.$num === "-Inf" ? "-9e999" : v.$num;
  if (typeof v === "number") return String(v);
  // SQL text ends at a NUL character, so a string holding one goes in as bytes.
  return v.includes("\0") ? `CAST(x'${hex(v)}' AS TEXT)` : `'${v.replaceAll("'", "''")}'`;
}

/** The one table these columns came from, or null if that isn't clear. */
export function sourceTable(sql, columns, catalog) {
  const [stmt] = splitStatements(sql);
  if (!stmt || stmt.tokens.some((t) => isWord(t, "UNION", "EXCEPT", "INTERSECT"))) return null;
  const { sources, target, ctes } = scopeAt(sql, stmt.end, catalog);
  const from = sources.length ? sources : target ? [target] : [];
  if (from.length !== 1 || !from[0].name) return null;
  if (ctes.some((c) => c.name?.toLowerCase() === from[0].name.toLowerCase())) return null;
  const table = findTable(catalog, from[0].name);
  const has = new Set(table?.columns.map((c) => c.name));
  return new Set(columns).size === columns.length && columns.every((c) => has.has(c)) ? table : null;
}

function toInsert(columns, rows, { sql = "", catalog = {} }) {
  const table = sourceTable(sql, columns, catalog);
  // SQLite works generated columns out for itself, and refuses to be given them.
  const generated = new Set(table?.columns.filter((c) => c.generated).map((c) => c.name));
  const keep = columns.map((_, i) => i).filter((i) => !generated.has(columns[i]));
  if (!keep.length) throw new Error("Those columns are generated, so they can't be inserted.");
  const names = uniqueNames(columns);
  return `INSERT INTO ${table ? quoteIdent(table.name) : "table_name"} (${keep.map((i) => quoteIdent(names[i])).join(", ")}) VALUES\n` +
    rows.map((r) => `  (${keep.map((i) => sqlLiteral(r[i])).join(", ")})`).join(",\n") + ";";
}

/**
 * @param {"tsv"|"csv"|"json"|"markdown"|"insert"} format
 * @param {object} [context] { sql, catalog } the query, to name the table in an INSERT
 */
export function copyRows(format, columns, rows, context = {}) {
  // Text and Markdown are for reading, and say "…"; the others claim to be the data.
  if (["csv", "json", "insert"].includes(format) && rows.some((r) => r.some(isCutBlob))) {
    throw new Error("Not copied: a blob here is too long to be loaded whole. Export CSV has all of it, or leave that column out.");
  }
  switch (format) {
    case "csv": return formatTable(columns, rows, "csv");
    case "json": return toJson(columns, rows);
    case "markdown": return toMarkdown(columns, rows);
    case "insert": return toInsert(columns, rows, context);
    default: return toTsv(columns, rows);
  }
}
