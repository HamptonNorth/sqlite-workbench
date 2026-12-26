// Schema-aware completion for the SQL editor. Pure functions, no DOM: editor.js
// shows the results, and test/complete.test.js exercises this directly.
//
//   ../shared/sql.js   text -> tokens
//   scope.js           tokens -> what the caret can see
//   this file          what belongs here, and in what order
//
// The catalog comes from GET /catalog, i.e. from the database and from SQLite
// itself, so functions and pragmas match the version that will run the query.

import { tokenize, isWord, isPunct, unquoteIdent } from "../shared/sql.js";
import { scopeAt, findSource } from "./scope.js";
import { quoteIdent, suggestAlias } from "../shared/names.js";
import { findTable, joinConditions, neighbours } from "./relations.js";

// ---- matching ----------------------------------------------------------------
/**
 * How well does `typed` match `name`? Prefix beats word-initials (`pgid` ->
 * product_group_id) beats substring.
 * @returns {{score: number, ranges: number[]} | null}  ranges: matched [from, to] pairs
 */
export function match(typed, name) {
  if (!typed) return { score: 0, ranges: [] };
  const t = typed.toLowerCase(), n = name.toLowerCase();
  if (n === t) return { score: 100, ranges: [0, n.length] };
  if (n.startsWith(t)) return { score: 80, ranges: [0, t.length] };
  if (t.length < 2) return null;

  const wordStart = (i) => i === 0 || /[^a-z0-9]/i.test(name[i - 1]) || (/[A-Z]/.test(name[i]) && /[a-z]/.test(name[i - 1]));
  // Each typed letter either carries on from the last one or starts a word.
  const walk = (ti, ni) => {
    if (ti === t.length) return [];
    for (let i = ni; i < n.length; i++) {
      if (n[i] !== t[ti] || !(wordStart(i) || (ti > 0 && i === ni))) continue;
      const rest = walk(ti + 1, i + 1);
      if (rest) return [i, ...rest];
    }
    return null;
  };
  const hits = walk(0, 0);
  if (hits) return { score: 60, ranges: hits.flatMap((i) => [i, i + 1]) };
  const at = n.indexOf(t);
  return at === -1 ? null : { score: 40, ranges: [at, at + t.length] };
}

// ---- keywords, by where they make sense ----------------------------------------
const list = (s) => s.split(",").map((k) => k.trim());
const KW = {
  start: list("SELECT,INSERT INTO,UPDATE,DELETE FROM,WITH,CREATE TABLE,CREATE INDEX,CREATE UNIQUE INDEX,CREATE VIEW,CREATE TRIGGER,ALTER TABLE,DROP TABLE,DROP INDEX,DROP VIEW,DROP TRIGGER,EXPLAIN,EXPLAIN QUERY PLAN,PRAGMA,VALUES,REPLACE INTO,ANALYZE,REINDEX,VACUUM,FROM"),   // FROM: some write that line first
  operand: list("NOT,NULL,CASE,EXISTS,CAST,DISTINCT,SELECT,CURRENT_TIMESTAMP,CURRENT_DATE"),
  operator: list("AND,OR,NOT,IN,LIKE,GLOB,BETWEEN,IS,IS NULL,IS NOT NULL,IS NOT,NOT IN,NOT LIKE,COLLATE,ESCAPE,WHEN,THEN,ELSE,END,OVER,FILTER"),
  afterSource: list("WHERE,JOIN,LEFT JOIN,INNER JOIN,CROSS JOIN,FULL JOIN,RIGHT JOIN,NATURAL JOIN,ON,USING,GROUP BY,ORDER BY,LIMIT,AS,UNION,UNION ALL,INTERSECT,EXCEPT,RETURNING,SET,INDEXED BY"),
  afterSelect: list("FROM,AS,WHERE,UNION,UNION ALL,INTERSECT,EXCEPT"),
  afterWhere: list("GROUP BY,ORDER BY,LIMIT,HAVING,RETURNING,JOIN,LEFT JOIN,WHERE,UNION,UNION ALL,INTERSECT,EXCEPT"),
  afterSet: list("FROM,WHERE,RETURNING,ORDER BY,LIMIT"),
  afterOrder: list("ASC,DESC,NULLS FIRST,NULLS LAST,LIMIT,OFFSET,HAVING,ORDER BY,UNION,UNION ALL,INTERSECT,EXCEPT"),
  afterInto: list("VALUES,SELECT,DEFAULT VALUES,WITH,AS"),
  afterValues: list("ON CONFLICT,RETURNING,DO UPDATE SET,DO NOTHING"),
  ddl: list("IF NOT EXISTS,IF EXISTS,AS,TABLE,INDEX,VIEW,TRIGGER,ON,BEFORE,AFTER,INSTEAD OF,INSERT,UPDATE,UPDATE OF,DELETE,FOR EACH ROW,WHEN,BEGIN,END,RENAME TO,RENAME COLUMN,ADD COLUMN,DROP COLUMN,TO,WITHOUT ROWID,STRICT,UNIQUE,TEMP,VIRTUAL TABLE,USING,WHERE"),
  column: list("INTEGER,TEXT,REAL,BLOB,NUMERIC,ANY,PRIMARY KEY,AUTOINCREMENT,NOT NULL,UNIQUE,DEFAULT,CHECK,REFERENCES,FOREIGN KEY,COLLATE,GENERATED ALWAYS AS,VIRTUAL,STORED,ON DELETE CASCADE,ON DELETE SET NULL,ON UPDATE CASCADE,CONSTRAINT,CURRENT_TIMESTAMP"),
};
// Words that leave an expression waiting for its next operand.
const NEEDS_OPERAND = [
  "SELECT", "DISTINCT", "ALL", "WHERE", "ON", "AND", "OR", "NOT", "HAVING", "BY", "SET", "IN", "LIKE", "GLOB", "REGEXP", "MATCH",
  "BETWEEN", "IS", "CASE", "WHEN", "THEN", "ELSE", "LIMIT", "OFFSET", "RETURNING", "ESCAPE", "EXISTS", "FROM", "VALUES",
];

