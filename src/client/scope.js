// What the caret can see: which tables, aliases, CTEs and subqueries are in
// scope, and which part of the statement it is in.
//
// This reads structure, not grammar. Tokens are nested by parentheses, and each
// SELECT looks for its own FROM list, so it copes with half-typed SQL and with a
// FROM clause that comes after the caret. Anything it can't work out it leaves
// out: a wrong suggestion is worse than none.

import { splitStatements, isWord, isPunct, unquoteIdent } from "../shared/sql.js";

const COMPOUND = ["UNION", "INTERSECT", "EXCEPT"];

// Words that can't be an alias, so `orders WHERE` isn't "orders AS WHERE".
const NOT_ALIAS = new Set((
  "AS ON USING WHERE GROUP ORDER HAVING LIMIT OFFSET WINDOW UNION INTERSECT EXCEPT JOIN INNER LEFT RIGHT " +
  "FULL OUTER CROSS NATURAL SET VALUES DEFAULT SELECT RETURNING INDEXED NOT FROM WITH DO BEGIN WHEN FOR " +
  "ADD DROP RENAME AND OR"
).split(" "));

// Clause keywords, by the name completion uses for them.
const CLAUSES = {
  SELECT: "select", FROM: "from", JOIN: "from", WHERE: "where", ON: "on", USING: "using", HAVING: "having",
  LIMIT: "limit", OFFSET: "limit", SET: "set", VALUES: "values", RETURNING: "returning", INTO: "into",
  UPDATE: "into", GROUP: "group", ORDER: "order", WINDOW: "window", WHEN: "where",
};

const isName = (n) => n?.type === "word" || n?.type === "ident";
const nameOf = (n) => (n.type === "ident" ? unquoteIdent(n.text) : n.text);
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

// ---- nesting -----------------------------------------------------------------
// Turn a flat token list into nested groups: { type: "group", items, start, end }.
function nest(tokens) {
  const root = { type: "group", items: [], start: 0, end: Infinity };
  const stack = [root];
  for (const tok of tokens) {
    if (isPunct(tok, "(")) {
      const g = { type: "group", items: [], start: tok.start, end: Infinity };
      stack.at(-1).items.push(g);
      stack.push(g);
    } else if (isPunct(tok, ")") && stack.length > 1) {
      stack.pop().end = tok.end;
    } else {
      stack.at(-1).items.push(tok);
    }
  }
  return root;
}

const isQuery = (group) => isWord(group.items[0], "SELECT", "WITH", "VALUES");

function splitOn(items, test) {
  const parts = [[]];
  for (const it of items) (test(it) ? parts.push([]) : parts.at(-1).push(it));
  return parts;
}

// ---- sources -----------------------------------------------------------------
// A source is one entry of a FROM list:
//   { name, alias, columns, kind, start }   columns: [{ name, type?, pk?, fk? }]
// `partial` marks one whose columns aren't all known by name; `using` lists the
// columns a USING clause (or `natural` join) merges with the tables before it.
function resolveTable(name, ctes, catalog) {
  const cte = ctes.findLast((c) => same(c.name, name));
  if (cte) return { name: cte.name, columns: cte.columns, partial: cte.partial, kind: "cte" };
  for (const [table, t] of Object.entries(catalog.tables ?? {})) {
    if (same(table, name)) return { name: table, columns: t.columns, kind: t.type ?? "table" };
  }
  return null;
}

function readSource(items, i, ctes, catalog) {
  let source = null;
  const first = items[i];
  if (first?.type === "group") {
    i++;
    // `(a JOIN b ON ...)` contributes a and b themselves; only a query is new.
    if (!isQuery(first)) return { next: i, sources: readFromList(first.items, 0, ctes, catalog) };
    source = { name: null, ...queryColumns(first.items, ctes, catalog), kind: "subquery" };
  } else if (isName(first) && !(first.type === "word" && NOT_ALIAS.has(first.text.toUpperCase()))) {
    i++;
    let nameToken = first, schema = null;
    if (isPunct(items[i], ".") && isName(items[i + 1])) {   // main.t
      schema = nameOf(first);
      nameToken = items[i + 1];
      i += 2;
    }
    const name = nameOf(nameToken);
    source = resolveTable(name, ctes, catalog) ??
      { name, columns: [], partial: true, kind: "unknown", schema, nameToken, call: items[i]?.type === "group" };
    if (items[i]?.type === "group" && catalog.tableFunctions?.[name.toLowerCase()]) {
      source = { name, columns: catalog.tableFunctions[name.toLowerCase()].map((c) => ({ name: c })), kind: "function" };
      i++;
    }
  }
  if (!source) return { next: i + 1, sources: [] };

  let alias = null;
  if (isWord(items[i], "AS") && isName(items[i + 1])) { alias = nameOf(items[i + 1]); i += 2; }
  else if (items[i]?.type === "ident" || (items[i]?.type === "word" && !NOT_ALIAS.has(items[i].text.toUpperCase()))) {
    alias = nameOf(items[i++]);
  }
  return { next: i, sources: [{ ...source, alias, start: first.start, end: items[i - 1].end }] };
}

