// What comes back from a statement: every column, exact values, honest counts.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/server/sqlite.js";
import { handleRun, handleExport, handleCatalog, handleSchema, MAX_ROWS, MAX_CHARS } from "../src/server/core.js";
import { BLOB_PREVIEW, displayValue, formatTable } from "../src/shared/values.js";

let dir, db;
const run = (sql, o = {}) => handleRun(db, { sql, canWrite: true, ...o }).body;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sqlite-wb-r-"));
  const path = join(dir, "r.sqlite");
  const seed = new Database(path);
  seed.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT, up TEXT GENERATED ALWAYS AS (upper(name)) VIRTUAL);
    CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id) ON DELETE CASCADE, name TEXT);
    CREATE TABLE log (msg TEXT);
    CREATE TRIGGER b_upd AFTER UPDATE ON b BEGIN INSERT INTO log VALUES ('x'); END;
    INSERT INTO a (id, name) VALUES (1, 'ann'), (2, 'bob');
    INSERT INTO b VALUES (10, 1, 'bee'), (11, 1, 'cat');
    CREATE TABLE odd (n INTEGER, r REAL, small BLOB, large BLOB);
    INSERT INTO odd VALUES (9007199254740993, 9e999, x'00FF10', zeroblob(${BLOB_PREVIEW + 1}));
  `);
  seed.close();
  db = openSqlite({ dbPath: path, write: true });
});
afterAll(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

describe("columns", () => {
  it("keeps every column when a join repeats names", () => {
    const r = run("SELECT a.id, b.id, a.name, b.name FROM a JOIN b ON b.a_id = a.id ORDER BY b.id");
    expect(r.columns).toEqual(["id", "id", "name", "name"]);
    expect(r.rows).toEqual([[1, 10, "ann", "bee"], [1, 11, "ann", "cat"]]);
  });

  it("reports the columns of an empty result", () => {
    const r = run("SELECT * FROM a WHERE 0");
    expect(r.rowCount).toBe(0);
    expect(r.columns).toEqual(["id", "name", "up"]);
  });

  it("includes generated columns in autocomplete and the schema tab", () => {
    expect(handleCatalog(db).body.tables.a.columns.map((c) => c.name)).toEqual(["id", "name", "up"]);
    const cols = handleSchema(db, "a").body.columns;
    expect(cols.map((c) => [c.name, c.generated])).toEqual([["id", false], ["name", false], ["up", true]]);
  });
});

describe("the autocomplete catalog", () => {
  it("describes columns, keys, and this SQLite's own functions and pragmas", () => {
    const { tables, functions, pragmas, tableFunctions } = handleCatalog(db).body;
    expect(tables.b).toEqual({ type: "table", columns: [
      { auto: true, name: "id", type: "INTEGER", pk: true },
      { name: "a_id", type: "INTEGER", fk: { table: "a", column: "id" } },
      { name: "name", type: "TEXT" },
    ], foreignKeys: [{ table: "a", from: ["a_id"], to: ["id"] }] });
    expect(tables.a.columns.at(-1)).toEqual({ name: "up", type: "TEXT", generated: true });
    const fn = Object.fromEntries(functions.map((f) => [f.name, f]));
    expect(fn.count.kind).toBe("aggregate");
    expect(fn.row_number).toEqual({ name: "row_number", kind: "window function", noArgs: true });
    expect(fn.json_extract.kind).toBe("function");
    expect(fn.load_extension).toBeUndefined();
    expect(pragmas).toContain("integrity_check");
    expect(tableFunctions.json_each).toContain("value");
  });
});

describe("values", () => {
  it("survive JSON exactly: big integers, infinity, blobs", () => {
    const [[n, r, small, large]] = JSON.parse(JSON.stringify(run("SELECT * FROM odd"))).rows;
    expect(displayValue(n)).toBe("9007199254740993");
    expect(displayValue(r)).toBe("Inf");
    expect(displayValue(small)).toBe("x'00ff10'");
    expect(displayValue(large)).toContain(`(${BLOB_PREVIEW + 1} bytes)`);
    expect(run("SELECT 42, 1.5, NULL, 'x'").rows).toEqual([[42, 1.5, null, "x"]]);
  });

  it("are exact on both the streaming and the repeated-name path", () => {
    for (const sql of ["SELECT n AS x, n AS y FROM odd", "SELECT n AS x, n AS x FROM odd"]) {
      expect(run(sql).rows[0].map(displayValue)).toEqual(["9007199254740993", "9007199254740993"]);
    }
  });
});

describe("the grid's cap", () => {
  it("also stops at a sensible amount of text, still counting every row", () => {
    const n = MAX_CHARS / 1_000_000 + 8;
    const r = run(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${n}) SELECT printf('%.*c', 1000000, 'x') FROM c`);
    expect(r).toMatchObject({ capped: true, rowCount: n, maxRows: n - 8 });
    expect(r.rows.length).toBe(n - 8);
  });
});

