// The results grid's logic: ordering, filtering, and what copying produces.

import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { arrange, compareValues, parseFilter } from "../src/client/rows.js";
import { copyRows, sourceTable } from "../src/client/copy.js";
import { encodeValue } from "../src/shared/values.js";

const blob = (h, size = h.length / 2) => ({ $blob: h, size });
const big = (s) => ({ $num: s });
const sorted = (vals, desc = false) => arrange(vals.map((v) => [v]), { sort: { col: 0, desc } }).map((i) => vals[i]);

describe("sorting", () => {
  it("orders types as SQLite does: NULL, numbers, text, blobs", () => {
    expect(sorted([blob("00"), "a", 1, null])).toEqual([null, 1, "a", blob("00")]);
    expect(sorted([blob("00"), "a", 1, null], true)).toEqual([blob("00"), "a", 1, null]);
  });
  it("keeps big integers exact, and infinities at the ends", () => {
    const vals = [big("9007199254740993"), big("Inf"), 9007199254740991, big("9007199254740992"), big("-Inf"), 1.5];
    expect(sorted(vals)).toEqual([big("-Inf"), 1.5, 9007199254740991, big("9007199254740992"), big("9007199254740993"), big("Inf")]);
  });
  it("orders text naturally, and leaves ties as they came", () => {
    expect(sorted(["item 10", "Item 9", "item 1"])).toEqual(["item 1", "Item 9", "item 10"]);
    expect(arrange([[1, "b"], [1, "a"], [0, "c"]], { sort: { col: 0, desc: true } })).toEqual([0, 1, 2]);
    expect(compareValues("a", "a")).toBe(0);
  });
});

describe("filtering", () => {
  const keep = (f, vals) => { const t = parseFilter(f); return vals.filter((v) => t(v)); };
  it("understands contains, exact, not, null", () => {
    expect(keep("an", ["Ann", "bob", null, 5])).toEqual(["Ann"]);
    expect(keep("!an", ["Ann", "bob", null])).toEqual(["bob", null]);
    expect(keep("=Ann", ["Ann", "ann", "Anne"])).toEqual(["Ann"]);
    expect(keep("=5", [5, "5", 55, "05"])).toEqual([5, "5"]);
    expect(keep("!=5", [5, 6, null])).toEqual([6, null]);
    expect(keep("null", [null, "null", 0])).toEqual([null]);
    expect(keep("!null", [null, "x", 0])).toEqual(["x", 0]);
  });
  it("compares numbers as numbers and dates as text", () => {
    expect(keep("> 9", [10, 9, 8.5, null, blob("ff")])).toEqual([10]);
    expect(keep("<=9", [10, 9, -1])).toEqual([9, -1]);
    expect(keep(">9007199254740992", [big("9007199254740993"), big("9007199254740992")])).toEqual([big("9007199254740993")]);
    expect(keep(">=2026-02-01", ["2026-01-31", "2026-02-01", "2026-10-01"])).toEqual(["2026-02-01", "2026-10-01"]);
    expect(keep(">abc", [5])).toEqual([]);
  });
  it("does nothing until there's something to filter by", () => {
    for (const f of ["", "  ", ">", "!", "="]) expect(parseFilter(f)).toBeNull();
  });
  it("combines the search box with the column filters", () => {
    const rows = [[1, "red"], [2, "red"], [3, "blue"]];
    expect(arrange(rows, { search: "RED", filters: { 0: ">1" } })).toEqual([1]);
  });
});

describe("copying", () => {
  it("tsv: a lone cell is its value, and awkward cells survive a spreadsheet", () => {
    expect(copyRows("tsv", ["a"], [["x\ty"]])).toBe("x\ty");
    expect(copyRows("tsv", ["a", "b"], [["x\ty", 1], ['"q"', null]])).toBe('"x\ty"\t1\n"""q"""\t');
  });
  it("json: keeps every column when names repeat, and big integers exact", () => {
    const out = JSON.parse(copyRows("json", ["id", "id", "id_2"], [[1, big("9007199254740993"), null]]));
    expect(out).toEqual([{ id: 1, id_3: "9007199254740993", id_2: null }]);
  });
  it("markdown: escapes what would break the table", () => {
    expect(copyRows("markdown", ["n", "a|b"], [[1, "x|y\nz"], [null, "\\"]]))
      .toBe("| n | a\\|b |\n| ---: | --- |\n| 1 | x\\|y<br>z |\n| NULL | \\\\ |");
  });

  const catalog = { tables: {
    odd: { columns: ["i", "r", "t", "b"].map((name) => ({ name })) },
    "order": { columns: [{ name: "id" }, { name: "from" }, { name: "twice", generated: true }] },
  } };

  it("insert: the statement puts back exactly what was there", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE odd (i, r, t, b)");
    db.exec(`INSERT INTO odd VALUES (9223372036854775807, 9e999, 'it''s; -- "x"' || char(10), x'00ff'),
      (-9223372036854775808, 0.1, 'a' || char(0) || 'b', NULL), (3, -1.5e-300, '', x'')`);
    const dump = () => db.query("SELECT quote(i), quote(r), hex(t), typeof(t), length(CAST(t AS BLOB)), quote(b) FROM odd ORDER BY rowid").values();
    const before = dump();
    const stmt = db.prepare("SELECT * FROM odd");
    stmt.safeIntegers(true);
    const rows = stmt.values().map((r) => r.map((v) => encodeValue(v)));
    const sql = copyRows("insert", ["i", "r", "t", "b"], rows, { sql: "SELECT * FROM odd", catalog });
    expect(sql).toStartWith("INSERT INTO odd (i, r, t, b) VALUES\n");
    db.exec("DELETE FROM odd");
    db.exec(sql);
    expect(dump()).toEqual(before);
  });
  it("insert: quotes names, and leaves out generated columns", () => {
    expect(copyRows("insert", ["id", "from", "twice"], [[1, "x", 2]], { sql: 'SELECT * FROM "order" LIMIT 5;', catalog }))
      .toBe('INSERT INTO "order" (id, "from") VALUES\n  (1, \'x\');');
  });
  it("insert: names a table only when it's clearly the source", () => {
    const from = (sql, cols = ["i"]) => sourceTable(sql, cols, catalog)?.name ?? null;
    expect(from("SELECT i FROM odd o WHERE i IN (SELECT id FROM \"order\")")).toBe("odd");
    expect(from("UPDATE odd SET i = 1 RETURNING i")).toBe("odd");
    expect(from("SELECT count(*) AS n FROM odd", ["n"])).toBeNull();
    expect(from("SELECT o.i FROM odd o JOIN \"order\"")).toBeNull();
    expect(from("SELECT i FROM odd UNION SELECT id FROM \"order\"")).toBeNull();
    expect(from("WITH odd AS (SELECT 1 AS i) SELECT i FROM odd")).toBeNull();
    expect(copyRows("insert", ["n", "n"], [[1, 2]], { sql: "SELECT 1 AS n, 2 AS n", catalog }))
      .toBe("INSERT INTO table_name (n, n_2) VALUES\n  (1, 2);");
  });
  it("won't pass off a shortened blob as the data", () => {
    const rows = [[blob("00ff", 5000)]];
    for (const f of ["csv", "json", "insert"]) expect(() => copyRows(f, ["b"], rows)).toThrow("Export CSV");
    expect(copyRows("markdown", ["b"], rows)).toContain("5000 bytes");
  });
});