// ---- building the list ------------------------------------------------------
const KIND_RANK = { join: 8, column: 6, output: 5, source: 4, table: 3, cte: 3, view: 3, alias: 7, function: 2, pragma: 2, keyword: 1 };

function columnDetail(c, from) {
  return [from, c.type, c.pk && "PK", c.fk && `→ ${c.fk.table}${c.fk.column ? `.${c.fk.column}` : ""}`].filter(Boolean).join(" · ");
}
const columnItem = (c, from, text = quoteIdent(c.name)) =>
  ({ label: c.name, insert: text, kind: "column", detail: columnDetail(c, from) });

// Columns of every table in scope. One that exists in two of them is inserted
// with its table, since bare it would be an "ambiguous column name" error.
function scopedColumns({ sources, outer, clause }, catalog) {
  // `SELECT na|` with no FROM written yet: any table's column might be meant.
  if (!sources.length && !outer.length && clause === "select") {
    return Object.entries(catalog.tables ?? {}).flatMap(([name, t]) => t.columns.map((c) => columnItem(c, name)));
  }
  const owners = new Map();
  for (const s of sources) for (const c of s.columns) {
    const k = c.name.toLowerCase();
    owners.set(k, (owners.get(k) ?? 0) + 1);
  }
  const items = [];
  const add = (s, qualify) => {
    const ref = s.alias ?? s.name;
    for (const c of s.columns) {
      const col = quoteIdent(c.name);
      items.push(columnItem(c, ref, ref && qualify(c) ? `${quoteIdent(ref)}.${col}` : col));
    }
  };
  for (const s of sources) add(s, (c) => owners.get(c.name.toLowerCase()) > 1);
  for (const s of outer) add(s, () => true);
  return items;
}

const sourceItems = ({ sources, outer }) =>
  [...sources, ...outer].filter((s) => s.alias ?? s.name).map((s) => ({
    label: s.alias ?? s.name, insert: quoteIdent(s.alias ?? s.name), kind: "source",
    detail: s.alias && s.name ? `alias of ${s.name}` : s.kind,
  }));

function tableItems(scope, catalog, { readable = true } = {}) {
  const items = Object.entries(catalog.tables ?? {})
    .filter(([, t]) => readable || t.type !== "view")
    .map(([name, t]) => ({ label: name, insert: quoteIdent(name), kind: t.type === "view" ? "view" : "table", detail: t.type ?? "table" }));
  if (!readable) return items;
  const ctes = scope.ctes.map((c) => ({ label: c.name, insert: quoteIdent(c.name), kind: "cte", detail: "WITH" }));
  const fns = Object.keys(catalog.tableFunctions ?? {}).map((name) =>
    ({ label: name, insert: name, kind: "function", detail: "table function", call: true }));
  return [...ctes, ...items, ...fns];
}

