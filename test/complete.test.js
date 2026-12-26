// Editor autocomplete: what's in scope at the caret, and what's offered there.
// Pure logic, so these run without a DOM.

import { describe, it, expect } from "bun:test";
import { completionsFor, match } from "../src/client/complete.js";
import { quoteIdent, suggestAlias } from "../src/shared/names.js";

const cols = (...names) => names.map((name) => ({ name, type: "TEXT" }));
const catalog = {
  tables: {
    products: { type: "table", columns: [
      { name: "id", type: "INTEGER", pk: true }, ...cols("name", "price"),
      { name: "product_group_id", type: "INTEGER", fk: { table: "product_group", column: "id" } },
    ] },
    product_group: { type: "table", columns: cols("id", "title", "note") },
    orders: { type: "table", columns: cols("id", "product_id", "qty") },
    "odd table": { type: "table", columns: cols("my col", "order") },
    recent: { type: "view", columns: cols("id") },
  },
  functions: [{ name: "count", kind: "aggregate" }, { name: "coalesce", kind: "function" }, { name: "changes", kind: "function", noArgs: true }],
  pragmas: ["table_info", "user_version"],
  tableFunctions: { json_each: ["key", "value"] },
};

// The caret is wherever the | marker is.
function at(marked, force = false) {
  const caret = marked.indexOf("|");
  return completionsFor({ sql: marked.replace("|", ""), caret, catalog, force });
}
const offered = (marked, force) => at(marked, force)?.items.map((i) => i.insert) ?? null;

// A table of cases: [sql with caret, exactly what's offered, in order]
const cases = (rows) => { for (const [sql, want] of rows) expect([sql, offered(sql)]).toEqual([sql, want]); };
const PRODUCTS = ["id", "name", "price", "product_group_id"];

describe("columns after a dot", () => {
  it("resolves aliases, wherever the FROM clause is", () => cases([
    ["SELECT p.|\nFROM products AS p, product_group AS pg", PRODUCTS],
    ["SELECT pg.|\nFROM products AS p, product_group AS pg", ["id", "title", "note"]],
    ["SELECT orders.q| FROM orders", ["qty"]],
    ["SELECT P.pr| FROM Products p", ["price", "product_group_id"]],
    ["SELECT * FROM products p LEFT JOIN orders o ON o.product_id = p.|", PRODUCTS],
    ["SELECT zz.| FROM products", null],
    ["SELECT p.| -- from orders p\nFROM products p", PRODUCTS],
  ]));

  it("keeps each query's aliases to itself", () => cases([
    ["SELECT (SELECT p.| FROM products p) FROM orders p", PRODUCTS],
    ["SELECT (SELECT 1 FROM products p), p.| FROM orders p", ["id", "product_id", "qty"]],
    ["SELECT * FROM products p WHERE EXISTS (SELECT 1 FROM orders o WHERE o.product_id = p.|)", PRODUCTS],
    ["SELECT p.| FROM products p UNION SELECT p.id FROM orders p", PRODUCTS],
    ["SELECT p.id FROM orders p; SELECT p.| FROM products p; SELECT 1 FROM recent p", PRODUCTS],
  ]));

  it("knows the columns of CTEs, subqueries and table functions", () => cases([
    ["WITH r AS (SELECT id, qty * 2 AS dbl FROM orders) SELECT r.| FROM r", ["id", "dbl"]],
    ["WITH r(a, b) AS (SELECT 1, 2) SELECT r.| FROM r", ["a", "b"]],
    ["WITH a AS (SELECT * FROM orders), b AS (SELECT a.| FROM a) SELECT 1", ["id", "product_id", "qty"]],
    ["WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT t.| FROM t) SELECT * FROM t", ["n"]],
    ["SELECT x.| FROM (SELECT o.id, count(*) n FROM orders o) x", ["id", "n"]],
    ["SELECT x.| FROM (SELECT o.*, 1 AS one FROM orders o) x", ["id", "product_id", "qty", "one"]],
    ["SELECT j.| FROM json_each('[]') j", ["key", "value"]],
  ]));

  it("knows NEW, OLD and excluded", () => cases([
    ["CREATE TRIGGER t AFTER INSERT ON orders BEGIN UPDATE products SET price = new.|; END", ["id", "product_id", "qty"]],
    ["INSERT INTO orders (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET qty = excluded.q|", ["qty"]],
  ]));
});