// Everything named from items[i] on: `a, b JOIN c ON ...`, to the end of FROM.
function readFromList(items, i, ctes, catalog) {
  const out = [];
  let expecting = true, natural = false;
  while (i < items.length) {
    const it = items[i];
    if (isWord(it, "WHERE", "GROUP", "ORDER", "HAVING", "LIMIT", "WINDOW", "SET", "RETURNING", "SELECT")) break;
    if (isPunct(it, ",") || isWord(it, "JOIN")) { expecting = true; i++; continue; }
    if (!expecting) {
      if (isWord(it, "NATURAL")) natural = true;
      if (isWord(it, "USING") && items[i + 1]?.type === "group" && out.length) {
        out.at(-1).using = items[i + 1].items.filter(isName).map(nameOf);
      }
      i++;
      continue;
    }
    const r = readSource(items, i, ctes, catalog);
    if (natural && r.sources[0]) r.sources[0].natural = true;
    out.push(...r.sources);
    expecting = natural = false;
    i = r.next;
  }
  return out;
}

// `IS DISTINCT FROM x` is a comparison, not a FROM clause.
const startsFrom = (items, i) =>
  isWord(items[i], "FROM") && !(isWord(items[i - 1], "DISTINCT") && isWord(items[i - 2], "IS", "NOT"));

function coreSources(items, ctes, catalog) {
  const out = [];
  for (let i = 0; i < items.length; i++) {
    if (startsFrom(items, i)) {
      out.push(...readFromList(items, i + 1, ctes, catalog));
      break;
    }
    // INSERT INTO t / UPDATE [OR x] t / ALTER TABLE t / CREATE INDEX i ON t
    let at = -1;
    if (isWord(items[i], "INTO")) at = i + 1;
    else if (isWord(items[i], "UPDATE") && !isWord(items[i - 1], "DO") && !isWord(items[i + 1], "SET", "OF", "ON")) {
      at = isWord(items[i + 1], "OR") ? i + 3 : i + 1;
    } else if (isWord(items[i], "TABLE") && isWord(items[0], "ALTER")) at = i + 1;
    else if (isWord(items[i], "ON") && isWord(items[0], "CREATE") && out.length === 0) at = i + 1;
    if (at > 0) {
      const r = readSource(items, at, ctes, catalog);
      out.push(...r.sources.map((s) => ({ ...s, target: true })));
      i = Math.max(i, r.next - 1);
    }
  }
  return out;
}

// ---- WITH ----------------------------------------------------------------------
function readCtes(items, outer, catalog) {
  if (!isWord(items[0], "WITH")) return { ctes: outer, rest: 0 };
  const ctes = [...outer];
  let i = isWord(items[1], "RECURSIVE") ? 2 : 1;
  while (isName(items[i])) {
    const name = nameOf(items[i++]);
    let names = null;
    if (items[i]?.type === "group") {
      names = splitOn(items[i++].items, (t) => isPunct(t, ",")).filter((p) => isName(p[0])).map((p) => nameOf(p[0]));
    }
    if (!isWord(items[i], "AS")) break;
    i++;
    while (isWord(items[i], "NOT", "MATERIALIZED")) i++;
    if (items[i]?.type !== "group") break;
    const inner = queryColumns(items[i].items, ctes, catalog);
    ctes.push({
      name, body: items[i],
      ...(names ? { columns: names.map((n, k) => ({ ...inner.all[k], name: n })) } : inner),
    });
    i++;
    if (!isPunct(items[i], ",")) break;
    i++;
  }
  return { ctes, rest: i };
}

