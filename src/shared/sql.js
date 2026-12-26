// A SQLite tokenizer, and splitting a script into statements. Shared by the
// server ("one statement per run") and the editor's autocomplete.
//
// Token rules follow SQLite's own tokenize.c. It never fails: an unfinished
// string or comment simply runs to the end, flagged `open`, because in an editor
// half-typed SQL is the normal case.

const WORD_START = /[A-Za-z_\u0080-\uffff]/;
const WORD_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;
const CLOSER = { "'": "'", '"': '"', "`": "`", "[": "]" };

/**
 * @returns {{type: "word"|"ident"|"string"|"number"|"blob"|"param"|"comment"|"punct",
 *   text: string, start: number, end: number, open?: boolean}[]}
 *   "word" is an unquoted name or keyword; "ident" a quoted name.
 */
export function tokenize(sql) {
  const s = String(sql ?? "");
  const out = [];
  let i = 0;
  while (i < s.length) {
    const start = i, c = s[i];
    let type, open = false;
    if (/\s/.test(c)) { i++; continue; }

    if (c === "-" && s[i + 1] === "-") {
      type = "comment";
      const nl = s.indexOf("\n", i);
      open = nl === -1;
      i = open ? s.length : nl;
    } else if (c === "/" && s[i + 1] === "*") {
      type = "comment";
      const end = s.indexOf("*/", i + 2);
      open = end === -1;
      i = open ? s.length : end + 2;
    } else if (CLOSER[c] || (/[xX]/.test(c) && s[i + 1] === "'")) {
      type = c === "'" ? "string" : CLOSER[c] ? "ident" : "blob";
      if (type === "blob") i++;
      const close = CLOSER[s[i]];
      for (i++, open = true; i < s.length; i++) {
        if (s[i] !== close) continue;
        if (close !== "]" && s[i + 1] === close) { i++; continue; }   // doubled = escaped
        i++; open = false; break;
      }
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(s[i + 1] ?? ""))) {
      type = "number";
      i += /^(?:0[xX][0-9a-fA-F_]+|(?:[0-9][0-9_]*)?(?:\.[0-9_]*)?(?:[eE][+-]?[0-9_]+)?)/.exec(s.slice(i))[0].length;
    } else if (/[?:@$#]/.test(c)) {
      type = "param";
      for (i++; i < s.length && WORD_CHAR.test(s[i]); i++);
    } else if (WORD_START.test(c)) {
      type = "word";
      for (i++; i < s.length && WORD_CHAR.test(s[i]); i++);
    } else {
      type = "punct";
      i += /^(?:->>|->|\|\||<<|>>|<=|>=|<>|==|!=)/.exec(s.slice(i, i + 3))?.[0].length ?? 1;
    }
    const tok = { type, text: s.slice(start, i), start, end: i };
    if (open) tok.open = true;
    out.push(tok);
  }
  return out;
}

export const isWord = (tok, ...words) => tok?.type === "word" && words.includes(tok.text.toUpperCase());
export const isPunct = (tok, text) => tok?.type === "punct" && tok.text === text;

/** `"users"`, `[users]`, `` `users` `` -> users */
export function unquoteIdent(text) {
  const s = String(text ?? "").trim();
  const close = s[0] === "'" ? undefined : CLOSER[s[0]];
  if (!close) return s;
  const body = s.length > 1 && s.endsWith(close) ? s.slice(1, -1) : s.slice(1);
  return close === "]" ? body : body.replaceAll(close + close, close);
}

/**
 * Split into statements, each a list of its tokens without comments or the
 * closing semicolon. The semicolons inside CREATE TRIGGER ... BEGIN ...; END
 * don't split it; as in sqlite3_complete(), only `; END ;` ends a trigger.
 * Empty statements are dropped unless `keepEmpty`.
 */
export function splitStatements(sql, { keepEmpty = false } = {}) {
  const out = [];
  let cur = [], start = 0;
  const finish = (end) => {
    if (cur.length || keepEmpty) out.push({ tokens: cur, start, end, trigger: isTrigger(cur) });
    cur = [];
  };
  for (const tok of tokenize(sql)) {
    if (tok.type === "comment") continue;
    if (isPunct(tok, ";")) {
      const ended = isWord(cur.at(-1), "END") && isPunct(cur.at(-2), ";");
      if (!isTrigger(cur) || ended) {
        finish(tok.start);
        start = tok.end;
        continue;
      }
    }
    cur.push(tok);
  }
  finish(String(sql ?? "").length);
  return out;
}

function isTrigger(tokens) {
  let i = 0;
  if (isWord(tokens[i], "EXPLAIN")) i += isWord(tokens[i + 1], "QUERY") ? 3 : 1;
  if (!isWord(tokens[i++], "CREATE")) return false;
  if (isWord(tokens[i], "TEMP", "TEMPORARY")) i++;
  return isWord(tokens[i], "TRIGGER");
}