describe("what fits the clause", () => {
  it("offers columns in expressions", () => cases([
    ["SELECT * FROM products WHERE pri|", ["price", "product_group_id"]],
    ["SELECT count(DISTINCT pri|) FROM products", ["price", "product_group_id"]],
    ["SELECT price * qt| FROM products, orders", ["qty"]],
    ["SELECT CASE WHEN pric| FROM products", ["price"]],
    ["SELECT na|", ["name"]],   // no FROM yet: any table's
    ["SELECT count(*) AS total FROM orders ORDER BY to|", ["total"]],
  ]));

  it("offers only the target's columns when writing, minus those already used", () => cases([
    ["INSERT INTO products (id, n|", ["name"]],
    ["INSERT INTO products (id, name, i|", null],
    ["INSERT INTO products (id) SELECT q| FROM orders", ["qty"]],
    ["UPDATE products SET pric|", ["price"]],
    ["UPDATE products SET price = 1, n|", ["name"]],
    ["INSERT INTO orders (id) VALUES (1) ON CONFLICT (i|", ["id"]],
    ["CREATE INDEX i ON orders (q|", ["qty"]],
    ["ALTER TABLE orders DROP COLUMN q|", ["qty"]],
    ["SELECT * FROM products JOIN orders USING (i|", ["id"]],
  ]));

  it("offers tables where a table belongs", () => cases([
    ["SELECT * FROM pro|", ["products", "product_group"]],
    ["SELECT * FROM orders o JOIN pro|", ["products", "product_group"]],
    ["SELECT * FROM main.pro|", ["products", "product_group"]],
    ["WITH rx AS (SELECT 1) SELECT * FROM r|", ["rx", "recent"]],
    ["UPDATE re|", null],   // `recent` is a view
    ["PRAGMA table_info(pro|", ["products", "product_group"]],
    ["CREATE TABLE z (a INTEGER REFERENCES pro|", ["products", "product_group"]],
  ]));

  it("offers keywords in their place, in the case you type", () => cases([
    ["SEL|", ["SELECT"]],
    ["sel|", ["select"]],
    ["SELECT * fr|", ["from"]],
    ["SELECT * FROM products p WH|", ["WHERE"]],
    ["SELECT * FROM products WHERE price > 1 an|", ["and"]],
    ["SELECT id FROM products ORDER BY price DE|", ["DESC"]],
    ["PRAGMA ta|", ["table_info"]],
  ]));
});

describe("clause keywords", () => {
  // Each must be offered from its first letters, wherever it can follow.
  const reachable = {
    FROM: ["", "SELECT ", "SELECT\n", "SELECT DISTINCT ", "SELECT * ", "SELECT id ", "SELECT id, ", "SELECT p.* ",
      "SELECT count(*) ", "SELECT id AS x ", "SELECT id x ", "DELETE ", "UPDATE orders SET qty = 1 ",
      "SELECT 1 UNION SELECT ", "SELECT (SELECT ", "WITH a AS (SELECT 1) SELECT "],
    WHERE: ["SELECT * FROM products ", "SELECT * FROM products p ", "SELECT * FROM products AS p ", "DELETE FROM orders ",
      "SELECT * FROM products p JOIN orders o ON o.id = p.id ", "SELECT * FROM products JOIN orders USING (id) ",
      "UPDATE orders SET qty = 1 "],
    JOIN: ["SELECT * FROM products ", "SELECT * FROM products p ", "SELECT * FROM products p LEFT ", "SELECT * FROM products p JOIN orders o ON o.id = p.id "],
    "ORDER BY": ["SELECT * FROM products ", "SELECT * FROM products WHERE id = 1 ", "SELECT * FROM products WHERE id IS NULL ", "SELECT * FROM products WHERE id IN (1) "],
    "GROUP BY": ["SELECT id FROM products ", "SELECT id FROM products WHERE id = 1 "],
    HAVING: ["SELECT id FROM products GROUP BY id "],
    LIMIT: ["SELECT * FROM products ", "SELECT * FROM products ORDER BY id ", "SELECT * FROM products ORDER BY id DESC "],
    VALUES: ["INSERT INTO orders ", "INSERT INTO orders (id) "],
    SELECT: ["", "INSERT INTO orders (id) ", "SELECT * FROM (", "SELECT 1 UNION ", "WITH a AS ("],
    SET: ["UPDATE orders "],
    "REPLACE INTO": ["", "INSERT OR "],
  };
  for (const [word, places] of Object.entries(reachable)) {
    it(word, () => {
      for (const before of places) expect([before, offered(`${before}${word.slice(0, word.length > 3 ? 3 : 2)}|`)]).toEqual([before, expect.arrayContaining([word])]);
    });
  }

  it("needs only one letter once a table has its alias", () => {
    expect(offered("SELECT * FROM products p JOIN orders o O|")).toContain("ON");
    expect(offered("INSERT IN|")).toEqual(["INTO"]);
    expect(offered("UPDATE orders SE|")).toEqual(["SET"]);   // not SELECT
  });
});

describe("staying out of the way", () => {
  it("is quiet in strings and comments, and once a word is complete", () => cases([
    ["SELECT 'p.|", null],
    ["SELECT -- p|\n 1 FROM products", null],
    ["SELECT /* p| */ 1 FROM products", null],
    ["SELECT id FROM|", null],           // Enter must give a new line here
    ["SELECT | FROM products", null],    // nothing typed, nothing asked for
  ]));

  it("doesn't mistake a new alias for a keyword", () => cases([
    ["SELECT * FROM products w|", null],
    ["SELECT * FROM products AS xy|", null],
    ["SELECT price a| FROM products", null],
  ]));

  it("answers Ctrl+Space with nothing typed", () => {
    expect(offered("|", true)).toContain("SELECT");
    expect(offered("SELECT * FROM |", true)).toContain("products");
    expect(offered("SELECT id FROM orders ORDER |", true)).toEqual(["BY"]);
    expect(offered("SELECT * FROM product_group |", true).slice(0, 2)).toEqual(["pg", "WHERE"]);
  });
});

