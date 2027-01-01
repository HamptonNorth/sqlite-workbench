// The workbench inside another app: who may do what, and that it can reach that
// app's database and nothing else. The app here is a stand-in, with a header for
// its login.

import { describe, it, test, expect, beforeAll, beforeEach, afterAll, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkbench, EDITING_HEADER } from "../src/server/embed.js";
import { handleRun } from "../src/server/core.js";
import { openSqlite } from "../src/server/sqlite.js";

const USERS = {
  root: { name: "root", canWrite: true, isAdmin: true },
  ann: { name: "ann", canWrite: true },
  bob: { name: "bob", canWrite: true },
  reader: { name: "reader" },
  adminReader: { name: "adminReader", isAdmin: true },
};
const BASE = "/api/workbench";
const SLOW = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c";   // never ends
const ATTACH_HELP = "only works on the database that is open";

let dir, path, other, wb, app, at, writes, failHook;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sqlite-wb-e-"));
  mkdirSync(join(dir, "private"));
  path = join(dir, "app.sqlite");
  other = join(dir, "private", "other.sqlite");
  for (const [p, secret] of [[path, "mine"], [other, "secret"]]) {
    const seed = new Database(p);
    seed.exec(`PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO t VALUES (1, '${secret}'), (2, 'b'); CREATE TABLE plumbing (x)`);
    seed.close();
  }
  writes = []; failHook = false;
  wb = createWorkbench({
    dbPath: path, base: BASE, hidden: ["plumbing"], queryTimeoutMs: 700,
    onWrite: async (w) => { if (failHook) throw new Error("the app's log is full"); writes.push(w); },
  });
  app = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req, server) => wb.fetch(req, { user: USERS[req.headers.get("x-login")] ?? null, server }) });
  at = `http://127.0.0.1:${app.port}${BASE}`;
});
afterEach(() => { app.stop(true); wb.close(); rmSync(dir, { recursive: true, force: true }); });

/** Ask as someone, with their editing on or off. */
async function ask(login, method, route, body, { editing = false, headers = {} } = {}) {
  const res = await fetch(at + route, {
    method, body: body && JSON.stringify(body),
    headers: { ...(login && { "x-login": login }), ...(body && { "content-type": "application/json" }), ...(editing && { [EDITING_HEADER]: "1" }), ...headers },
  });
  return { status: res.status, ...(await res.json()) };
}
const run = (login, sql, o = {}) => ask(login, "POST", "/run", { sql, commit: o.commit === true, db: "app.sqlite" }, o);
const EDIT = { editing: true }, COMMIT = { editing: true, commit: true };
function look(sql, file = path) {
  const d = new Database(file, { readonly: true });
  try { return d.query(sql).values().flat(); } finally { d.close(); }
}
const count = () => look("SELECT count(*) FROM t")[0];