const functionItems = (catalog) => (catalog.functions ?? []).map((f) =>
  ({ label: f.name, insert: f.name, kind: "function", detail: f.kind ?? "function", call: true, noArgs: f.noArgs }));

const keywordItems = (words) => [...new Set(words)].map((k) => ({ label: k, insert: k, kind: "keyword", detail: "" }));

// What fits at the caret. Returns { items, naming? }; `naming` means the user may
// well be making up a name here, so hold back unless a keyword is clearly meant.
function candidates(scope, catalog) {
  const { tokens, before, nested, opener, clause, sinceClause, target } = scope;
  const prev = before.at(-1);
  const verb = tokens[0]?.text.toUpperCase();
  const kw = (...names) => keywordItems(names.flatMap((n) => KW[n]));
  const tables = (o) => tableItems(scope, catalog, o);
  const expression = (extra = []) => [
    ...scopedColumns(scope, catalog), ...extra, ...sourceItems(scope), ...functionItems(catalog), ...kw("operand"),
  ];
  const targetColumns = (used) => {
    const taken = new Set(used.filter((t) => t.type === "word" || t.type === "ident").map((t) => unquoteIdent(t.text).toLowerCase()));
    return (target?.columns ?? []).filter((c) => !c.generated && !taken.has(c.name.toLowerCase())).map((c) => columnItem(c));
  };

  if (!prev && !nested) return { items: kw("start") };

  // ---- PRAGMA, CREATE, ALTER, DROP ----
  if (verb === "PRAGMA") {
    if (nested) return { items: tables() };
    return { items: before.length === 1
      ? (catalog.pragmas ?? []).map((p) => ({ label: p, insert: p, kind: "pragma", detail: "pragma" })) : [] };
  }
  if (isWord(prev, "DELETE")) return { items: keywordItems(["FROM"]) };
  if (isWord(prev, "INSERT")) return { items: keywordItems(["INTO", "OR REPLACE INTO", "OR IGNORE INTO"]) };
  if (isWord(prev, "OR") && isWord(before.at(-2), "INSERT")) return { items: keywordItems(["REPLACE INTO", "IGNORE INTO", "ABORT INTO", "FAIL INTO", "ROLLBACK INTO"]) };
  if (isWord(prev, "REPLACE") || (isWord(before.at(-2), "OR") && isWord(before.at(-3), "INSERT"))) return { items: keywordItems(["INTO"]) };
  if (isWord(prev, "EXPLAIN", "PLAN") && before.length <= 3) return { items: kw("start") };
  if (verb === "DROP" || verb === "ALTER") {
    if (isWord(prev, "TABLE", "VIEW") || (isWord(prev, "EXISTS") && isWord(tokens[1], "TABLE", "VIEW"))) return { items: tables({ readable: isWord(tokens[1], "VIEW") }) };
    if (isWord(prev, "COLUMN") && !isWord(before.at(-2), "ADD")) return { items: targetColumns([]) };
    return { items: kw(before.some((t) => isWord(t, "ADD")) ? "column" : "ddl"), naming: true };
  }
  if (verb === "CREATE" && !before.some((t) => isWord(t, "SELECT")) && !(clause === "where" && prev)) {
    if (isWord(prev, "REFERENCES") || (isWord(prev, "ON") && !nested)) return { items: tables({ readable: false }) };
    if (nested && opener.some((t) => isWord(t, "INDEX"))) return { items: [...targetColumns(before), ...functionItems(catalog)] };
    if (nested && opener.some((t) => isWord(t, "TABLE")) && prev && !isPunct(prev, ",")) return { items: kw("column"), naming: true };
    if (isWord(prev, "OF")) {
      return { items: (findTable(catalog, scope.triggerTable)?.columns ?? []).map((c) => columnItem(c)) };
    }
    if (isWord(prev, "AS")) return { items: keywordItems(["SELECT", "WITH"]) };
    if (!nested) return { items: kw("ddl"), naming: true };
    return { items: kw("column"), naming: true };
  }

  // ---- inside brackets ----
  if (nested) {
    const o = opener.at(-1);
    const atItem = !prev || isPunct(prev, ",");
    if (target && !opener.some((t) => isWord(t, "VALUES", "SELECT", "SET", "WHERE"))) {
      // INSERT INTO t (...)  and  ON CONFLICT (...)
      return { items: atItem ? targetColumns(isWord(o, "CONFLICT") ? [] : before) : [] };
    }
    if (isWord(o, "USING")) {
      const [last, ...rest] = [...scope.sources].reverse();
      const shared = (last?.columns ?? []).filter((c) => rest.some((s) => s.columns.some((d) => d.name.toLowerCase() === c.name.toLowerCase())));
      return { items: atItem ? shared.map((c) => columnItem(c)) : [] };
    }
    const inFrom = !prev && (isWord(o, "FROM", "JOIN") || (scope.clause === "from" && isPunct(o, ",")));
    if (inFrom) return { items: [...keywordItems(["SELECT", "WITH", "VALUES"]), ...tables()] };
    if (!prev && isWord(o, "AS", "MATERIALIZED")) return { items: keywordItems(["SELECT", "WITH", "VALUES"]) };
    if (isWord(o, "OVER")) {
      if (atItem && !prev) return { items: keywordItems(["PARTITION BY", "ORDER BY"]) };
      if (!isWord(prev, "BY") && !isPunct(prev, ",")) return { items: keywordItems(["ORDER BY", "ASC", "DESC", "ROWS", "RANGE"]) };
    }
  }

  // ---- table names ----
  const inFromList = clause === "from" && !nested;
  if (inFromList && (sinceClause.length === 0 || isPunct(prev, ","))) {
    return { items: [...(isWord(prev, "JOIN") ? joinItems(scope, catalog) : []), ...tables()] };
  }
  if (clause === "into" && sinceClause.length === 0) return { items: [...tables({ readable: false }), ...keywordItems(["OR REPLACE", "OR IGNORE"])] };

  // ---- a new alias, or what follows a table ----
  if (inFromList || (clause === "into" && !nested)) {
    if (isWord(prev, "AS")) return { items: aliasItems(scope, before.at(-2)), naming: true };
    if (isWord(prev, "OR")) return { items: keywordItems(["REPLACE", "IGNORE", "ABORT", "FAIL", "ROLLBACK"]) };
    if (clause === "into") {
      const updating = before.some((t) => isWord(t, "UPDATE"));
      return { items: updating ? keywordItems(["SET", "AS"]) : kw("afterInto"), naming: true };
    }
    if (isWord(prev, "LEFT", "RIGHT", "FULL", "INNER", "CROSS", "NATURAL", "OUTER")) return { items: keywordItems(["JOIN", "OUTER JOIN"]) };
    // Once it has an alias, the next word can only be a keyword.
    const alias = aliasItems(scope, prev);
    return { items: [...alias, ...kw("afterSource")], naming: alias.length > 0 };
  }

  // ---- UPDATE t SET col = ... ----
  if (clause === "set" && !nested && (sinceClause.length === 0 || isPunct(prev, ","))) {
    const assigned = sinceClause.filter((t, i) => isPunct(sinceClause[i + 1], "="));
    return { items: targetColumns(assigned) };
  }
  if (isWord(prev, "CONFLICT", "NOTHING") || (clause === "values" && !nested && prev && !isWord(prev, "VALUES") && !isPunct(prev, ","))) {
    return { items: kw("afterValues") };
  }
  if (isWord(prev, "DO")) return { items: keywordItems(["UPDATE SET", "NOTHING"]) };
  if (isWord(prev, "GROUP", "ORDER")) return { items: keywordItems(["BY"]) };
  if (isWord(prev, "AS")) return { items: [] };

  // ---- expressions ----
  const wantsOperand = !prev || isWord(prev, ...NEEDS_OPERAND) || (prev.type === "punct" && !(isPunct(prev, "*") && isStar(before)));
  if (wantsOperand) {
    // ORDER BY and friends can use the names this SELECT gives its results.
    const outputs = ["order", "group", "having"].includes(clause)
      ? scope.outputs.filter((o) => o.alias).map((o) => ({ label: o.name, insert: quoteIdent(o.name), kind: "output", detail: "result column" }))
      : [];
    // The columns are often filled in last: `SELECT` / `FROM t`, then back up.
    const from = clause === "select" && !nested && (isPunct(prev, ",") || isWord(prev, "SELECT", "DISTINCT", "ALL"));
    const on = isWord(prev, "ON") && !nested ? onItems(scope, prev, catalog) : [];
    return { items: [...on, ...expression(outputs), ...(from ? keywordItems(["FROM"]) : [])] };
  }
  const next = nested ? [] : { select: "afterSelect", order: "afterOrder", group: "afterOrder", limit: "afterOrder", set: "afterSet", returning: "afterSelect" }[clause] ?? "afterWhere";
  return { items: kw(...[].concat(next), "operator"), naming: (clause === "select" || clause === "returning") && !isPunct(prev, "*") };
}

