// Sorting and filtering the rows already in the grid. Pure functions over rows as
// they travel (see shared/values.js); nothing here runs SQL.

import { displayValue } from "../shared/values.js";

// SQLite's own order between types: NULLs, then numbers, then text, then blobs.
const NULL = 0, NUMBER = 1, TEXT = 2, BLOB = 3;

function typeOf(v) {
  if (v === null || v === undefined) return NULL;
  if (typeof v === "string") return TEXT;
  return v.$blob !== undefined ? BLOB : NUMBER;
}

// JavaScript compares a BigInt with a number exactly, so big integers can stay so.
function toNumber(v) {
  if (v?.$num === undefined) return v;
  return v.$num === "Inf" ? Infinity : v.$num === "-Inf" ? -Infinity : BigInt(v.$num);
}

// "item 9" before "item 10", and capitals don't matter.
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function compareValues(a, b) {
  const t = typeOf(a), u = typeOf(b);
  if (t !== u) return t - u;
  if (t === NUMBER) return order(toNumber(a), toNumber(b));
  if (t === TEXT) return collator.compare(a, b) || order(a, b);
  if (t === BLOB) return order(a.$blob, b.$blob) || a.size - b.size;
  return 0;
}

export const isNumeric = (v) => typeOf(v) === NUMBER;

/**
 * What a column's filter box means:
 *   abc    contains          !abc   doesn't
 *   =abc   is exactly        !=abc  isn't
 *   >5  >=5  <5  <=5         null   !null
 * Returns a test for one value, or null if there's nothing to filter by yet.
 */
export function parseFilter(input) {
  const text = String(input ?? "").trim();
  if (/^null$/i.test(text)) return (v) => typeOf(v) === NULL;
  if (/^!=?\s*null$/i.test(text)) return (v) => typeOf(v) !== NULL;
  const [, op, rest] = /^(>=|<=|!=|<>|>|<|=|!)?([\s\S]*)$/.exec(text);
  const want = rest.trim();
  if (!want) return null;

  if (op === undefined || op === "!") {
    const needle = want.toLowerCase();
    const has = (v) => displayValue(v).toLowerCase().includes(needle);
    return op ? (v) => !has(v) : has;
  }
  // Text is compared as text and numbers as numbers, so `>2026-01-01` works on
  // dates; a number column never matches something that isn't one.
  const number = Number(want);
  const against = (v) => {
    const t = typeOf(v);
    if (t === NULL || t === BLOB) return NaN;
    if (t === TEXT) return collator.compare(v, want);
    return Number.isNaN(number) ? NaN : order(toNumber(v), /^[+-]?\d+$/.test(want) ? BigInt(want) : number);
  };
  const is = (v) => (typeOf(v) === NUMBER ? against(v) === 0 : typeOf(v) !== NULL && displayValue(v) === want);
  switch (op) {
    case ">": return (v) => against(v) > 0;
    case ">=": return (v) => against(v) >= 0;
    case "<": return (v) => against(v) < 0;
    case "<=": return (v) => against(v) <= 0;
    case "=": return is;
    default: return (v) => !is(v);
  }
}

/**
 * Which rows to show, in what order.
 * @param {any[][]} rows
 * @param {object} [view]
 * @param {string} [view.search]                  any column contains this
 * @param {Record<number, string>} [view.filters] by column index, see parseFilter
 * @param {{col:number, desc:boolean}} [view.sort]
 * @returns {number[]} indexes into rows
 */
export function arrange(rows, { search = "", filters = {}, sort = null } = {}) {
  const needle = search.trim().toLowerCase();
  const tests = Object.entries(filters).map(([col, f]) => [Number(col), parseFilter(f)]).filter(([, f]) => f);
  const out = [];
  rows.forEach((row, i) => {
    if (!tests.every(([col, test]) => test(row[col]))) return;
    if (needle && !row.some((v) => displayValue(v).toLowerCase().includes(needle))) return;
    out.push(i);
  });
  if (sort) {
    const sign = sort.desc ? -1 : 1;
    out.sort((a, b) => sign * compareValues(rows[a][sort.col], rows[b][sort.col]) || a - b);
  }
  return out;
}
