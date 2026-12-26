// SQL from columns ticked in the sidebar. `picked` is [{ table, column }] in the
// order they were ticked.
//
// Anything the tool can't know is left as a comment where a value belongs, so the
// statement is a syntax error until it's filled in - it can't be run half-done.

import { scopeAt } from "./scope.js";
import { quoteIdent, suggestAlias } from "../shared/names.js";
import { findTable, joinConditions, neighbours } from "./relations.js";

const tablesOf = (picked) => [...new Set(picked.map((p) => p.table))];

// Join each further table to one already there: directly by foreign key, or
// through a single linking table (orders - order_items - products).
function joinPlan(tables, catalog) {
  const refs = [], plan = [];
  const add = (table) => {
    const side = { table, ref: tables.length > 1 ? suggestAlias(table, [...refs.map((r) => r.ref), ...tables]) : table };
    refs.push(side);
    return side;
  };
  const on = (side, others) => others.map((o) => joinConditions(side, o, catalog)[0]).find(Boolean);

  add(tables[0]);
  const waiting = tables.slice(1);
  while (waiting.length) {
    // Prefer whichever waiting table links to what's there already.
    let i = waiting.findIndex((t) => refs.some((r) => neighbours(r.table, catalog).includes(t)));
    if (i === -1) {
      const link = (t) => neighbours(t, catalog).find((n) =>
        !tables.includes(n) && refs.some((r) => neighbours(r.table, catalog).includes(n)));
      i = waiting.findIndex(link);
      if (i !== -1) {
        const others = [...refs], via = add(link(waiting[i]));
        plan.push({ side: via, on: on(via, others) });
      }
    }
    const others = [...refs], side = add(waiting.splice(Math.max(i, 0), 1)[0]);
    plan.push({ side, on: on(side, others) ?? `/* no foreign key links ${side.table} here: write the condition */` });
  }
  return { refs, plan };
}

export function generateSelect(picked, catalog, { limit } = {}) {
  const tables = tablesOf(picked);
  const { refs, plan } = joinPlan(tables, catalog);
  const named = (s) => quoteIdent(s.table) + (s.ref === s.table ? "" : ` ${s.ref}`);
  const columns = picked.map((p) => {
    const col = quoteIdent(p.column);
    return tables.length > 1 ? `${refs.find((r) => r.table === p.table).ref}.${col}` : col;
  });
  return [
    `SELECT ${columns.join(", ")}`,
    `FROM ${named(refs[0])}`,
    ...plan.map((j) => `JOIN ${named(j.side)} ON ${j.on}`),
    ...(limit ? [`LIMIT ${limit}`] : []),
  ].join("\n") + ";";
}

const blank = (c) => `/* ${[c.name, c.type].filter(Boolean).join(" ").replaceAll("*/", "")} */`;

// The ticked columns of the one table being written, minus any SQLite computes.
function writable(picked, catalog) {
  const table = findTable(catalog, tablesOf(picked)[0]);
  const columns = picked.map((p) => table.columns.find((c) => c.name === p.column)).filter((c) => c && !c.generated);
  return { table, columns };
}

/** Can these be written to? One real table, with something other than computed columns. */
export function canWriteTo(picked, catalog) {
  if (tablesOf(picked).length !== 1) return false;
  const { table, columns } = findTable(catalog, picked[0].table) ? writable(picked, catalog) : {};
  return table?.type === "table" && columns.length > 0;
}

export function generateInsert(picked, catalog) {
  const { table, columns } = writable(picked, catalog);
  return `INSERT INTO ${quoteIdent(table.name)} (${columns.map((c) => quoteIdent(c.name)).join(", ")})\n` +
    `VALUES (${columns.map(blank).join(", ")});`;
}

export function generateUpdate(picked, catalog) {
  const { table, columns } = writable(picked, catalog);
  const keys = table.columns.filter((c) => c.pk);
  const plain = columns.filter((c) => !c.pk);
  const set = (plain.length ? plain : columns).map((c) => `${quoteIdent(c.name)} = ${blank(c)}`).join(",\n    ");
  const where = keys.length ? keys.map((c) => `${quoteIdent(c.name)} = ${blank(c)}`).join(" AND ") : "/* which rows? */";
  return `UPDATE ${quoteIdent(table.name)}\nSET ${set}\nWHERE ${where};`;
}

/** The ticked columns as a list to drop in at the caret, named as that query names them. */
export function columnList(picked, { sql, caret, catalog }) {
  const { sources } = scopeAt(sql, caret, catalog);
  const several = tablesOf(picked).length > 1 || sources.length > 1;
  return picked.map((p) => {
    const source = sources.find((s) => s.name?.toLowerCase() === p.table.toLowerCase());
    const ref = source?.alias ?? (several ? p.table : null);
    return (ref ? `${quoteIdent(ref)}.` : "") + quoteIdent(p.column);
  }).join(", ");
}
