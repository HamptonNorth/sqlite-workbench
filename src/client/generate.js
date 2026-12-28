// SQL from columns ticked in the sidebar. `picked` is [{ table, column, via }] in the
// order they were ticked. `via` marks a lookup: a column of the table that one of
// `table`'s foreign keys points to, see resolvePick.
//
// Anything the tool can't know is left as a comment where a value belongs, so the
// statement is a syntax error until it's filled in - it can't be run half-done.

import { scopeAt } from "./scope.js";
import { quoteIdent, suggestAlias } from "../shared/names.js";
import { findTable, isOptional, joinConditions, neighbours, resolvePick } from "./relations.js";

const tablesOf = (picked) => [...new Set(picked.map((p) => p.table))];

// Join each further table to one already there: directly by foreign key, or
// through a single linking table (orders - order_items - products).
// LEFT JOIN where a key may be empty, and for anything hanging off such a join.
function joinPlan(tables, catalog, aliased) {
  const refs = [], plan = [];
  const add = (table) => {
    const side = { table, ref: aliased ? suggestAlias(table, [...refs.map((r) => r.ref), ...tables]) : table };
    refs.push(side);
    return side;
  };
  const join = (side, others) => {
    const near = others.find((o) => joinConditions(side, o, catalog).length);
    if (!near) return { side, on: `/* no foreign key links ${side.table} here: write the condition */` };
    // joinConditions puts side's own keys first; failing those, it's near's key.
    const keyTo = (from, to) => findTable(catalog, from.table).foreignKeys?.find((k) => findTable(catalog, k.table)?.name === to.table);
    side.optional = near.optional || (!keyTo(side, near) && isOptional(near.table, keyTo(near, side), catalog));
    return { side, left: side.optional, on: joinConditions(side, near, catalog)[0] };
  };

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
        plan.push(join(via, others));
      }
    }
    const others = [...refs], side = add(waiting.splice(Math.max(i, 0), 1)[0]);
    plan.push(join(side, others));
  }
  return { refs, plan };
}

// One LEFT JOIN per foreign key looked up through, so two keys to the same table
// get one each. Always LEFT: SQLite may not have been enforcing the key.
function lookupPlan(picked, refs, catalog) {
  const plan = new Map();
  for (const pick of picked) {
    const id = `${pick.table}\0${pick.via}`;
    if (!pick.via || plan.has(id)) continue;
    const { key, source } = resolvePick(pick, catalog);
    const taken = [...refs, ...[...plan.values()].map((j) => j.side)].flatMap((r) => [r.ref, r.table]);
    const side = { table: source.name, ref: suggestAlias(source.name, [...taken, source.name]) };
    const child = refs.find((r) => r.table === pick.table).ref;
    const on = key.from.map((c, i) => `${side.ref}.${quoteIdent(key.to[i])} = ${child}.${quoteIdent(c)}`).join(" AND ");
    plan.set(id, { side, left: true, on, key });
  }
  return plan;
}

// category_id's description is category_description; created_by's name, created_by_name.
function lookupHeading(key, column, taken) {
  const stem = key.from.length === 1 ? key.from[0].replace(/(.)(_id|Id|ID)$/, "$1") : key.table;
  const about = /^id$/i.test(stem) ? key.table : stem;
  const base = column.toLowerCase().startsWith(`${about.toLowerCase()}_`) ? column : `${about}_${column}`;
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}_${n}`;
  taken.add(name.toLowerCase());
  return name;
}

export function generateSelect(picked, catalog, { limit } = {}) {
  const tables = tablesOf(picked);
  const aliased = tables.length > 1 || picked.some((p) => p.via);
  const { refs, plan } = joinPlan(tables, catalog, aliased);
  const lookups = lookupPlan(picked, refs, catalog);
  const headings = new Set(picked.filter((p) => !p.via).map((p) => p.column.toLowerCase()));
  const named = (s) => quoteIdent(s.table) + (s.ref === s.table ? "" : ` ${s.ref}`);
  const columns = picked.map((p) => {
    const col = quoteIdent(p.column);
    if (p.via) {
      const { side, key } = lookups.get(`${p.table}\0${p.via}`);
      return `${side.ref}.${col} AS ${quoteIdent(lookupHeading(key, p.column, headings))}`;
    }
    return aliased ? `${refs.find((r) => r.table === p.table).ref}.${col}` : col;
  });
  return [
    `SELECT ${columns.join(", ")}`,
    `FROM ${named(refs[0])}`,
    ...[...plan, ...lookups.values()].map((j) => `${j.left ? "LEFT " : ""}JOIN ${named(j.side)} ON ${j.on}`),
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
  if (tablesOf(picked).length !== 1 || picked.some((p) => p.via)) return false;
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
