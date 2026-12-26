// EXPLAIN QUERY PLAN in plainer words. SQLite's own line is always shown too.

import { splitStatements } from "../shared/sql.js";
import { scopeAt } from "./scope.js";

// Reading every row of a table smaller than this isn't worth remarking on.
const BIG = 1000;

/** The table behind a name in the plan, which uses aliases: { name, rows } or null. */
function lookup(sql, catalog, tables) {
  const [stmt] = splitStatements(sql);
  const { sources, target } = stmt ? scopeAt(sql, stmt.end, catalog) : { sources: [] };
  const aliases = new Map([...sources, ...(target ? [target] : [])]
    .filter((s) => s.kind === "table").map((s) => [(s.alias ?? s.name).toLowerCase(), s.name]));
  return (name) => tables.find((t) => t.name.toLowerCase() === (aliases.get(name.toLowerCase()) ?? name).toLowerCase()) ?? null;
}

function explain(detail, find) {
  let m;
  if ((m = /^SCAN (.+?)(?: USING (?:COVERING )?INDEX (.+)| VIRTUAL TABLE.*)?$/.exec(detail))) {
    if (/VIRTUAL TABLE/.test(detail) || /^(CONSTANT ROW|\d+ CONSTANT ROWS)$/.test(m[1])) return {};
    const t = find(m[1]), rows = t?.rows ?? null;
    const all = rows === null ? "every row" : `all ${rows.toLocaleString("en")} rows`;
    return { note: `Reads ${all}${m[2] ? `, in the order of index ${m[2]}` : ""}.`, slow: rows >= BIG };
  }
  if ((m = /^SEARCH (.+?) USING AUTOMATIC (?:PARTIAL )?(?:COVERING )?INDEX \((.+)\)/.exec(detail))) {
    const columns = m[2].split(" AND ").map((c) => c.replace(/[=<>].*$/, "").trim());
    const t = find(m[1])?.name ?? m[1];
    return { note: `Builds a temporary index on ${t} (${columns.join(", ")}) every time this runs. A permanent one would save that.`, slow: true };
  }
  if (/^SEARCH .+ USING INTEGER PRIMARY KEY/.test(detail)) return { note: "Goes straight to the rows by primary key." };
  if ((m = /^SEARCH .+ USING (COVERING )?INDEX (\S+)/.exec(detail))) {
    return { note: `Finds the rows with index ${m[2]}${m[1] ? ", which holds everything needed" : ""}.` };
  }
  if ((m = /^USE TEMP B-TREE FOR (.+)$/.exec(detail))) {
    return { note: /ORDER BY/.test(m[1]) ? "Sorts the rows itself, as no index has them in this order."
      : `Keeps a temporary list for ${m[1]}, as no index has the rows in this order.` };
  }
  if (/^CORRELATED/.test(detail)) return { note: "Runs again for each row of the query around it.", slow: true };
  if ((m = /^MATERIALIZE (.+)$/.exec(detail))) return { note: `Works out ${m[1]} first, and keeps the result.` };
  return {};
}

/** Steps as a flat list with their depth: [{ detail, depth, note?, slow? }] */
export function readPlan(steps, sql, catalog = {}, tables = []) {
  const find = lookup(sql, catalog, tables), depth = new Map();
  return steps.map(({ id, parent, detail }) => {
    depth.set(id, (depth.get(parent) ?? -1) + 1);
    return { detail, depth: depth.get(id), ...explain(detail, find) };
  });
}