describe("who may do what", () => {
  it("answers nobody without a user", async () => {
    for (const [method, route, body] of [["GET", "/capabilities"], ["GET", "/tables"], ["GET", "/about"], ["POST", "/run", { sql: "SELECT 1" }], ["POST", "/export", { sql: "SELECT 1" }]]) {
      expect((await ask(null, method, route, body)).status).toBe(403);
    }
  });

  it("needs a name for whoever it is, for the audit trail", async () => {
    const shown = console.error; console.error = () => {};
    try { expect((await wb.fetch(new Request(`${at}/tables`), { user: { canWrite: true } })).status).toBe(500); }
    finally { console.error = shown; }
  });

  it("lets a reader read and export, and never write", async () => {
    expect((await run("reader", "SELECT note FROM t")).rows).toEqual([["mine"], ["b"]]);
    expect((await ask("reader", "POST", "/export", { sql: "SELECT id FROM t", format: "csv" })).rowCount).toBe(2);
    expect(await ask("reader", "GET", "/capabilities")).toMatchObject({ canWrite: false, canSwitch: false });
    expect((await ask("reader", "POST", "/mode", { write: true })).status).toBe(403);
    // Even claiming that editing is on.
    expect(await run("reader", "DELETE FROM t", COMMIT)).toMatchObject({ status: 403, code: "read_only" });
    const edit = { table: "t", key: ["id"], deletes: [{ key: [1], was: [] }], commit: true };
    expect((await ask("reader", "POST", "/edit", edit, EDIT)).status).toBe(403);
    expect(count()).toBe(2);
  });

  it("opens read-only, and editing is on only for the person who turned it on", async () => {
    expect(await ask("ann", "GET", "/capabilities")).toMatchObject({ canWrite: false, canSwitch: true });
    expect((await run("ann", "DELETE FROM t", { commit: true })).status).toBe(403);
    expect(await ask("ann", "POST", "/mode", { write: true, db: "app.sqlite" })).toMatchObject({ canWrite: true });
    // Ann's page now says so with each request. Bob's doesn't, and nor does a page Ann opens afresh.
    expect((await run("bob", "DELETE FROM t", { commit: true })).status).toBe(403);
    expect(await ask("ann", "GET", "/capabilities")).toMatchObject({ canWrite: false });
    expect(count()).toBe(2);
    expect(await run("ann", "DELETE FROM t WHERE id = 1")).toMatchObject({ status: 403 });
    expect(await run("ann", "DELETE FROM t WHERE id = 1", EDIT)).toMatchObject({ status: 200, committed: false, rowsAffected: 1 });
    expect(count()).toBe(2);
    expect(await run("ann", "DELETE FROM t WHERE id = 1", COMMIT)).toMatchObject({ status: 200, committed: true });
    expect(count()).toBe(1);
  });

  it("stops a write as soon as the app says so", async () => {
    USERS.temp = { name: "temp", canWrite: true };
    try {
      expect((await run("temp", "DELETE FROM t", EDIT)).status).toBe(200);
      USERS.temp = { name: "temp", canWrite: "yes" };            // only true will do
      expect((await run("temp", "DELETE FROM t", EDIT)).status).toBe(403);
    } finally { delete USERS.temp; }
  });

  it("keeps snapshots to administrators, and restoring to those who may also write", async () => {
    await run("ann", "DELETE FROM t", COMMIT);
    for (const [method, route, body] of [["GET", "/snapshots"], ["POST", "/snapshots/compare", { file: "x" }], ["POST", "/snapshots/restore", { file: "x" }]]) {
      expect((await ask("ann", method, route, body, EDIT)).status).toBe(403);
    }
    expect(await ask("ann", "GET", "/capabilities")).toMatchObject({ snapshots: false });
    const { snapshots: [{ file }] } = await ask("root", "GET", "/snapshots");
    expect((await ask("root", "POST", "/snapshots/compare", { file })).tables).toEqual([expect.objectContaining({ name: "t", returned: 2 })]);
    expect((await ask("adminReader", "POST", "/snapshots/restore", { file }, EDIT)).status).toBe(403);
    expect((await ask("root", "POST", "/snapshots/restore", { file })).status).toBe(403);   // editing is off
    expect(count()).toBe(0);
    expect((await ask("root", "POST", "/snapshots/restore", { file }, EDIT)).status).toBe(200);
    expect(count()).toBe(2);
  });

  it("lets people change only their own snippets, and administrators any", async () => {
    const { snippet: { id } } = await ask("reader", "POST", "/snippets", { name: "mine", sql: "SELECT 1" });
    const seen = async (who) => (await ask(who, "GET", "/snippets")).snippets.map((s) => [s.owner, s.canEdit]);
    expect(await seen("reader")).toEqual([["reader", true]]);
    expect(await seen("ann")).toEqual([["reader", false]]);
    expect(await seen("root")).toEqual([["reader", true]]);
    expect((await ask("ann", "PUT", `/snippets/${id}`, { sql: "SELECT 2" })).status).toBe(403);
    expect((await ask("ann", "DELETE", `/snippets/${id}`)).status).toBe(403);
    expect((await ask("reader", "PUT", `/snippets/${id}`, { sql: "SELECT 2" })).snippet.sql).toBe("SELECT 2");
    expect((await ask("root", "DELETE", `/snippets/${id}`)).status).toBe(200);
  });

  it("lets nobody cancel someone else's query", async () => {
    const slow = ask("ann", "POST", "/run", { sql: SLOW, id: "q1" });
    await Bun.sleep(150);
    expect((await ask("bob", "POST", "/cancel", { id: "q1" })).cancelled).toBe(false);
    expect((await ask("ann", "POST", "/cancel", { id: "q1" })).cancelled).toBe(true);
    expect((await slow).code).toBe("cancelled");
  });
});