// ---- output columns of a query ----------------------------------------------
// Unnamed results (`SELECT count(*)`) have a null name in `all`, and make the
// list partial: `*` can't be written out from it.
const outputColumns = (all) => ({ all, columns: all.filter((c) => c.name), partial: all.some((c) => !c.name) });

function queryColumns(items, outer, catalog) {
  const { ctes, rest } = readCtes(items, outer, catalog);
  // A compound's column names come from its first SELECT.
  const core = splitOn(items.slice(rest), (t) => isWord(t, ...COMPOUND))[0];
  if (isWord(core[0], "VALUES")) {
    const width = core[1]?.type === "group" ? splitOn(core[1].items, (t) => isPunct(t, ",")).length : 0;
    return outputColumns(Array.from({ length: width }, (_, i) => ({ name: `column${i + 1}` })));
  }
  return outputColumns(selectList(core, coreSources(core, ctes, catalog)));
}

const UNNAMED = { name: null };
const starColumns = (s) => (s.partial ? [...s.columns, UNNAMED] : s.columns);

// The outputs of one SELECT, `*` expanded.
function selectList(core, sources) {
  if (!isWord(core[0], "SELECT")) return [];
  let i = isWord(core[1], "DISTINCT", "ALL") ? 2 : 1;
  const list = [];
  for (; i < core.length; i++) {
    if (startsFrom(core, i) || isWord(core[i], "WHERE", "GROUP", "ORDER", "LIMIT", "HAVING", "WINDOW")) break;
    list.push(core[i]);
  }
  return splitOn(list, (t) => isPunct(t, ",")).flatMap((e) => {
    const last = e.at(-1);
    if (isPunct(last, "*")) {
      if (e.length === 1) return sources.flatMap(starColumns);
      const q = isPunct(e.at(-2), ".") && isName(e.at(-3)) ? findSource(nameOf(e.at(-3)), sources) : null;
      return q ? starColumns(q) : [UNNAMED];
    }
    if (!last) return [];
    if (!isName(last)) return [UNNAMED];
    const name = nameOf(last);
    if (isWord(last, "END", "NULL")) return [UNNAMED];
    const prev = e.at(-2);
    if (!prev || isPunct(prev, ".")) {
      const from = prev && isName(e.at(-3)) ? [findSource(nameOf(e.at(-3)), sources)] : sources;
      const known = from.flatMap((s) => s?.columns ?? []).find((c) => same(c.name, name));
      return [{ ...known, name }];
    }
    // `expr AS n` or `count(*) n`; but in `a + b` the last name is no alias.
    return isWord(prev, "AS") || (prev.type !== "punct" && !isWord(prev, "AND", "OR", "NOT", "LIKE", "IN", "IS")) ? [{ name, alias: true }] : [UNNAMED];
  });
}

export function findSource(name, sources) {
  // An alias hides the table's own name, but accept that too while typing.
  return sources.find((s) => s.alias && same(s.alias, name)) ?? sources.find((s) => s.name && same(s.name, name)) ?? null;
}

// ---- the whole script -----------------------------------------------------------
/** Every FROM/JOIN/INTO/UPDATE/... entry that names no table, view or CTE we know of. */
export function unknownSources(sql, catalog) {
  const out = [];
  const visit = (group, outer) => {
    let ctes = outer, rest = 0;
    if (group.query) ({ ctes, rest } = readCtes(group.items, outer, catalog));
    if (group.query) {
      for (const core of splitOn(group.items.slice(rest), (t) => isWord(t, ...COMPOUND))) {
        out.push(...coreSources(core, ctes, catalog).filter((s) => s.kind === "unknown"));
      }
    }
    // SQLite lets the tables of one WITH refer to each other in any order.
    for (const it of group.items) if (it.type === "group") visit({ items: it.items, query: isQuery(it) }, ctes);
  };
  for (const { tokens, trigger } of splitStatements(sql)) {
    const begin = trigger ? tokens.findIndex((t) => isWord(t, "BEGIN")) : -1;
    const parts = begin === -1 ? [tokens]
      : [tokens.slice(0, begin), ...splitOn(tokens.slice(begin + 1), (t) => isPunct(t, ";"))];
    for (const part of parts) if (part.length) visit({ items: nest(part).items, query: true }, []);
  }
  return out;
}

