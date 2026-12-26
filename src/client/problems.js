// Table names that don't exist, pointed out while you type.
//
// Only what's certain is reported: anything that might be real but isn't in the
// catalog (SQLite's own tables, table functions, other databases) is let through.
// Run and Check still ask SQLite, which has the final word.

import { splitStatements, isWord, isPunct, unquoteIdent } from "../shared/sql.js";
import { unknownSources } from "./scope.js";
import { findTable } from "./relations.js";
import { quoteIdent } from "../shared/names.js";

const BUILT_IN = /^(sqlite_|pragma_)|^(dbstat|json_each|json_tree|bytecode|tables_used)$/i;

// Tables this script creates itself: fine to use further down.
function createdHere(sql) {
  const names = new Set();
  for (const { tokens } of splitStatements(sql)) {
    if (!isWord(tokens[0], "CREATE")) continue;
    let i = tokens.findIndex((t) => isWord(t, "TABLE", "VIEW")) + 1;
    if (i === 0) continue;
    if (isWord(tokens[i], "IF")) i += 3;
    if (isPunct(tokens[i + 1], ".")) i += 2;
    if (tokens[i]) names.add(unquoteIdent(tokens[i].text).toLowerCase());
  }
  return names;
}

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

/** The table most likely meant, or null if nothing is close. */
export function closestTable(name, catalog) {
  const n = name.toLowerCase(), names = Object.keys(catalog.tables ?? {});
  const [best] = names.map((t) => ({ t, d: distance(n, t.toLowerCase()) })).sort((a, b) => a.d - b.d);
  if (best && best.d <= Math.max(1, Math.floor(n.length * 0.4))) return best.t;
  const longer = n.length >= 3 ? names.filter((t) => t.toLowerCase().startsWith(n)) : [];
  return longer.length === 1 ? longer[0] : null;
}

/**
 * @param {number|null} [o.caret]  a name still being typed there isn't reported
 * @returns {{from: number, to: number, message: string,
 *   fix: {from: number, to: number, insert: string} | null}[]}
 */
export function findProblems({ sql, catalog, caret = null }) {
  if (!catalog.tables) return [];   // not loaded: nothing is certain
  const created = createdHere(sql);
  const out = [];
  for (const s of unknownSources(sql, catalog)) {
    const { start: from, end: to } = s.nameToken;
    if (BUILT_IN.test(s.name) || created.has(s.name.toLowerCase())) continue;
    if (s.schema && s.schema.toLowerCase() !== "main") continue;   // temp, or attached
    if (s.call && !s.target) continue;                             // a table function
    if (caret !== null && from <= caret && caret <= to) continue;

    let fix = null;
    const swapped = s.alias && findTable(catalog, s.alias);
    if (swapped) fix = { from, to: s.end, insert: `${quoteIdent(swapped.name)} AS ${quoteIdent(s.name)}` };
    else {
      const near = closestTable(s.name, catalog);
      if (near) fix = { from, to, insert: quoteIdent(near) };
    }
    out.push({ from, to, message: `No table called "${s.name}".${fix ? ` Did you mean ${fix.insert}?` : ""}`, fix });
  }
  return out;
}
