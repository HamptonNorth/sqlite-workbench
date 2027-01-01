// Writing column lists and joins for you: foreign-key completions, `*`
// expansion, and the SQL generated from ticked columns. Generated SQL is run
// against a real database, since "looks right" is not the same as valid.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/server/sqlite.js";
import { handleCatalog } from "../src/server/core.js";
import { completionsFor } from "../src/client/complete.js";
import { expandStar } from "../src/client/expand.js";
import { generateSelect, generateInsert, generateUpdate, canWriteTo, columnList } from "../src/client/generate.js";
import { keyId } from "../src/client/relations.js";

let dir, db, sqlite, catalog;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sqlite-wb-c-"));
  const path = join(dir, "c.sqlite");
  db = new Database(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, price REAL, tag TEXT GENERATED ALWAYS AS (upper(name)));
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer TEXT);
    CREATE TABLE order_items (order_id INTEGER REFERENCES orders, product_id INTEGER REFERENCES products(id), qty INTEGER);
    CREATE TABLE staff (id INTEGER PRIMARY KEY, name TEXT, manager_id INTEGER REFERENCES staff(id));
    CREATE TABLE region (country TEXT, code TEXT, title TEXT, PRIMARY KEY (country, code));
    CREATE TABLE shop (id INTEGER PRIMARY KEY, country TEXT, code TEXT, region_title TEXT, FOREIGN KEY (country, code) REFERENCES region);
    CREATE TABLE "odd table" ("my col" TEXT, "order" INTEGER);
    CREATE TABLE dangling (x INTEGER REFERENCES nowhere(id));
    CREATE TABLE category (id INTEGER PRIMARY KEY, description TEXT);
    CREATE TABLE goods (id INTEGER PRIMARY KEY, name TEXT, category_id INTEGER REFERENCES category,
      created_by INTEGER REFERENCES person, updated_by INTEGER REFERENCES person);
    CREATE TABLE person (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO person VALUES (1, 'Ann'), (2, 'Bob');
    INSERT INTO category VALUES (1, 'Tools'); INSERT INTO staff VALUES (1, 'Ann', NULL), (2, 'Bob', 1);
    INSERT INTO goods VALUES (1, 'saw', 1, 1, 2), (2, 'mystery', NULL, 2, NULL);
    INSERT INTO region VALUES ('UK', 'K', 'Kent'); INSERT INTO shop (country, code) VALUES ('UK', 'K');
    CREATE VIEW cheap AS SELECT id, name FROM products;
    INSERT INTO products (id, name, price) VALUES (1, 'saw', 5); INSERT INTO orders VALUES (1, 'ann');
    INSERT INTO order_items VALUES (1, 1, 3);
  `);
  sqlite = openSqlite({ dbPath: path });
  catalog = handleCatalog(sqlite).body;
});
afterAll(() => { sqlite.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

const split = (marked) => ({ sql: marked.replace("|", ""), caret: marked.indexOf("|") });
const joins = (marked) => (completionsFor({ ...split(marked), catalog })?.items ?? []).filter((i) => i.kind === "join").map((i) => i.insert);
const expand = (marked) => {
  const { sql, caret } = split(marked);
  const r = expandStar({ sql, caret, catalog });
  return r && sql.slice(0, r.from) + r.insert + sql.slice(r.to);
};
const picks = (...names) => names.map((n) => { const [table, column] = n.split("."); return { table, column }; });

describe("the catalog's foreign keys", () => {
  it("keeps composite keys whole, fills in implied targets, drops broken ones", () => {
    expect(catalog.tables.shop.foreignKeys).toEqual([{ table: "region", from: ["country", "code"], to: ["country", "code"] }]);
    expect(catalog.tables.order_items.foreignKeys).toContainEqual({ table: "orders", from: ["order_id"], to: ["id"] });
    expect(catalog.tables.dangling.foreignKeys).toBeUndefined();
  });
});

describe("join completion", () => {
  it("offers the whole join as soon as you type JOIN and a space", () => {
    expect(joins("SELECT * FROM products p JOIN |")).toEqual(["order_items oi ON oi.product_id = p.id"]);
    expect(joins("SELECT * FROM order_items oi JOIN or|")).toEqual(["orders o ON o.id = oi.order_id"]);
    expect(joins("SELECT * FROM products JOIN |")).toEqual(["order_items ON order_items.product_id = products.id"]);   // no aliases in use
  });

  it("puts it above the bare table, which is still there", () => {
    const { items } = completionsFor({ ...split("SELECT * FROM products p JOIN ord|"), catalog });
    expect(items.map((i) => i.kind)).toEqual(["join", "table", "table"]);
  });

  it("handles self-joins and composite keys", () => {
    expect(joins("SELECT * FROM staff s JOIN |")).toEqual(["staff s2 ON s2.manager_id = s.id", "staff s2 ON s2.id = s.manager_id"]);
    expect(joins("SELECT * FROM shop s JOIN |")).toEqual(["region r ON r.country = s.country AND r.code = s.code"]);
  });

  it("offers the condition after ON, for the table just joined", () => {
    expect(joins("SELECT * FROM products p JOIN order_items i ON |")).toEqual(["i.product_id = p.id"]);
    expect(joins("SELECT * FROM products p JOIN order_items i ON i.product_id = p.id JOIN orders o ON |")).toEqual(["o.id = i.order_id"]);
    expect(joins("SELECT * FROM products p JOIN order_items i ON | JOIN orders o")).toEqual(["i.product_id = p.id"]);
    expect(joins("SELECT * FROM products p JOIN (SELECT 1 x) q ON |")).toEqual([]);
  });

  it("stays quiet after a space when it knows of no join", () => {
    expect(completionsFor({ ...split('SELECT * FROM "odd table" JOIN |'), catalog })).toBe(null);
    expect(completionsFor({ ...split("SELECT * FROM |"), catalog })).toBe(null);
  });
});

describe("expanding *", () => {
  it("writes out one table's columns, or each table's qualified", () => {
    expect(expand("SELECT *| FROM products")).toBe("SELECT id, name, price, tag FROM products");
    expect(expand("SELECT p.*|, 1 FROM products p, orders o")).toBe("SELECT p.id, p.name, p.price, p.tag, 1 FROM products p, orders o");
    expect(expand("SELECT *| FROM orders o JOIN order_items ON 1")).toBe(
      "SELECT o.id, o.customer, order_items.order_id, order_items.product_id, order_items.qty FROM orders o JOIN order_items ON 1");
    expect(expand('SELECT *| FROM "odd table"')).toBe('SELECT "my col", "order" FROM "odd table"');
    expect(expand("WITH c AS (SELECT id, qty n FROM order_items, orders) SELECT *| FROM c")).toContain("SELECT id, n FROM c");
    expect(expand("INSERT INTO orders (id) VALUES (9) RETURNING *|")).toContain("RETURNING id, customer");
  });

  it("gives exactly the columns SQLite does", () => {
    for (const from of [
      "products", "cheap", "shop s, region r", "shop JOIN region USING (country, code)", "shop NATURAL JOIN region",
      "shop s LEFT JOIN region r USING (code)", "(SELECT id, name AS n FROM staff)", "(SELECT * FROM shop) x JOIN region y ON 1",
    ]) {
      const out = expand(`SELECT *| FROM ${from}`);
      expect([from, db.prepare(out).columnNames]).toEqual([from, db.prepare(`SELECT * FROM ${from}`).columnNames]);
    }
  });

  it("refuses when it isn't that kind of star, or can't name every column", () => {
    for (const sql of [
      "SELECT count(*|) FROM products", "SELECT 2 *| 3 FROM products", "SELECT price *| FROM products", "SELECT *|",
      "SELECT *| FROM nosuch", "SELECT *| FROM products, nosuch", "SELECT *| FROM (SELECT id, count(*) FROM orders)",
      "SELECT x.*| FROM products p", "SELECT '*|' FROM products", "SELECT *| FROM (SELECT * FROM nosuch)",
    ]) expect([sql, expand(sql)]).toEqual([sql, null]);
  });
});

describe("ticking several columns", () => {
  const multi = (marked) => { const r = completionsFor({ ...split(marked), catalog, force: true }); return r && [r.multi, r.qualifier]; };
  it("is on wherever a list of columns can go, and nowhere else", () => {
    for (const [sql, want] of [
      ["SELECT p.| FROM products p", [true, "p."]], ["SELECT id, p.na| FROM products p", [true, "p."]],
      ["SELECT | FROM products", [true, ""]], ["SELECT * FROM products ORDER BY |", [true, ""]],
      ["INSERT INTO products (|", [true, ""]], ["SELECT * FROM shop JOIN region USING (|", [true, ""]],
      ["SELECT * FROM products p WHERE p.|", [false, ""]], ["SELECT max(p.|) FROM products p", [false, ""]],
      ["SELECT 1 + p.| FROM products p", [false, ""]], ["UPDATE products SET |", [false, ""]],
      ["SELECT * FROM |", [false, ""]],
    ]) expect([sql, multi(sql)]).toEqual([sql, want]);
  });

  it("never offers a generated column for writing", () => {
    const r = completionsFor({ ...split("INSERT INTO products (|"), catalog, force: true });
    expect(r.items.map((i) => i.insert)).toEqual(["id", "name", "price"]);
  });
});

describe("generated SQL", () => {
  const runs = (sql) => db.prepare(sql).values();

  it("SELECTs from one table, plainly", () => {
    const sql = generateSelect(picks("products.name", "products.id"), catalog, { limit: 500 });
    expect(sql).toBe("SELECT name, id\nFROM products\nLIMIT 500;");
    expect(runs(sql)).toEqual([["saw", 1]]);
    expect(generateSelect(picks("odd table.my col"), catalog)).toBe('SELECT "my col"\nFROM "odd table";');
  });

  it("joins related tables, through a linking table if need be", () => {
    const direct = generateSelect(picks("orders.customer", "order_items.qty"), catalog);
    expect(direct).toBe("SELECT o.customer, oi.qty\nFROM orders o\nJOIN order_items oi ON oi.order_id = o.id;");
    const linked = generateSelect(picks("orders.customer", "products.name"), catalog);
    expect(linked).toBe("SELECT o.customer, p.name\nFROM orders o\nJOIN order_items oi ON oi.order_id = o.id\nLEFT JOIN products p ON p.id = oi.product_id;");
    expect(runs(direct)).toEqual([["ann", 3]]);
    expect(runs(linked)).toEqual([["ann", "saw"]]);
    // Ticked in an order where neighbours aren't adjacent.
    expect(runs(generateSelect(picks("orders.id", "products.id", "order_items.qty"), catalog))).toEqual([[1, 1, 3]]);
  });

  it("keeps rows whose key is empty, and those joined on from there", () => {
    // A required key can use a plain JOIN; an optional one can't, nor what follows it.
    const t = (columns, ...foreignKeys) => ({ type: "table", columns, foreignKeys });
    const id = { name: "id", type: "INTEGER", pk: true, auto: true };
    const fk = (from, table) => ({ table, from: [from], to: ["id"] });
    const tables = (need) => ({ tables: {
      a: t([id, { name: "b_id", ...need }], fk("b_id", "b")),
      b: t([id, { name: "c_id", notnull: true }], fk("c_id", "c")), c: t([id]),
    } });
    const sql = (need) => generateSelect(picks("a.id", "b.id", "c.id"), tables(need)).match(/(LEFT )?JOIN/g);
    expect(sql({ notnull: true })).toEqual(["JOIN", "JOIN"]);
    expect(sql({})).toEqual(["LEFT JOIN", "LEFT JOIN"]);
  });

  it("looks up a foreign key's description, with a join for each key", () => {
    const look = (table, from, column) => ({
      table, column, via: keyId(catalog.tables[table].foreignKeys.find((k) => k.from[0] === from)),
    });
    const goods = [...picks("goods.name"), look("goods", "category_id", "description"),
      look("goods", "created_by", "name"), look("goods", "updated_by", "name"), look("goods", "created_by", "id")];
    const sql = generateSelect(goods, catalog);
    expect(sql).toBe("SELECT g.name, c.description AS category_description, p.name AS created_by_name, " +
      "p2.name AS updated_by_name, p.id AS created_by_id\nFROM goods g\n" +
      "LEFT JOIN category c ON c.id = g.category_id\nLEFT JOIN person p ON p.id = g.created_by\n" +
      "LEFT JOIN person p2 ON p2.id = g.updated_by;");
    expect(runs(sql)).toEqual([["saw", "Tools", "Ann", "Bob", 1], ["mystery", null, "Bob", null, 2]]);
    expect(canWriteTo(goods, catalog)).toBe(false);

    // A table that points to itself, a key of two columns, and nothing else ticked.
    const boss = generateSelect([...picks("staff.name"), look("staff", "manager_id", "name")], catalog);
    expect(runs(boss)).toEqual([["Ann", null], ["Bob", "Ann"]]);
    expect(boss).toContain("AS manager_name");
    const region = generateSelect([look("shop", "country", "title")], catalog);
    expect(region).toBe("SELECT r.title AS region_title\nFROM shop s\nLEFT JOIN region r ON r.country = s.country AND r.code = s.code;");
    expect(runs(region)).toEqual([["Kent"]]);
    // Beside ordinary joins, and a heading that would clash with a ticked column.
    expect(runs(generateSelect([...picks("orders.customer", "order_items.qty"), look("order_items", "product_id", "name")], catalog)))
      .toEqual([["ann", 3, "saw"]]);
    expect(generateSelect([...picks("shop.region_title"), look("shop", "country", "title")], catalog)).toContain("AS region_title_2");
  });

  it("leaves what it can't know as a gap that won't run", () => {
    const { INSERT, UPDATE, UNRELATED } = {
      INSERT: generateInsert(picks("products.name", "products.tag", "products.price"), catalog),
      UPDATE: generateUpdate(picks("products.price", "products.id"), catalog),
      UNRELATED: generateSelect(picks("staff.name", "region.title"), catalog),
    };
    expect(INSERT).toBe("INSERT INTO products (name, price)\nVALUES (/* name TEXT */, /* price REAL */);");
    expect(UPDATE).toBe("UPDATE products\nSET price = /* price REAL */\nWHERE id = /* id INTEGER */;");
    expect(generateUpdate(picks("odd table.order"), catalog)).toContain("WHERE /* which rows? */;");
    for (const sql of [INSERT, UPDATE, UNRELATED]) expect(() => db.prepare(sql)).toThrow(/syntax error/);
  });

  it("offers to write only to a single real table", () => {
    expect(canWriteTo(picks("products.name"), catalog)).toBe(true);
    expect(canWriteTo(picks("products.tag"), catalog)).toBe(false);
    expect(canWriteTo(picks("cheap.name"), catalog)).toBe(false);
    expect(canWriteTo(picks("products.name", "orders.id"), catalog)).toBe(false);
  });

  it("names inserted columns as the query at the caret does", () => {
    const insert = (marked, ...p) => columnList(picks(...p), { ...split(marked), catalog });
    expect(insert("SELECT | FROM products", "products.id", "products.name")).toBe("id, name");
    expect(insert("SELECT | FROM products p JOIN orders", "products.id", "orders.id")).toBe("p.id, orders.id");
    expect(insert("SELECT |", "products.id", "orders.id")).toBe("products.id, orders.id");
  });
});
