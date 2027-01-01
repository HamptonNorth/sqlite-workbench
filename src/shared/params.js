// The values a statement leaves open: ?, ?3, :id, @id and $id. Shared by the page,
// which asks for them, and the server, which won't run a statement without them -
// SQLite itself would quietly take each one as NULL.

import { splitStatements } from "./sql.js";
import { sqlLiteral } from "./values.js";

// Every place one is used: [{ index, start, end, text }]. The index is the number
// SQLite gives it: a name keeps its number, and a bare ? takes the next one.
function uses(sql) {
  const numbers = new Map();
  let last = 0;
  return splitStatements(sql).flatMap((s) => s.tokens).filter((t) => t.type === "param").map(({ text, start, end }) => {
    const numbered = /^\?(\d+)$/.exec(text);
    const index = numbered ? Number(numbered[1]) : numbers.get(text) ?? last + 1;
    if (text !== "?") numbers.set(text, index);
    last = Math.max(last, index);
    return { index, start, end, text };
  });
}

/**
 * What a statement needs values for, in the order they appear, each once.
 * @returns {{ name: string, index: number }[]}  a bare ? is named by its number: ?1
 */
export function parameters(sql) {
  const found = new Map();
  for (const { index, text } of uses(sql)) {
    if (!found.has(index)) found.set(index, { name: text === "?" ? `?${index}` : text, index });
  }
  return [...found.values()];
}

/** The statement with its values written in, for people to read. What runs has them bound. */
export function withValues(sql, params) {
  const names = new Map(parameters(sql).map((p) => [p.index, p.name]));
  let out = "", at = 0;
  for (const { index, start, end } of uses(sql)) {
    const literal = sqlLiteral(params[names.get(index)]);
    // Kept apart from what's before it: "a-:x" with -1 would otherwise start a comment.
    out += sql.slice(at, start) + (/[\w-]$/.test(sql.slice(at, start)) ? " " : "") + literal;
    at = end;
  }
  return out + sql.slice(at);
}