// ---- the caret ------------------------------------------------------------------
// Inside CREATE TRIGGER ... BEGIN, the statement that matters is the inner one.
function triggerPart(tokens, caret) {
  const begin = tokens.findIndex((t) => isWord(t, "BEGIN"));
  const header = begin === -1 ? tokens : tokens.slice(0, begin);
  const on = header.findIndex((t) => isWord(t, "ON"));
  const table = on !== -1 && isName(header[on + 1]) ? nameOf(header[on + 1]) : null;
  if (begin === -1 || caret < tokens[begin].end) return { tokens: header, table };
  const body = tokens.slice(begin + 1);
  let from = 0, to = body.length;
  body.forEach((t, i) => {
    if (!isPunct(t, ";")) return;
    if (t.end <= caret) from = i + 1;
    else if (to === body.length) to = i;
  });
  return { tokens: body.slice(from, to), table };
}

/**
 * @param {string} sql
 * @param {number} caret  where the word being completed STARTS
 * @returns the statement as seen from the caret:
 *   tokens    the statement's tokens
 *   before    tokens and groups before the caret at its own nesting level
 *   nested    true inside brackets that aren't a query: arguments, a column list
 *   opener    what stands before the enclosing "(", or null at the top
 *   sources   this SELECT's FROM list; outer: those of enclosing queries
 *   target    the table being inserted into, updated, altered or indexed
 *   ctes      WITH names visible here
 *   outputs   this SELECT's named result columns (ORDER BY may use them)
 *   clause    "select", "from", "where", "set", ... or null
 *   sinceClause  items between that clause's keyword and the caret
 */
export function scopeAt(sql, caret, catalog) {
  const stmt = splitStatements(sql, { keepEmpty: true }).find((s) => caret <= s.end) ?? { tokens: [] };
  let { tokens } = stmt, triggerTable = null;
  if (stmt.trigger) ({ tokens, table: triggerTable } = triggerPart(tokens, caret));

  let group = nest(tokens), nested = false, opener = null;
  let ctes = [], outer = [], own = [], core = [];
  for (;;) {
    if (nested) {
      core = group.items;   // sees what the query around it sees
    } else {
      const read = readCtes(group.items, ctes, catalog);
      // Inside a CTE's own body, that CTE and later ones aren't defined yet -
      // except to itself, when recursive.
      const inside = read.ctes.findIndex((c, i) => i >= ctes.length && caret > c.body.start && caret < c.body.end);
      ctes = inside === -1 ? read.ctes : read.ctes.slice(0, inside + (isWord(group.items[1], "RECURSIVE") ? 1 : 0));
      outer = [...own, ...outer];
      // This level's SELECT: the stretch between compound operators round the caret.
      core = inside === -1 ? group.items.slice(read.rest) : [];
      let from = 0, to = core.length;
      core.forEach((it, i) => {
        if (!isWord(it, ...COMPOUND)) return;
        if (it.end <= caret) from = i + (isWord(core[i + 1], "ALL") && core[i + 1].end <= caret ? 2 : 1);
        else if (to === core.length) to = i;
      });
      core = core.slice(from, to);
      own = coreSources(core, ctes, catalog);
    }
    const next = group.items.findIndex((it) => it.type === "group" && caret > it.start && caret < it.end);
    if (next === -1) break;
    opener = group.items.slice(0, next);
    group = group.items[next];
    nested = !isQuery(group);
  }

  const before = (core.length ? core : group.items).filter((it) => it.start < caret);
  let clause = null, sinceClause = before;
  for (let i = before.length - 1; i >= 0; i--) {
    const c = before[i].type === "word" ? CLAUSES[before[i].text.toUpperCase()] : undefined;
    if (!c || (isWord(before[i], "FROM") && !startsFrom(before, i))) continue;
    if (isWord(before[i], "WHEN") && !isWord(tokens[0], "CREATE")) continue;   // CASE WHEN
    clause = c;
    sinceClause = before.slice(i + 1);
    break;
  }
  if ((clause === "group" || clause === "order") && isWord(sinceClause[0], "BY")) sinceClause = sinceClause.slice(1);

  // In INSERT INTO t SELECT ..., the SELECT can't see t's columns.
  const target = own.find((s) => s.target) ?? null;
  const selecting = core.some((it) => isWord(it, "SELECT") && it.start < caret);
  return {
    tokens, before, nested, opener, clause, sinceClause, ctes, outer, target, triggerTable,
    sources: selecting ? own.filter((s) => !s.target) : own,
    outputs: selectList(core, own.filter((s) => !s.target)).filter((c) => c.name),
  };
}