describe("export", () => {
  it("returns every row past the grid's cap, and whole blobs", () => {
    const n = MAX_ROWS + 5;
    const sql = `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${n}) SELECT x FROM c`;
    expect(run(sql).rows.length).toBe(MAX_ROWS);
    const { body } = handleExport(db, { sql, format: "csv" });
    expect(body.rowCount).toBe(n);
    expect(body.text.split("\n").length).toBe(n + 1);
    expect(handleExport(db, { sql: "SELECT large FROM odd", format: "csv" }).body.text)
      .toBe(`large\nx'${"00".repeat(BLOB_PREVIEW + 1)}'`);
  });

  it("matches the client's own formatting, and refuses writes", () => {
    const sql = "SELECT a.id, b.id, 'p,\"q\"' AS t FROM a JOIN b ON b.a_id = a.id";
    const r = run(sql);
    for (const kind of ["csv", "txt"]) {
      expect(handleExport(db, { sql, format: kind }).body.text).toBe(formatTable(r.columns, r.rows, kind));
    }
    expect(handleExport(db, { sql: "DELETE FROM a RETURNING id", format: "csv" }).status).toBe(400);
    expect(run("SELECT count(*) FROM a").rows).toEqual([[2]]);
  });
});

describe("writes", () => {
  it("runs WITH ... UPDATE as a write", () => {
    const r = run("WITH x AS (SELECT 1 AS i) UPDATE a SET name = 'zed' WHERE id IN (SELECT i FROM x)");
    expect(r).toMatchObject({ mode: "write", committed: false, rowsAffected: 1 });
    expect(run("SELECT name FROM a WHERE id = 1").rows).toEqual([["ann"]]);   // rolled back
  });

  it("creates a trigger, whose body has semicolons of its own", () => {
    const sql = "CREATE TRIGGER a_ins AFTER INSERT ON a BEGIN INSERT INTO log VALUES ('1'); INSERT INTO log VALUES ('2'); END;";
    expect(run(sql)).toMatchObject({ mode: "write", committed: false });
    expect(run(sql, { commit: true }).committed).toBe(true);
    expect(run("INSERT INTO a (name) VALUES ('t')")).toMatchObject({ rowsAffected: 1, sideChanges: 2 });
    expect(run("DROP TRIGGER a_ins", { commit: true }).committed).toBe(true);
    expect(run(`${sql} DELETE FROM a`).error).toContain("One statement per run");
  });

  it("shows RETURNING rows", () => {
    const r = run("INSERT INTO a (name) VALUES ('q'), ('r') RETURNING id, name");
    expect(r).toMatchObject({ mode: "write", rowsAffected: 2, columns: ["id", "name"], rows: [[3, "q"], [4, "r"]] });
    expect(run("SELECT count(*) FROM a").rows).toEqual([[2]]);
  });

  it("previews rows changed by cascades and triggers too", () => {
    const del = run("DELETE FROM a WHERE id = 1");
    expect(del).toMatchObject({ rowsAffected: 1, sideChanges: 2 });
    expect(del.message).toContain("1 row(s) would change, plus 2 via triggers or cascades");
    expect(run("UPDATE b SET name = 'n'")).toMatchObject({ rowsAffected: 2, sideChanges: 2 });
    // DDL straight after a write mustn't inherit that write's count.
    expect(run("CREATE TABLE fresh (x)")).toMatchObject({ rowsAffected: 0, sideChanges: 0 });
  });
});
