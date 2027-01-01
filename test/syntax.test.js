// The syntax reminder: every example must be SQL that works, and it must only
// appear for a keyword that is one.

import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { SYNTAX, syntaxFor } from "../src/client/syntax.js";
import { splitStatements } from "../src/shared/sql.js";

const sample = () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT, email TEXT UNIQUE, country TEXT, active INTEGER DEFAULT 1, created_at TEXT);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), status TEXT, total REAL, ordered_at TEXT);
    CREATE TABLE stock (sku TEXT PRIMARY KEY, name TEXT, qty INTEGER);
    INSERT INTO users VALUES (1, 'Ann Smith', 'ann@x.org', 'UK', 1, '2026-01-05'), (2, 'Bob Ray', NULL, 'FR', 0, NULL), (3, 'Bob Ray', 'b@example.com', 'UK', 1, '2025-03-01');
    INSERT INTO orders VALUES (1, 1, 'paid', 80, '2026-01-31 10:00'), (2, 1, 'paid', 120, '2026-02-01 09:00'), (3, 2, 'new', 15, '2025-06-01'), (4, 2, 'cancelled', 15, '2025-06-01');
    INSERT INTO stock VALUES ('A01', 'Mug', 3), ('A02', '50% off', 7);`);
  return db;
};
/** The reminder's title for the part of `marked` between « and ». */
const at = (marked) => {
  const from = marked.indexOf("«"), to = marked.indexOf("»") - 1;
  return syntaxFor(marked.replace(/[«»]/g, ""), from, to)?.title ?? null;
};

describe("the examples", () => {
  for (const [title, { note, examples }] of Object.entries(SYNTAX)) {
    it(title, () => {
      expect(examples.length).toBeGreaterThanOrEqual(3);
      for (const [what, sql] of examples) {
        expect(what).toBeTruthy();
        expect(splitStatements(sql).length).toBe(1);
        const db = sample();
        try { db.query(sql).all(); } catch (e) { throw new Error(`${title}, "${what}": ${e.message}`); }
        db.close();
      }
      // The simplest comes first, and each really is about this keyword.
      const words = title === "ASC / DESC" ? /\b(ASC|DESC)\b/ : new RegExp(`\\b${title}\\b`);
      expect(examples[0][1]).toMatch(words);
      expect(examples[0][1].length).toBeLessThanOrEqual(Math.max(...examples.map((e) => e[1].length)));
      expect(note === undefined || note.endsWith(".")).toBe(true);
    });
  }

  it("say true things about SQLite", () => {
    const db = sample(), one = (sql) => db.query(sql).values()[0]?.[0];
    expect(one("SELECT count(*) FROM users WHERE email = NULL")).toBe(0);
    expect(one("SELECT count(*) FROM users WHERE id NOT IN (7, NULL)")).toBe(0);
    expect(one("SELECT 'ANN' LIKE 'ann%'")).toBe(1);
    expect(one("SELECT 'ANN' GLOB 'ann*'")).toBe(0);
    expect(one("SELECT CAST('abc' AS INTEGER)")).toBe(0);
    expect(one("SELECT '2026-01-31 10:00' BETWEEN '2026-01-01' AND '2026-01-31'")).toBe(0);
    db.run("REPLACE INTO stock (sku, name) VALUES ('A01', 'Mug')");
    expect(one("SELECT qty FROM stock WHERE sku = 'A01'")).toBeNull();
  });
});

describe("which keyword is highlighted", () => {
  it("covers every keyword asked for", () => {
    const sql = {
      SELECT: "«SELECT» 1", DISTINCT: "SELECT «distinct» a", FROM: "SELECT a «from» t", WHERE: "x «WHERE» y", "GROUP BY": "x «GROUP BY» y", HAVING: "«HAVING»",
      "ORDER BY": "«order  by» x", "ASC / DESC": "ORDER BY x «DESC»", LIMIT: "«LIMIT» 1", AND: "a «AND» b", OR: "a «OR» b", NOT: "«NOT» a", IN: "a «IN» (1)",
      BETWEEN: "a «BETWEEN» 1 AND 2", LIKE: "a «LIKE» 'x'", EXISTS: "«EXISTS» (x)", "INNER JOIN": "«INNER JOIN» t", "LEFT JOIN": "«LEFT JOIN» t", "CROSS JOIN": "«CROSS JOIN» t",
      ON: "JOIN b «ON» x", USING: "JOIN b «USING» (id)", "INSERT INTO": "«INSERT INTO» t", VALUES: "«VALUES» (1)", UPDATE: "«UPDATE» t", SET: "UPDATE t «SET» a = 1", DELETE: "«DELETE» FROM t",
      REPLACE: "«REPLACE» INTO t", "ON CONFLICT": "«ON CONFLICT» DO NOTHING", RETURNING: "«RETURNING» id", CASE: "«CASE» WHEN", CAST: "«CAST»(a AS TEXT)",
    };
    expect(Object.keys(sql).sort()).toEqual(Object.keys(SYNTAX).sort());
    for (const [title, marked] of Object.entries(sql)) expect([marked, at(marked)]).toEqual([marked, title]);
  });

  it("works from one word of a longer keyword, as a double-click gives", () => {
    for (const [marked, title] of [
      ["x «GROUP» BY y", "GROUP BY"], ["x ORDER «BY» y", "ORDER BY"], ["a «LEFT» OUTER JOIN b", "LEFT JOIN"], ["a LEFT «JOIN» b", "LEFT JOIN"], ["a LEFT OUTER «JOIN» b", "LEFT JOIN"],
      ["a «JOIN» b", "INNER JOIN"], ["a CROSS «JOIN» b", "CROSS JOIN"], ["INSERT «INTO» t", "INSERT INTO"], ["«INSERT» OR REPLACE INTO t", "REPLACE"], ["x «ON» CONFLICT DO NOTHING", "ON CONFLICT"],
      ["ON CONFLICT DO «UPDATE» SET", "ON CONFLICT"], ["ON CONFLICT (id) «DO NOTHING»", "ON CONFLICT"], ["CASE a WHEN 1 THEN 2 «END»", "CASE"], ["CASE «WHEN» a", "CASE"], ["a «NOT IN» (1)", "IN"],
      ["«SELECT \n» 1", "SELECT"], ["«GROUP\n  BY» a", "GROUP BY"], ["LIMIT 1 «OFFSET» 2", "LIMIT"],
    ]) expect([marked, at(marked)]).toEqual([marked, title]);
  });

  it("stays away otherwise", () => {
    for (const marked of [
      "SELECT «id» FROM t", "«SELE»CT 1", "«SELECT id» FROM t", "SELECT '«from»'", "-- «select»\nSELECT 1", 'SELECT "«order»"', "SELECT t.«set»", "SELECT «replace»(a, 'b', 'c')",
      "a IS «DISTINCT» FROM b", "a IS DISTINCT «FROM» b", "x REFERENCES t(id) ON «DELETE» CASCADE", "x REFERENCES t(id) «ON» DELETE CASCADE", "ON DELETE «SET» NULL", "BEGIN SELECT 1; «END»",
      "a RIGHT «JOIN» b", "«CREATE» TABLE t", "«constructor»", "«»SELECT", "«   » SELECT",
    ]) expect([marked, at(marked)]).toEqual([marked, null]);
  });
});