// `*` after SELECT, a comma or a dot is "all columns"; elsewhere it multiplies.
function isStar(before) {
  const p = before.at(-2);
  return !p || isPunct(p, ",") || isPunct(p, ".") || isWord(p, "SELECT", "DISTINCT", "ALL", "RETURNING");
}

// ---- foreign-key joins ----
const realTables = (sources, catalog) =>
  sources.filter((s) => s.kind === "table" && findTable(catalog, s.name)).map((s) => ({ table: s.name, ref: s.alias ?? s.name, source: s }));

// After JOIN: a whole join, for each table a foreign key away from one already
// in the query. Aliased if the query's own tables are, or if it needs to be.
function joinItems(scope, catalog) {
  // Tables after the caret can't be referred to from this ON clause.
  const present = realTables(scope.sources.filter((s) => s.start < scope.caret), catalog);
  const taken = [...scope.sources, ...scope.outer].flatMap((s) => [s.alias, s.name]).filter(Boolean);
  const items = [];
  for (const near of [...present].reverse()) for (const table of neighbours(near.table, catalog)) {
    const clash = taken.some((t) => t.toLowerCase() === table.toLowerCase());
    const alias = clash || present.some((p) => p.source.alias) ? suggestAlias(table, taken) : null;
    const name = quoteIdent(table) + (alias ? ` ${alias}` : "");
    for (const on of joinConditions({ table, ref: alias ?? table }, near, catalog)) {
      items.push({ label: `${name} ON ${on}`, insert: `${name} ON ${on}`, kind: "join", detail: "foreign key", matchOn: table });
    }
  }
  return items;
}