describe("what gets inserted", () => {
  it("qualifies a column that would be ambiguous, and quotes where needed", () => cases([
    ["SELECT id| FROM orders o JOIN product_group pg", ["o.id", "pg.id", "product_id"]],
    ["SELECT my| FROM \"odd table\"", ['"my col"']],
    ["SELECT \"my|\" FROM \"odd table\"", ['"my col"']],
    ["SELECT * FROM odd|", ['"odd table"']],
  ]));

  it("replaces the word being typed, closing quote included", () => {
    expect(at('SELECT "my|" FROM "odd table"')).toMatchObject({ from: 7, to: 11 });
    expect(at("SELECT p.pr| FROM products p")).toMatchObject({ from: 9, to: 11 });
  });

  it("describes columns, and marks functions as calls", () => {
    expect(at("SELECT p.| FROM products p").items.map((i) => i.detail)).toEqual([
      "products · INTEGER · PK", "products · TEXT", "products · TEXT", "products · INTEGER · → product_group.id",
    ]);
    expect(at("SELECT cou| FROM orders").items[0]).toMatchObject({ insert: "count", call: true });
    expect(at("SELECT chan| FROM orders").items[0]).toMatchObject({ insert: "changes", noArgs: true });
  });

  it("has no cut-off", () => {
    const big = { tables: { big: { type: "table", columns: cols(...Array.from({ length: 80 }, (_, i) => `c${i}`)) } } };
    expect(completionsFor({ sql: "SELECT b. FROM big b", caret: 9, catalog: big }).items.length).toBe(80);
  });
});

describe("helpers", () => {
  it("ranks exact, prefix, word-initial, then substring matches", () => {
    expect([["id", "id"], ["pro", "product"], ["pgid", "product_group_id"], ["roup", "product_group"]]
      .map(([t, n]) => match(t, n).score)).toEqual([100, 80, 60, 40]);
    expect(match("pgid", "product_group_id").ranges).toEqual([0, 1, 8, 9, 14, 15, 15, 16]);
    expect(match("xyz", "product")).toBe(null);
  });

  it("quotes names SQLite wouldn't take bare", () => {
    expect(["ok", "my col", "order", "2nd", 'a"b'].map(quoteIdent)).toEqual(["ok", '"my col"', '"order"', '"2nd"', '"a""b"']);
  });

  it("invents short aliases that are free and aren't keywords", () => {
    expect(suggestAlias("product_group")).toBe("pg");
    expect(suggestAlias("OrderLines")).toBe("ol");
    expect(suggestAlias("orders", ["o"])).toBe("o2");
    expect(suggestAlias("order_notes")).toBe("on2");   // ON is a keyword
  });
});

describe("robustness", () => {
  it("never throws, at any caret position in whole or half-typed SQL", () => {
    const samples = [
      "WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t), u AS MATERIALIZED (VALUES (1, 2)) SELECT t.*, u.column1 FROM t, u",
      "SELECT p.id, (SELECT max(o.qty) FROM orders o WHERE o.product_id = p.id) m FROM (products p JOIN orders USING (id)) ORDER BY m DESC",
      "INSERT INTO orders (id, qty) VALUES (1, 'it''s') ON CONFLICT (id) DO UPDATE SET qty = excluded.qty RETURNING *",
      "CREATE TRIGGER x AFTER UPDATE OF qty ON orders WHEN new.qty > 1 BEGIN UPDATE products SET price = 1; DELETE FROM orders; END; SELECT 1",
      'SELECT "odd table"."my col", [a b], x\'00\', 1.5 /* c */ FROM "odd table" -- end',
      "SELECT sum(qty) OVER (PARTITION BY id ORDER BY qty ROWS 1 PRECEDING) FROM orders WINDOW w AS (ORDER BY id)",
      "ALTER TABLE orders RENAME COLUMN qty TO q; PRAGMA table_info(orders); DROP TABLE IF EXISTS products",
      ")))((( FROM , . AS JOIN ON ;; WITH (",
    ];
    for (const q of samples) for (let i = 0; i <= q.length; i++) {
      for (const sql of [q, q.slice(0, i), `${q.slice(0, i)}(${q.slice(i)}`]) for (const force of [true, false]) {
        const r = completionsFor({ sql, caret: i, catalog, force });
        if (r && !(r.from <= i && i <= r.to && r.items.length)) throw new Error(`bad range at ${i} in ${sql}`);
      }
    }
  });

  it("keeps up in a long script", () => {
    const script = "SELECT p.id FROM products p JOIN orders o ON o.product_id = p.id WHERE p.price > 10;\n".repeat(1000);
    const t = performance.now();
    expect(completionsFor({ sql: `${script}SELECT p. FROM products p`, caret: script.length + 9, catalog }).items.length).toBe(4);
    expect(performance.now() - t).toBeLessThan(250);
  });
});
