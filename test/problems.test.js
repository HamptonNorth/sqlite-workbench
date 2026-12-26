// Pointing out tables that don't exist. Crying wolf would be worse than silence,
// so most of this is about what must NOT be reported.

import { describe, it, expect } from "bun:test";
import { findProblems, closestTable } from "../src/client/problems.js";

const table = (...names) => ({ type: "table", columns: names.map((name) => ({ name })) });
const catalog = {
  tables: {
    currencies: table("id", "code", "description"), currency_rates: table("id", "currencies_id", "rate"),
    products: table("id"), "odd table": table("x"),
  },
  tableFunctions: { json_each: ["key", "value"] },
};
const problems = (sql, o = {}) => findProblems({ sql, catalog, ...o });
const fixed = (sql) => { const [{ fix }] = problems(sql); return fix && sql.slice(0, fix.from) + fix.insert + sql.slice(fix.to); };

describe("unknown tables", () => {
  it("suggests the likely table", () => {
    const sql = "SELECT c.desc FROM currency as c, currency_rates AS cr";
    expect(problems(sql)).toEqual([{ from: 19, to: 27, message: 'No table called "currency". Did you mean currencies?', fix: { from: 19, to: 27, insert: "currencies" } }]);
    expect(fixed(sql)).toBe("SELECT c.desc FROM currencies as c, currency_rates AS cr");
    expect(fixed("SELECT * FROM odd_table")).toBe('SELECT * FROM "odd table"');
  });

  it("spots a table and alias the wrong way round", () => {
    const sql = "SELECT cr.* FROM cr AS currency_rates WHERE 1";
    expect(problems(sql)[0].message).toBe('No table called "cr". Did you mean currency_rates AS cr?');
    expect(fixed(sql)).toBe("SELECT cr.* FROM currency_rates AS cr WHERE 1");
  });

  it("looks everywhere a table is named", () => {
    for (const sql of [
      "INSERT INTO nope (id) VALUES (1)", "UPDATE nope SET id = 1", "DELETE FROM nope", "ALTER TABLE nope ADD COLUMN x",
      "CREATE INDEX i ON nope (id)", "SELECT * FROM products JOIN nope ON 1", "SELECT * FROM main.nope",
      "SELECT (SELECT max(id) FROM nope) FROM products", "SELECT * FROM products WHERE id IN (SELECT id FROM nope)",
      "SELECT * FROM (SELECT * FROM nope) x", "WITH a AS (SELECT * FROM nope) SELECT * FROM a",
      "SELECT 1 FROM products UNION SELECT 1 FROM nope", "SELECT * FROM (products JOIN nope)", "SELECT 1; SELECT * FROM nope",
      "CREATE TRIGGER t AFTER INSERT ON products BEGIN DELETE FROM nope; SELECT 1; END",
    ]) expect([sql, problems(sql).map((p) => sql.slice(p.from, p.to))]).toEqual([sql, ["nope"]]);
  });

  it("never reports a name that's fine", () => {
    for (const sql of [
      "SELECT * FROM PRODUCTS p, [odd table], main.products", "SELECT * FROM sqlite_master, sqlite_schema, dbstat",
      "WITH a AS (SELECT 1), b AS (SELECT * FROM a) SELECT * FROM a, b", "WITH b AS (SELECT * FROM a), a AS (SELECT 1) SELECT * FROM b",
      "WITH t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t) SELECT * FROM t", "WITH a AS (SELECT 1) SELECT (SELECT 1 FROM a)",
      "SELECT * FROM json_each('[]') j, pragma_table_info('products'), generate_series(1, 2)",
      "SELECT * FROM temp.scratch, other.thing", "CREATE TABLE fresh (id); SELECT * FROM fresh", "CREATE TABLE IF NOT EXISTS main.fresh (id); INSERT INTO fresh VALUES (1)",
      "SELECT 1 WHERE 1 IS DISTINCT FROM nope", "SELECT 'FROM nope' -- FROM nope", "DROP TABLE IF EXISTS nope",
      "INSERT INTO products (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET id = 2", "SELECT * FROM", "SELECT * FROM WHERE", "UPDATE", "",
      "CREATE TRIGGER t AFTER UPDATE OF id ON products BEGIN UPDATE products SET id = new.id; END",
    ]) expect([sql, problems(sql)]).toEqual([sql, []]);
  });

  it("waits until you've finished typing the name, and for the schema to load", () => {
    expect(problems("SELECT * FROM curr", { caret: 18 })).toEqual([]);
    expect(problems("SELECT * FROM curr x", { caret: 20 }).length).toBe(1);
    expect(findProblems({ sql: "SELECT * FROM nope", catalog: {} })).toEqual([]);
  });

  it("makes no suggestion when nothing is close", () => {
    expect(closestTable("curr", catalog)).toBe(null);   // two would fit
    expect(closestTable("prod", catalog)).toBe("products");
    expect(closestTable("zebra", catalog)).toBe(null);
    expect(problems("SELECT * FROM zebra")[0]).toMatchObject({ message: 'No table called "zebra".', fix: null });
  });
});
