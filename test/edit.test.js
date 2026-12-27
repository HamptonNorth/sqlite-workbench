// Editing cells, restoring snapshots and explaining plans. All of these are about
// not changing the wrong thing.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/server/sqlite.js";
import { openSidecar } from "../src/server/sidecar.js";
import { handleCatalog, handleEdit, handleExplain, handleListSnapshots, handleRestore, handleRun, handleCompareSnapshot } from "../src/server/core.js";
import { addRow, collectEdits, editPlan, parseInput, remember, setEdit, toggleDeleted, undo } from "../src/client/edits.js";
import { readPlan } from "../src/client/plan.js";

let dir, path, db, app;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sqlite-wb-e-"));
  path = join(dir, "e.db");
  app = new Database(path);   // stands for the app that owns the database
  app.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE p (id INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE, price REAL, big INTEGER, loose, up TEXT AS (upper(name)));
    INSERT INTO p (id, name, price, big, loose) VALUES (1, 'ann', 1.5, 9007199254740993, '5'), (2, 'bob', 2, NULL, 5), (3, 'cat', 0.1, 1, NULL);
    CREATE TABLE pair (a TEXT, b INT, v TEXT, PRIMARY KEY (a, b)); INSERT INTO pair VALUES ('x', 1, 'x1'), ('x', 2, 'x2');
    CREATE TABLE bare (v TEXT); INSERT INTO bare VALUES ('same'), ('same');
    CREATE TABLE child (id INTEGER PRIMARY KEY, p_id INT REFERENCES p(id) ON UPDATE CASCADE); INSERT INTO child VALUES (1, 1), (2, 1);
    CREATE VIEW pv AS SELECT * FROM p;`);
  db = openSqlite({ dbPath: path, write: true, busyTimeout: 300 });
});
afterEach(() => { db.close(); app.close(); rmSync(dir, { recursive: true, force: true }); });

const run = (sql) => handleRun(db, { sql, canWrite: true }).body;
const planFor = (sql) => { const r = run(sql); expect(r.error).toBeUndefined(); return { r, plan: editPlan(r, sql, handleCatalog(db).body) }; };
/** Edit as the grid does: [row, column, value] by position. */
function edit(sql, changes, opts = {}) {
  const { r, plan } = planFor(sql);
  for (const [row, col, v] of changes) setEdit(r, row, col, v);
  opts.meanwhile?.();
  return handleEdit(db, { ...collectEdits(r, plan).body, canWrite: true, ...opts });
}

describe("which cells can be edited", () => {
  it("works out the table, key and columns, through aliases", () => {
    const { plan } = planFor("SELECT up, x.price AS cost, id, upper(name) AS name, big+1 FROM p x WHERE id IN (SELECT p_id FROM child) ORDER BY 1");
    expect(plan).toMatchObject({ table: "p", key: ["id"], keyAt: [2], columns: [null, "price", "id", null, null] });
    expect(planFor("SELECT * FROM pair").plan).toMatchObject({ key: ["a", "b"], keyAt: [0, 1] });
    expect(planFor("SELECT rowid, * FROM bare").plan).toMatchObject({ key: ["rowid"], columns: [null, "v"] });
  });
  it("says why not, whenever a value might belong to another row or table", () => {
    const why = (sql) => planFor(sql).plan.reason;
    expect(why("SELECT name FROM p")).toContain("primary key (id)");
    expect(why("SELECT a FROM pair")).toContain("(a, b)");
    expect(why("SELECT * FROM bare")).toContain("rowid");
    expect(why("SELECT p.id, c.id FROM p JOIN child c")).toContain("join");
    expect(why("SELECT a.id, b.name FROM p a, p b")).toContain("join");
    expect(why("SELECT id, (SELECT name FROM p WHERE id = 2) AS name FROM p")).toContain("subquery");
    expect(why("SELECT id, name FROM p UNION SELECT a, b FROM pair")).toContain("several");
    for (const sql of ["SELECT * FROM pv", "WITH p AS (SELECT 1 AS id, 'q' AS name) SELECT * FROM p", "SELECT * FROM (SELECT * FROM p)"]) {
      expect([sql, why(sql)]).toEqual([sql, "These rows don't come straight from a table."]);
    }
    expect(why("PRAGMA table_info(p)")).toBeTruthy();
    expect(handleRun(db, { sql: "SELECT * FROM p", canWrite: false }).body.origins).toBeUndefined();
  });
});

describe("saving edits", () => {
  const p1 = () => app.query("SELECT name, price, big, typeof(loose) AS t FROM p WHERE id = 1").get();

  it("previews first, then commits, with a snapshot and an audit entry", () => {
    const seen = [], changes = [[0, 1, "it's"], [0, 2, 9.75], [2, 1, null]];
    const dry = edit("SELECT * FROM p", changes).body;
    expect(dry).toMatchObject({ committed: false, rowsAffected: 2, sideChanges: 0, snapshot: null });
    expect(dry.statements[0]).toBe("UPDATE p SET name = 'it''s', price = 9.75 WHERE id IS 1 AND name COLLATE BINARY IS 'ann' AND price IS 1.5;");
    expect(p1().name).toBe("ann");
    const wet = edit("SELECT * FROM p", changes, { commit: true, onExecute: (e) => seen.push(e) }).body;
    expect(wet).toMatchObject({ committed: true, rowsAffected: 2 });
    expect(p1()).toMatchObject({ name: "it's", price: 9.75 });
    expect(app.query("SELECT name FROM p WHERE id = 3").get().name).toBeNull();
    expect(seen).toEqual([{ who: null, sql: wet.statements.join("\n"), rowsAffected: 2, committed: true, snapshot: wet.snapshot }]);
    expect(app.query(wet.statements[0]).all()).toEqual([]);        // the SQL shown is real SQL
  });

  it("won't overwrite a change made since the rows were loaded, even of capitals only", () => {
    for (const change of ["UPDATE p SET name = 'ANN' WHERE id = 1", "DELETE FROM p WHERE id = 1"]) {
      const res = edit("SELECT id, name FROM p", [[1, 1, "z"], [0, 1, "mine"]], { commit: true, meanwhile: () => app.exec(change) });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain("id 1 isn't as it was");
      expect(app.query("SELECT name FROM p WHERE id = 2").get().name).toBe("bob");   // all or nothing
    }
  });

  it("keeps big integers and value types exact", () => {
    expect(edit("SELECT id, big, loose FROM p", [[0, 1, { $num: "9223372036854775807" }], [0, 2, "6"], [1, 2, 6]], { commit: true }).status).toBe(200);
    expect(app.query("SELECT CAST(big AS TEXT) AS b, typeof(loose) AS t FROM p ORDER BY id LIMIT 2").all())
      .toEqual([{ b: "9223372036854775807", t: "text" }, { b: null, t: "integer" }]);
  });

  it("counts cascades, and edits by rowid or a two-column key", () => {
    expect(edit("SELECT id, name FROM p", [[0, 0, 50]]).body).toMatchObject({ rowsAffected: 1, sideChanges: 2 });
    edit("SELECT rowid, * FROM bare", [[1, 1, "other"]], { commit: true });
    expect(app.query("SELECT v FROM bare ORDER BY rowid").values()).toEqual([["same"], ["other"]]);
    edit("SELECT v, b, a FROM pair", [[1, 0, "new"]], { commit: true });
    expect(app.query("SELECT v FROM pair ORDER BY b").values()).toEqual([["x1"], ["new"]]);
  });

  it("refuses anything that isn't a plain edit of a known row", () => {
    const base = { table: "p", key: ["id"], edits: [{ key: [1], set: [["name", "ann", "x"]] }], canWrite: true, commit: true };
    const bad = (over) => { const r = handleEdit(db, { ...base, ...over }); expect(r.status).toBeGreaterThanOrEqual(400); return r; };
    expect(bad({ canWrite: false }).status).toBe(403);
    for (const table of ["pv", "nope", "sqlite_schema", undefined]) bad({ table });
    for (const key of [["name"], ["rowid"], [], undefined]) bad({ key });
    for (const set of [[["up", "ANN", "x"]], [["nope", 1, 2]], [["name = 1 --", 1, 2]], [["name", "ann", { $blob: "00", size: 1 }]], [["big", 1, { $num: "1); DROP TABLE p" }]], []]) {
      bad({ edits: [{ key: [1], set }] });
    }
    bad({ edits: [] });
    expect(p1().name).toBe("ann");
    const reader = openSqlite({ dbPath: path });
    expect(handleEdit(reader, base).status).toBe(403);             // no write connection to use
    reader.close();
  });
});

describe("adding and deleting rows", () => {
  const send = ({ r, plan }, opts = {}) => handleEdit(db, { ...collectEdits(r, plan).body, canWrite: true, commit: true, ...opts });
  const add = (at, values) => { const i = addRow(at.r, at.plan); values.forEach((v, c) => { if (v !== undefined) setEdit(at.r, i, c, v); }); };
  const all = (sql) => app.query(sql).values();

  it("fills in what's left blank, and says which key the row got", () => {
    app.exec("CREATE TABLE look (id INTEGER PRIMARY KEY NOT NULL, code TEXT NOT NULL UNIQUE, label TEXT DEFAULT 'none', n INT, twice AS (n * 2))");
    const at = planFor("SELECT * FROM look");                   // empty, and still editable
    expect(at.plan).toMatchObject({ hints: ["auto", "required", "default 'none'", "null", "computed"], missing: [] });
    add(at, [undefined, "it's", undefined, 4]);
    add(at, [undefined, "b", null]);
    const dry = send(at, { commit: false }).body;
    expect(dry).toMatchObject({ committed: false, rowsAffected: 2, sideChanges: 0 });
    expect(all("SELECT * FROM look")).toEqual([]);
    const wet = send(at).body;
    expect(wet.statements).toEqual(["INSERT INTO look (code, n) VALUES ('it''s', 4);", "INSERT INTO look (code, label) VALUES ('b', NULL);"]);
    expect(wet.added).toEqual([["1"], ["2"]]);
    expect(all("SELECT * FROM look")).toEqual([[1, "it's", "none", 4, 8], [2, "b", null, null, null]]);
    expect(planFor("SELECT id, label FROM look").plan.missing).toEqual(["code"]);
  });

  it("returns every kind of key", () => {
    const pair = planFor("SELECT * FROM pair");
    add(pair, ["y", 9, "v"]);
    expect(send(pair).body.added).toEqual([["y", "9"]]);
    const bare = planFor("SELECT rowid, * FROM bare");
    add(bare, [undefined, "z"]);
    expect(send(bare).body.added).toEqual([["3"]]);
    app.exec("CREATE TABLE codes (code INTEGER PRIMARY KEY, v) WITHOUT ROWID");
    expect(planFor("SELECT * FROM codes").plan.hints).toEqual(["required", "null"]);   // not numbered by itself
  });

  it("deletes only the row that was on screen", () => {
    const at = planFor("SELECT * FROM p");
    toggleDeleted(at.r, [1]);
    app.exec("UPDATE p SET name = 'BOB' WHERE id = 2");
    expect(send(at).body.error).toContain("id 2 isn't as it was");
    expect(all("SELECT count(*) FROM p")).toEqual([[3]]);
    const again = planFor("SELECT * FROM p");
    toggleDeleted(again.r, [1]);
    expect(send(again).body).toMatchObject({ committed: true, rowsAffected: 1 });
    expect(all("SELECT id FROM p")).toEqual([[1], [3]]);
  });

  it("respects foreign keys, and counts what a cascade takes along", () => {
    const at = planFor("SELECT * FROM p");
    toggleDeleted(at.r, [0]);                                    // two children refer to it
    expect(send(at).body.error).toContain("FOREIGN KEY");
    app.exec("CREATE TABLE kid (id INTEGER PRIMARY KEY, p_id INT REFERENCES pair2(id) ON DELETE CASCADE); CREATE TABLE pair2 (id INTEGER PRIMARY KEY); INSERT INTO pair2 VALUES (1); INSERT INTO kid VALUES (1, 1), (2, 1)");
    const c = planFor("SELECT * FROM pair2");
    toggleDeleted(c.r, [0]);
    expect(send(c, { commit: false }).body).toMatchObject({ rowsAffected: 1, sideChanges: 2 });
  });

  it("is all or nothing, along with edited cells, and can reuse a deleted key", () => {
    const at = planFor("SELECT * FROM pair");
    toggleDeleted(at.r, [0]);
    add(at, ["x", 1, "afresh"]);
    setEdit(at.r, 1, 2, "edited");
    expect(send(at).body).toMatchObject({ rowsAffected: 3 });
    expect(all("SELECT * FROM pair ORDER BY b")).toEqual([["x", 1, "afresh"], ["x", 2, "edited"]]);
    const clash = planFor("SELECT * FROM pair");
    toggleDeleted(clash.r, [clash.r.rows.findIndex((row) => row[1] === 1)]);
    add(clash, ["x", 2, "taken"]);
    const files = readdirSync(join(dir, "sql-snapshots")).length;
    expect(send(clash).body.error).toContain("UNIQUE");
    expect(all("SELECT count(*) FROM pair")).toEqual([[2]]);
    expect(readdirSync(join(dir, "sql-snapshots")).length).toBe(files);
  });

  it("refuses a blank row, a computed column and a table's worth of deletes by mistake", () => {
    const base = { table: "p", key: ["id"], canWrite: true, commit: true };
    for (const over of [{ inserts: [[]] }, { inserts: [[["up", "X"]]] }, { inserts: [[["nope", 1]]] }, { inserts: ["x"] }, { inserts: "x" },
      { deletes: [{ key: [] , was: [] }] }, { deletes: [{ was: [] }] }, { deletes: [{ key: [1] }] }, { deletes: [null] }, {}]) {
      expect(handleEdit(db, { ...base, ...over }).status).toBe(400);
    }
    expect(handleEdit(db, { ...base, inserts: [[["name", "x"]]], canWrite: false }).status).toBe(403);
    expect(all("SELECT count(*) FROM p")).toEqual([[3]]);
  });

  it("copies a row without its key, and undoes one step at a time", () => {
    const { r, plan } = planFor("SELECT * FROM p");
    remember(r); addRow(r, plan, 1);
    expect(r.added).toEqual([[undefined, "bob", 2, null, 5, undefined]]);
    remember(r); setEdit(r, 3, 1, "bill");
    remember(r); setEdit(r, 0, 1, "x");
    remember(r); toggleDeleted(r, [0, 3]);                       // the new row just goes
    expect([r.added.length, [...r.deleted], r.edits.size]).toEqual([0, [0], 0]);
    undo(r);
    expect([r.added[0][1], r.deleted.size, r.edits.size]).toEqual(["bill", 0, 1]);
    undo(r); undo(r);
    expect(r.added[0][1]).toBe("bob");
    undo(r);
    expect([r.added.length, undo(r)]).toEqual([0, false]);
    toggleDeleted(r, [0, 1]); toggleDeleted(r, [0, 1]);
    expect(r.deleted.size).toBe(0);
  });
});

describe("typing a value", () => {
  it("stays a number where there was one, and text where there was text", () => {
    expect(parseInput(" 42 ", 1)).toBe(42);
    expect(parseInput("-1.5e3", 1)).toBe(-1500);
    expect(parseInput("9007199254740993", 1)).toEqual({ $num: "9007199254740993" });
    expect(parseInput("007", "006", "TEXT")).toBe("007");
    expect(parseInput("5", null, "INTEGER")).toBe(5);
    expect(parseInput("5", null, "TEXT")).toBe("5");
    expect(parseInput("abc", 1)).toBe("abc");
    expect(parseInput("a\nb\nc", "a\r\nb")).toBe("a\r\nb\r\nc");
  });
  it("forgets an edit that's put back, and warns of text replacing a number", () => {
    const { r, plan } = planFor("SELECT id, name, price FROM p");
    setEdit(r, 0, 1, "x"); setEdit(r, 0, 1, "ann"); setEdit(r, 0, 2, "dear");
    expect(collectEdits(r, plan).changes).toEqual([{ row: "id 1", column: "price", was: 1.5, now: "dear", warning: "not a number" }]);
  });
});

describe("snapshots", () => {
  let sidecar, log;
  beforeEach(() => { sidecar = openSidecar(path); log = () => sidecar.snapshotLog(); });
  afterEach(() => sidecar.close());
  const commit = (sql) => { const r = handleRun(db, { sql, commit: true, canWrite: true, onExecute: sidecar.appendAudit }).body; expect(r.error).toBeUndefined(); return r.snapshot; };
  const restore = (file, over = {}) => handleRestore(db, { file, log: log(), canWrite: true, onExecute: sidecar.appendAudit, ...over });
  const names = () => app.query("SELECT name FROM p ORDER BY id").values().flat();

  it("shows what would change, restores it, and can undo the restore", async () => {
    const file = commit("UPDATE p SET name = 'BOB' WHERE id = 2");
    app.exec("DELETE FROM pair WHERE b = 1; DROP TABLE bare; CREATE TABLE extra (x); CREATE INDEX pn ON p(name)");
    expect(handleListSnapshots(db, log()).body.snapshots).toMatchObject([{ file, before: { sql: "UPDATE p SET name = 'BOB' WHERE id = 2", rows: 1 } }]);
    expect(handleCompareSnapshot(db, { file, log: log() }).body).toEqual({
      tables: [
        { name: "bare", now: null, then: 2 }, { name: "extra", now: 0, then: null },
        { name: "p", now: 3, then: 3, removed: 1, returned: 1 }, { name: "pair", now: 1, then: 2, removed: 0, returned: 1 }],
      others: ["index pn"],
    });
    const { status, body } = await restore(file);
    expect([status, names()]).toEqual([200, ["ann", "bob", "cat"]]);
    expect(app.query("SELECT count(*) AS n FROM bare").get().n).toBe(2);
    expect(app.query("PRAGMA journal_mode").get().journal_mode).toBe("wal");
    expect(handleCompareSnapshot(db, { file, log: log() }).body).toEqual({ tables: [], others: [] });
    app.exec("INSERT INTO p (id, name) VALUES (9, 'after')");       // the app carries on
    expect((await restore(body.snapshot)).status).toBe(200);
    expect(names()).toEqual(["ann", "BOB", "cat"]);
  });

  it("changes nothing if the app is part-way through a write", async () => {
    const file = commit("UPDATE p SET name = 'BOB' WHERE id = 2");
    app.exec("BEGIN IMMEDIATE");
    const { status, body } = await restore(file);
    app.exec("ROLLBACK");
    expect([status, names()]).toEqual([400, ["ann", "BOB", "cat"]]);
    expect(body.error).toContain("stayed busy");
  });

  it("won't lose what the app writes while the restore is waiting", async () => {
    const file = commit("UPDATE p SET name = 'BOB' WHERE id = 2");
    app.exec("BEGIN IMMEDIATE; UPDATE p SET name = 'late' WHERE id = 1");
    const waiting = restore(file);
    await Bun.sleep(100);
    app.exec("COMMIT");
    expect((await waiting).body.error).toContain("something else changed");
    expect(names()).toEqual(["late", "BOB", "cat"]);
  });

  it("only ever offers this database's own", async () => {
    const other = openSqlite({ dbPath: path, write: true });
    const mine = commit("UPDATE p SET name = 'x' WHERE id = 1");
    const snaps = join(dir, "sql-snapshots");
    const theirs = mine.replace("e.db", "my-e.db"), old = "before-2020-01-01T00-00-00-000Z-0001.sqlite";
    renameSync(join(snaps, mine), join(snaps, theirs));
    for (const file of [theirs, "../e.db", old]) expect((await restore(file)).body.error).toContain("no such snapshot");
    renameSync(join(snaps, theirs), join(snaps, old));             // as older versions named them
    expect((await restore(old)).status).toBe(400);
    sidecar.appendAudit({ sql: "x", committed: true, snapshot: old });
    expect((await restore(old)).status).toBe(200);
    expect((await restore(old, { canWrite: false })).status).toBe(403);
    other.close();
  });

  it("leaves none behind when nothing was changed, so failures can't push out real ones", async () => {
    const kept = [commit("UPDATE p SET name = 'BOB' WHERE id = 2")];
    for (const sql of ["INSERT INTO p (id) VALUES (1)", "INSERT INTO nope VALUES (1)"]) {
      expect(handleRun(db, { sql, commit: true, canWrite: true }).status).toBe(400);
    }
    edit("SELECT id, name FROM p", [[0, 1, "z"]], { commit: true, meanwhile: () => app.exec("DELETE FROM p WHERE id = 1") });
    app.exec("CREATE TABLE late (p_id INT REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED)");
    expect(handleRun(db, { sql: "INSERT INTO late VALUES (77)", commit: true, canWrite: true }).body.error).toContain("FOREIGN KEY");   // refused at COMMIT itself
    app.exec("BEGIN IMMEDIATE");
    await restore(kept[0]);
    app.exec("ROLLBACK");
    expect(readdirSync(join(dir, "sql-snapshots"))).toEqual(kept);
  });

  it("keeps ten, but never drops the one being restored", async () => {
    const oldest = commit("UPDATE p SET price = 0");
    for (let i = 1; i < 10; i++) commit(`UPDATE p SET price = ${i}`);
    expect((await restore(oldest)).status).toBe(200);
    expect(app.query("SELECT price FROM p WHERE id = 1").get().price).toBe(1.5);
    commit("UPDATE p SET price = 11");
    expect(readdirSync(join(dir, "sql-snapshots")).length).toBe(10);
  });
});

describe("query plans", () => {
  const plan = (sql) => {
    const { status, body } = handleExplain(db, sql);
    expect(status).toBe(200);
    return readPlan(body.steps, sql, handleCatalog(db).body, [{ name: "p", rows: 50000 }, { name: "child", rows: 2 }]);
  };
  it("explains scans, by the table behind an alias, and only flags big ones", () => {
    expect(plan("SELECT * FROM p x WHERE price > 1 ORDER BY price")).toEqual([
      { detail: "SCAN x", depth: 0, note: "Reads all 50,000 rows.", slow: true },
      { detail: "USE TEMP B-TREE FOR ORDER BY", depth: 0, note: "Sorts the rows itself, as no index has them in this order." }]);
    expect(plan("SELECT * FROM child")[0].slow).toBe(false);
    expect(plan("SELECT * FROM p WHERE id = 1")[0].note).toContain("primary key");
    expect(plan("SELECT * FROM child c JOIN bare b ON b.v = c.p_id").find((s) => /AUTOMATIC/.test(s.detail)).note)
      .toStartWith("Builds a temporary index on child (p_id) every time");
    const nested = plan("SELECT (SELECT name FROM p WHERE p.price = c.id) FROM child c");
    expect(nested.find((s) => s.detail.startsWith("CORRELATED")).slow).toBe(true);
    expect(nested.at(-1).depth).toBe(1);
  });
  it("runs nothing, and takes one statement of any kind", () => {
    expect(handleExplain(db, "-- x\nEXPLAIN QUERY PLAN DELETE FROM p WHERE price = 1;").body.steps.length).toBeGreaterThan(0);
    expect(handleExplain(db, "SELECT 1; DELETE FROM p").status).toBe(400);
    expect(handleExplain(db, "SELEC").status).toBe(400);
    expect(app.query("SELECT count(*) AS n FROM p").get().n).toBe(3);
  });
});
