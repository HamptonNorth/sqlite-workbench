// The tokenizer and statement splitter, checked against SQLite itself where it
// matters: the splitter decides what "one statement per run" means.

import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { tokenize, splitStatements, unquoteIdent } from "../src/shared/sql.js";

const types = (sql) => tokenize(sql).map((t) => `${t.type}:${t.text}`);

describe("tokenize", () => {
  it("tells names, strings, numbers, blobs, parameters and comments apart", () => {
    expect(types(`SELECT "a""b", [c d], \`e\`, 'it''s', x'0F', 1.5e-3, .5, 0xFF, :p, ?1 -- end`)).toEqual([
      "word:SELECT", 'ident:"a""b"', "punct:,", "ident:[c d]", "punct:,", "ident:`e`", "punct:,",
      "string:'it''s'", "punct:,", "blob:x'0F'", "punct:,", "number:1.5e-3", "punct:,", "number:.5", "punct:,",
      "number:0xFF", "punct:,", "param::p", "punct:,", "param:?1", "comment:-- end",
    ]);
    expect(types("a->>'$.x'||b<>c/* x */")).toEqual([
      "word:a", "punct:->>", "string:'$.x'", "punct:||", "word:b", "punct:<>", "word:c", "comment:/* x */",
    ]);
  });

  it("survives unfinished text, flagging what's still open", () => {
    for (const sql of ["'abc", '"abc', "[abc", "/* abc", "-- abc", "x'0"]) {
      const last = tokenize(`SELECT ${sql}`).at(-1);
      expect([sql, last.open, last.end]).toEqual([sql, true, 7 + sql.length]);
    }
  });

  it("unquotes names", () => {
    expect(['"a""b"', "[a b]", "`a`", "plain", '"open'].map(unquoteIdent)).toEqual(['a"b', "a b", "a", "plain", "open"]);
  });
});

describe("splitStatements", () => {
  const count = (sql) => splitStatements(sql).length;
  it("ignores semicolons in strings, names and comments", () => {
    expect(count("SELECT ';', \"a;b\", [c;d] -- ;\n /* ; */;")).toBe(1);
    expect(count("SELECT 1; SELECT 2;")).toBe(2);
    expect(count(" ; ; -- nothing")).toBe(0);
  });

  it("keeps a trigger whole, CASE ... END included", () => {
    const trigger = `CREATE TEMP TRIGGER tr AFTER INSERT ON t BEGIN
      UPDATE t SET v = CASE WHEN 1 THEN 2 END; DELETE FROM t WHERE v = 3; END`;
    expect(count(trigger)).toBe(1);
    expect(count(`${trigger}; SELECT 1`)).toBe(2);
    const db = new Database(":memory:");
    db.exec("CREATE TABLE t (v)");
    db.prepare(trigger).run();   // SQLite agrees it's one statement
    db.close();
  });
});