// After ON: the condition linking the table just joined to an earlier one.
function onItems(scope, onToken, catalog) {
  const present = realTables(scope.sources.filter((s) => s.start < onToken.start), catalog);
  const joined = present.pop();
  // The table being joined must be a real one, or `joined` is an earlier table.
  if (!joined || joined.source !== scope.sources.filter((s) => s.start < onToken.start).at(-1)) return [];
  return present.reverse().flatMap((p) => joinConditions(joined, p, catalog))
    .map((on) => ({ label: on, insert: on, kind: "join", detail: "foreign key" }));
}

function aliasItems(scope, tableToken) {
  if (tableToken?.type !== "word" && tableToken?.type !== "ident") return [];
  const table = unquoteIdent(tableToken.text);
  const src = scope.sources.findLast((s) => s.name?.toLowerCase() === table.toLowerCase());
  if (!src) return [];   // the token was itself an alias, or a keyword
  const taken = [...scope.sources, ...scope.outer].flatMap((s) => [s.alias, s.name]).filter(Boolean);
  // The word being typed may already have been read as this table's alias.
  const alias = suggestAlias(table, taken.filter((a) => a !== src.alias));
  return [{ label: alias, insert: alias, kind: "alias", detail: `alias for ${src.name}` }];
}

function qualified(qualifier, scope, catalog) {
  const key = qualifier.toLowerCase();
  if ((key === "main" || key === "temp") && !findSource(qualifier, scope.sources)) {
    return tableItems({ ctes: [] }, { tables: catalog.tables }, {});
  }
  const source =
    findSource(qualifier, scope.sources) ??
    findSource(qualifier, scope.outer) ??
    (scope.triggerTable && (key === "new" || key === "old") ? findTable(catalog, scope.triggerTable) : null) ??
    (key === "excluded" ? scope.target : null) ??
    findTable(catalog, qualifier);   // named in full, before there's a FROM
  return (source?.columns ?? []).map((c) => columnItem(c, source.name ?? qualifier));
}

// Could a comma-separated list of columns go here? Then several can be ticked.
function takesList({ before, nested, clause, target, opener }, dotted) {
  const prev = (dotted ? before.slice(0, -2) : before).at(-1);
  if (nested) {
    const list = isWord(opener.at(-1), "USING", "CONFLICT") || (target && !opener.some((t) => isWord(t, "VALUES", "SELECT", "SET", "WHERE")));
    return !dotted && !!list && (!prev || isPunct(prev, ","));
  }
  return ["select", "returning", "group", "order"].includes(clause) &&
    (isPunct(prev, ",") || isWord(prev, "SELECT", "DISTINCT", "ALL", "BY", "RETURNING"));
}