describe("only the app's own database", () => {
  it("has none of the routes that open something else", async () => {
    for (const [method, route, body] of [
      ["POST", "/connect", { name: "other.sqlite" }], ["POST", "/open", {}], ["GET", "/databases"],
      ["POST", "/remote/connect", { name: "x" }], ["POST", "/remote/cancel", {}], ["POST", "/remote/disconnect", {}], ["GET", "/remote/status"],
      ["GET", "/project-script?name=x"], ["GET", "/window"], ["GET", "/health"], ["GET", "/history"], ["GET", "/tab-state"],
    ]) expect([route, (await ask("root", method, route, body, EDIT)).status]).toEqual([route, 404]);
    expect((await wb.fetch(new Request("http://x/api/other"), { user: USERS.root })).status).toBe(404);
  });

  it("takes no notice of a database the page names", async () => {
    const body = { sql: "SELECT note FROM t", dbPath: other };
    expect((await ask("root", "POST", "/run", body)).rows[0]).toEqual(["mine"]);
    expect(await ask("root", "POST", "/run", { ...body, db: other })).toMatchObject({ status: 409, code: "db_changed" });
  });

  it("refuses ATTACH and DETACH, however they're written", async () => {
    const attach = `ATTACH '${other}' AS o`;
    for (const sql of [attach, `/* a */ -- b\n attach database '${other}' as o;`, "DETACH o"]) {
      for (const o of [{}, EDIT, COMMIT]) {
        const r = await run("root", sql, o);
        expect([r.status, r.error]).toEqual([400, expect.stringContaining(ATTACH_HELP)]);
      }
      expect((await ask("root", "POST", "/check", { sql })).ok).toBe(false);
    }
    // SQLite skips these, so they don't hide it from us either.
    for (const sql of [`/**/\ufeff${attach}`, `\ufeff${attach}`, `;${attach}`]) {
      const r = await run("root", sql, COMMIT);
      expect([r.status, r.error]).toEqual([400, expect.stringContaining(ATTACH_HELP)]);
    }
    for (const sql of [attach, `/**/\ufeff${attach}`]) {
      expect((await ask("root", "POST", "/export", { sql }, EDIT)).status).toBe(400);
      expect((await run("ann", sql)).status).toBeGreaterThanOrEqual(400);
    }
    expect(JSON.stringify(writes)).not.toContain("ATTACH");   // nothing was done, so nothing was recorded
    expect((await run("root", "SELECT note FROM o.t")).status).toBe(400);
  });

  it("refuses a second statement hidden behind the first", async () => {
    expect((await run("root", `DELETE FROM t; ATTACH '${other}' AS o`, COMMIT)).status).toBe(400);
    expect(count()).toBe(2);
  });

  it("can't write another file, nor load code", async () => {
    const made = join(dir, "copy.sqlite");
    for (const sql of [`VACUUM INTO '${made}'`, "SELECT load_extension('x')", `SELECT writefile('${made}', 'x')`, `SELECT readfile('${other}')`]) {
      for (const o of [{}, EDIT, COMMIT]) expect((await run("root", sql, o)).status).toBeGreaterThanOrEqual(400);
    }
    expect(existsSync(made)).toBe(false);
  });

  it("doesn't say where files are on the server", async () => {
    await run("root", "DELETE FROM t WHERE id = 1", COMMIT);
    const said = [
      await ask("root", "GET", "/capabilities"), await ask("root", "GET", "/about"), await ask("root", "GET", "/tables"),
      await ask("root", "GET", "/snapshots"), await run("root", "SELECT * FROM nowhere"),
    ];
    rmSync(join(dir, "sql-snapshots"), { recursive: true });
    writeFileSync(join(dir, "sql-snapshots"), "in the way");      // so the snapshot, and the write, must fail
    const failed = await run("root", "DELETE FROM t", COMMIT);
    expect(failed).toMatchObject({ status: 500, code: "snapshot_failed" });
    expect(count()).toBe(1);
    expect(JSON.stringify([...said, failed])).not.toContain(dir);
  });
});

