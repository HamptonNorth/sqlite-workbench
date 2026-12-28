// How tables relate, from the foreign keys in the catalog. Used to write JOINs,
// both in autocomplete and when a query is generated from ticked columns.

import { quoteIdent } from "../shared/names.js";

const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** Look a table up by name, as SQLite does: ignoring case. */
export function findTable(catalog, name) {
  const hit = Object.entries(catalog.tables ?? {}).find(([n]) => same(n, name ?? ""));
  return hit ? { name: hit[0], ...hit[1] } : null;
}

/**
 * The conditions that could join two tables, one per foreign key in either
 * direction. Each side is { table, ref }, ref being its alias or name in the
 * query. The first side's columns are written first.
 */
export function joinConditions(left, right, catalog) {
  const col = (side, c) => `${quoteIdent(side.ref)}.${quoteIdent(c)}`;
  const from = (child, parent, flip) =>
    (findTable(catalog, child.table)?.foreignKeys ?? [])
      .filter((k) => same(k.table, parent.table))
      .map((k) => k.from.map((c, i) => {
        const pair = [col(child, c), col(parent, k.to[i])];
        return (flip ? pair.reverse() : pair).join(" = ");
      }).join(" AND "));
  return [...new Set([...from(left, right, false), ...from(right, left, true)])];
}

/** Names one foreign key among its table's: a column can have several, a key several columns. */
export const keyId = (key) => JSON.stringify([key.from, key.table]);

/**
 * What a ticked { table, column, via } reads. With `via`, a keyId, the column is
 * in the table that key of `table` points to, not in `table` itself.
 * @returns {{key: object | null, source: object, column: object} | null}  null if it's gone
 */
export function resolvePick({ table, column, via }, catalog) {
  const own = findTable(catalog, table);
  const key = via ? own?.foreignKeys?.find((k) => keyId(k) === via) : null;
  const source = via ? key && findTable(catalog, key.table) : own;
  const found = source?.columns.find((c) => c.name === column);
  return found ? { key, source, column: found } : null;
}

/** Can a row leave this key empty? Then a plain JOIN would drop the row. */
export function isOptional(table, key, catalog) {
  const { columns } = findTable(catalog, table);
  return key.from.some((name) => {
    const c = columns.find((x) => same(x.name, name));
    return !c?.notnull && !c?.auto;
  });
}

/** Tables one foreign key away from this one, in either direction. */
export function neighbours(table, catalog) {
  const out = new Set((findTable(catalog, table)?.foreignKeys ?? []).map((k) => findTable(catalog, k.table)?.name));
  for (const [name, t] of Object.entries(catalog.tables ?? {})) {
    if ((t.foreignKeys ?? []).some((k) => same(k.table, table))) out.add(name);
  }
  out.delete(undefined);
  return [...out];
}
