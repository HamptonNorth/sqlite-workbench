// Values for :id and the like: SQLite takes a missing one as NULL without a word, so
// nothing may run until each has been given.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/server/sqlite.js";
import { handleRun, handleExport } from "../src/server/core.js";
import { parameters, withValues } from "../src/shared/params.js";
import { kindOf, valueOf } from "../src/client/params.js";

let dir, db;
const run = (sql, params, o = {}) => handleRun(db, { sql, params, canWrite: true, ...o }).body;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sqlite-wb-p-"));
  const path = join(dir, "p.sqlite");
  const seed = new Database(path);
  seed.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT, n); INSERT INTO t VALUES (1, '007', 9007199254740993), (2, 'x', NULL)");
  seed.close();
  db = openSqlite({ dbPath: path, write: true });
});
afterAll(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

describe("finding them", () => {
  it("numbers them as SQLite does", () => {
    const memory = new Database(":memory:");
    for (const sql of ["SELECT :a, @b, $c, :a", "SELECT ?, ?, ?", "SELECT ?3, ?, :a, ?1", "SELECT :a, ?1, ?", "SELECT ':no', \"x:no\" -- :no\n, /* ?9 */ :yes FROM (SELECT 1 AS \"x:no\")"]) {
      const found = parameters(sql), stmt = memory.prepare(sql);
      expect(stmt.paramsCount).toBe(Math.max(...found.map((p) => p.index)));
      // Bind each number to itself: every place must come back as the number worked out for it.
      const got = stmt.values(...Array.from({ length: stmt.paramsCount }, (_, i) => i + 1))[0];
      const filled = memory.query(withValues(sql, Object.fromEntries(found.map((p) => [p.name, p.index])))).values()[0];
      expect(filled).toEqual(got);
    }
    expect(parameters("SELECT :a, ?, :a, @a").map((p) => p.name)).toEqual([":a", "?2", "@a"]);
    expect(parameters("SELECT 1")).toEqual([]);
  });

  it("writes values in so that they read back the same", () => {
    expect(withValues("SELECT 5-:x, :y LIMIT:n", { ":x": -1, ":y": "it's", ":n": 3 })).toBe("SELECT 5- -1, 'it''s' LIMIT 3");
  });
});

describe("typed values", () => {
  it("are numbers only when they plainly look it, unless chosen", () => {
    const value = (text, kind = "") => valueOf({ text, kind });
    expect(["42", "-1.5", "0", "007", "1e5", "ann", " 7 ", "9007199254740993"].map((t) => value(t)))
      .toEqual([42, -1.5, 0, "007", "1e5", "ann", 7, { $num: "9007199254740993" }]);
    expect([value(""), value("", "text"), value("x", "null"), value("42", "text"), value("007", "number"), value("abc", "number")])
      .toEqual([undefined, "", null, "42", 7, undefined]);
    expect(kindOf({ text: "42" })).toBe("number");
  });
});

describe("running with them", () => {
  it("refuses to run, commit or export while one is missing", () => {
    expect(run("SELECT * FROM t WHERE id = :id")).toEqual({ error: "Not run: there's no value for :id.", code: "needs_values" });
    expect(run("UPDATE t SET code = :c WHERE id = :id", { ":id": 1 }, { commit: true }).error).toContain(":c");
    expect(run("SELECT :toString", {}).code).toBe("needs_values");
    expect(handleExport(db, { sql: "SELECT ?", format: "csv" }).body.code).toBe("needs_values");
    expect(run("SELECT code FROM t WHERE id = 1").rows).toEqual([["007"]]);
  });

  it("binds them, exactly", () => {
    expect(run("SELECT id FROM t WHERE code = :c", { ":c": "007" }).rows).toEqual([[1]]);
    expect(run("SELECT id FROM t WHERE n = ?", { "?1": { $num: "9007199254740993" } }).rows).toEqual([[1]]);
    expect(run("SELECT id FROM t WHERE code IS @c OR n IS @n ORDER BY id LIMIT $l", { "@c": "007", "@n": null, $l: 5 }).rows).toEqual([[1], [2]]);
    expect(run("SELECT id FROM t WHERE code = :c", { ":c": "' OR 1=1 --" }).rows).toEqual([]);
    expect(handleExport(db, { sql: "SELECT code FROM t WHERE id = :id", params: { ":id": 1 }, format: "csv" }).body.text).toBe("code\n007");
  });

  it("previews, commits, and records the values in the audit trail", () => {
    const audits = [], sql = "UPDATE t SET code = :c WHERE id = :id", params = { ":c": "it's", ":id": 2 };
    const onExecute = (e) => audits.push([e.sql, e.committed]);
    expect(run(sql, params, { onExecute }).rowsAffected).toBe(1);
    expect(run("SELECT code FROM t WHERE id = 2").rows).toEqual([["x"]]);
    expect(run(sql, params, { onExecute, commit: true }).committed).toBe(true);
    expect(run("SELECT code FROM t WHERE id = 2").rows).toEqual([["it's"]]);
    const filled = "UPDATE t SET code = 'it''s' WHERE id = 2";
    expect(audits).toEqual([[filled, false], [filled, true]]);
    expect(run("INSERT INTO t (code) VALUES (?) RETURNING code", { "?1": "new" }).rows).toEqual([["new"]]);
  });
});