/**
 * Completions for the caret position.
 * @param {object} o
 * @param {string} o.sql     full editor contents
 * @param {number} o.caret   caret offset
 * @param {object} o.catalog { tables: { name: { type, columns: [{name,type,pk,fk}] } },
 *   tables also carry foreignKeys: [{ table, from: [col], to: [col] }];
 *   functions: [{name, kind, noArgs}], pragmas: [name], tableFunctions: { name: [column] } }
 * @param {boolean} [o.force] explicit request (Ctrl+Space): suggest even with
 *   nothing typed, where typing-as-you-go would stay quiet.
 * @returns {{from: number, to: number, items: object[], multi: boolean, qualifier: string} | null}
 *   items, best first, are { label, insert, kind, detail, ranges, call?, noArgs? }.
 *   multi: several columns may go here, comma-separated. qualifier: the `p.` already
 *   typed, which each further column needs repeated.
 */
export function completionsFor({ sql, caret, catalog = {}, force = false } = {}) {
  const text = String(sql ?? "");
  const tokens = tokenize(text);
  // The token being typed: one that ends at the caret, or that the caret is in.
  const at = tokens.find((t) => t.start < caret && (caret < t.end || (caret === t.end && (t.open || t.type !== "punct"))));
  if (at && ["string", "blob", "number", "param"].includes(at.type)) return null;
  if (at?.type === "comment" && (at.open || caret < at.end || at.text.startsWith("--"))) return null;

  const naming = at?.type === "word" || at?.type === "ident";
  if (at?.type === "ident" && !at.open && caret === at.end) return null;   // "name"| is finished
  const from = naming ? at.start : caret;
  const to = at?.type === "ident" ? at.end : caret;
  const typed = naming ? (at.type === "ident" ? text.slice(from + 1, caret) : text.slice(from, caret)) : "";

  const i = tokens.findIndex((t) => t.start >= from);
  const prior = tokens.slice(0, i === -1 ? tokens.length : i).filter((t) => t.type !== "comment");
  const dotted = isPunct(prior.at(-1), ".");
  // Every space would open a menu; only after JOIN and ON is one worth it unasked.
  const bare = !dotted && !typed && !force;
  if (bare && !isWord(prior.at(-1), "JOIN", "ON")) return null;

  const scope = { ...scopeAt(text, from, catalog), caret: from };
  let found;
  if (dotted) {
    const q = prior.at(-2);
    if (q?.type !== "word" && q?.type !== "ident") return null;
    found = { items: qualified(unquoteIdent(q.text), scope, catalog) };
  } else {
    found = candidates(scope, catalog);
    if (bare) found.items = found.items.filter((it) => it.kind === "join");
  }

  // Keywords follow the case you're typing in.
  const lower = /^[a-z]/.test(typed);
  const items = [];
  const seen = new Set();
  for (const [order, item] of found.items.entries()) {
    if (at?.type === "ident" && !["column", "table", "view", "cte", "source", "output"].includes(item.kind)) continue;
    const m = match(typed, item.matchOn ?? item.label);
    if (!m) continue;
    // Loose matches are for your own names; for SQL's they'd just be noise.
    if (typed && ["keyword", "function", "pragma"].includes(item.kind) && m.score < 80) continue;
    if (found.naming && !force && item.kind === "keyword" && typed.length < 2) continue;
    const key = `${item.kind}:${item.detail}:${item.insert}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const cased = item.kind === "keyword" && lower
      ? { label: item.label.toLowerCase(), insert: item.insert.toLowerCase() } : {};
    items.push({ ...item, ...cased, ranges: m.ranges, score: m.score, order });
  }
  // Schema order within a kind: a table's own column order is more recognisable
  // than an alphabetical one.
  items.sort((a, b) => b.score - a.score || KIND_RANK[b.kind] - KIND_RANK[a.kind] || a.order - b.order);

  // Nothing left to add: let Enter be Enter.
  const done = (it) => it.insert === typed && !it.call;
  if (!items.length || (!force && (items.some((it) => it.kind === "keyword" && done(it)) || items.every(done)))) return null;
  const multi = takesList(scope, dotted);
  const qualifier = multi && dotted ? text.slice(prior.at(-2).start, from) : "";
  return { from, to, multi, qualifier, items: items.map(({ score, order, matchOn, ...it }) => it) };
}