describe("as part of the app", () => {
  it("records who did it, and tells the app", async () => {
    await run("ann", "UPDATE t SET note = 'x'", EDIT);
    await run("ann", "UPDATE t SET note = 'x'", COMMIT);
    await ask("bob", "POST", "/edit", { table: "t", key: ["id"], edits: [{ key: [1], set: [["note", "x", "y"]] }], commit: true }, EDIT);
    await run("ann", "SELECT 1", EDIT);
    await run("ann", "UPDATE nowhere SET x = 1", COMMIT);
    expect(writes.map((w) => [w.who, w.committed, w.rowsAffected, !!w.snapshot])).toEqual([["ann", false, 2, false], ["ann", true, 2, true], ["bob", true, 1, true]]);
    const [{ file }] = (await ask("root", "GET", "/snapshots")).snapshots;
    await ask("root", "POST", "/snapshots/restore", { file }, EDIT);
    expect(writes.at(-1)).toMatchObject({ who: "root", committed: true, sql: `-- restored snapshot ${file}` });
    expect(look("SELECT who FROM audit ORDER BY id", join(dir, ".workbench", "app.sqlite.sqlite"))).toEqual(["ann", "ann", "bob", "root"]);
  });

  it("doesn't call a committed change a failure because the app couldn't record it", async () => {
    failHook = true;
    const shown = console.error, said = [];
    console.error = (...m) => said.push(m.join(" "));
    try { expect(await run("ann", "DELETE FROM t", COMMIT)).toMatchObject({ status: 200, committed: true }); }
    finally { console.error = shown; }
    expect(said.join()).toContain("the app's log is full");
  });

  it("leaves the hidden tables out, but not out of reach", async () => {
    expect((await ask("reader", "GET", "/tables")).tables.map((t) => t.name)).toEqual(["t"]);
    expect(Object.keys((await ask("reader", "GET", "/catalog")).tables)).toEqual(["t"]);
    expect((await run("reader", "SELECT * FROM plumbing")).status).toBe(200);
  });

  it("the app goes on working during a slow query, and can save", async () => {
    const own = new Database(path);
    try {
      const slow = run("reader", SLOW);
      await Bun.sleep(150);
      const t0 = Date.now();
      own.exec("INSERT INTO t VALUES (3, 'app')");
      expect((await ask("ann", "GET", "/tables")).tables[0].rows).toBe(3);
      expect(Date.now() - t0).toBeLessThan(400);
      expect(await slow).toMatchObject({ code: "timeout", error: "Stopped after 0.7s. Narrow the query." });
    } finally { own.close(); }
  });

  it("refuses other websites, but not a proxy that changes Host", async () => {
    const wipe = { sql: "DELETE FROM t", commit: true };
    for (const from of ["cross-site", "same-site"]) {
      expect((await ask("root", "POST", "/run", wipe, { editing: true, headers: { "sec-fetch-site": from } })).status).toBe(403);
    }
    expect((await ask("root", "POST", "/run", wipe, { editing: true, headers: { "content-type": "text/plain" } })).status).toBe(415);
    expect(count()).toBe(2);
    const proxied = { "sec-fetch-site": "same-origin", origin: "https://diary.example", host: "127.0.0.1:3000" };
    expect((await ask("root", "POST", "/run", { sql: "SELECT 1" }, { headers: proxied })).status).toBe(200);
  });

  it("refuses to start without a database or a base", () => {
    expect(() => createWorkbench({ base: BASE })).toThrow("dbPath");
    expect(() => createWorkbench({ dbPath: path })).toThrow("base");
    expect(() => createWorkbench({ dbPath: join(dir, "none.sqlite"), base: BASE })).toThrow();
    expect(readdirSync(dir)).not.toContain("none.sqlite");
  });
});

test("the standalone workbench refuses ATTACH too", () => {
  const sqlite = openSqlite({ dbPath: path, write: true });
  try {
    for (const lead of ["", "/**/\ufeff"]) {
      const r = handleRun(sqlite, { sql: `${lead}ATTACH '${other}' AS o${lead.length}`, commit: true, canWrite: true });
      expect([r.status, r.body.error]).toEqual([400, expect.stringContaining(ATTACH_HELP)]);
    }
    // The backstop, should a way past that be found: nothing is saved with another database attached.
    sqlite.writeDb().exec(`ATTACH '${other}' AS o`);
    const r = handleRun(sqlite, { sql: "DELETE FROM t", commit: true, canWrite: true });
    expect([r.status, r.body.error]).toEqual([400, expect.stringContaining(ATTACH_HELP)]);
    expect(count()).toBe(2);
  } finally { sqlite.close(); }
});

test("other apps can import both halves by name", async () => {
  const { exports } = await Bun.file(join(import.meta.dir, "../package.json")).json();
  expect((await import(join(import.meta.dir, "..", exports["./server"]))).createWorkbench).toBe(createWorkbench);
  expect(await Bun.file(join(import.meta.dir, "..", exports["./client"])).text()).toContain('customElements.define("sqlite-workbench"');
});
