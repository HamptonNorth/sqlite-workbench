// `*` written out as the columns it stands for.

import { tokenize, isWord, isPunct, unquoteIdent } from "../shared/sql.js";
import { scopeAt, findSource } from "./scope.js";
import { quoteIdent } from "../shared/names.js";

/**
 * @param caret  just after the `*`
 * @returns {{from: number, to: number, insert: string} | null}  null when this isn't
 *   a "all columns" star, or when not every column is known: a list with one
 *   missing would quietly change the result.
 */
export function expandStar({ sql, caret, catalog }) {
  const tokens = tokenize(sql).filter((t) => t.type !== "comment");
  const at = tokens.findIndex((t) => t.end === caret && isPunct(t, "*"));
  if (at === -1) return null;
  const dotted = isPunct(tokens[at - 1], ".");
  const from = dotted ? tokens[at - 2]?.start : tokens[at].start;
  if (from === undefined) return null;

  const { before, nested, clause, sources, target } = scopeAt(sql, from, catalog);
  const prev = before.at(-1);
  const listStart = isPunct(prev, ",") || isWord(prev, "SELECT", "DISTINCT", "ALL", "RETURNING");
  if (nested || !listStart || !["select", "returning"].includes(clause)) return null;

  const out = [];
  if (clause === "returning") {
    if (dotted || !target || target.partial) return null;
    out.push(...target.columns.map((c) => quoteIdent(c.name)));
  } else if (dotted) {
    const source = findSource(unquoteIdent(tokens[at - 2].text), sources);
    if (!source || source.partial) return null;
    const ref = sql.slice(from, tokens[at].start);
    out.push(...source.columns.map((c) => ref + quoteIdent(c.name)));
  } else {
    if (!sources.length || sources.some((s) => s.partial)) return null;
    // Columns merged by USING or NATURAL appear once in `*`, and unqualified.
    const seen = new Set(), merged = new Set();
    for (const s of sources) {
      for (const c of s.using ?? []) merged.add(c.toLowerCase());
      if (s.natural) for (const c of s.columns) if (seen.has(c.name.toLowerCase())) merged.add(c.name.toLowerCase());
      for (const c of s.columns) seen.add(c.name.toLowerCase());
    }
    const written = new Set();
    for (const s of sources) for (const c of s.columns) {
      const key = c.name.toLowerCase();
      if (merged.has(key)) {
        if (!written.has(key)) out.push(quoteIdent(c.name));
        written.add(key);
      } else {
        const ref = s.alias ?? s.name;
        if (!ref && sources.length > 1) return null;
        out.push(sources.length > 1 ? `${quoteIdent(ref)}.${quoteIdent(c.name)}` : quoteIdent(c.name));
      }
    }
  }
  return out.length ? { from, to: caret, insert: out.join(", ") } : null;
}
