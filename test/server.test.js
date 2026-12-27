// The HTTP layer: who may call it, and that one slow query can't take it down.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/server/sqlite.js";
import { openSidecar } from "../src/server/sidecar.js";
import { startServer } from "../src/server/server.js";

const SLOW = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c";   // never ends
let dir, path, server, at;

function start(opts = {}) {
  const makeConnection = (dbPath, { write = opts.write ?? true } = {}) => {
    const sqlite = openSqlite({ dbPath, write });
    const sidecar = openSidecar(dbPath);
    return { dbPath, sqlite, sidecar, close() { sqlite.close(); sidecar.close(); } };
  };
  return startServer({
    connection: makeConnection(path), makeConnection, dataDir: dir,
    host: "127.0.0.1", port: 0, queryTimeoutMs: 700, ...opts,
  });
}
const post = (route, body, headers = {}) =>
  fetch(`${at}/api${route}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
const rowCount = () => {
  const d = new Database(path, { readonly: true });
  try { return d.query("SELECT count(*) AS n FROM t").get().n; } finally { d.close(); }
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sqlite-wb-h-"));
  path = join(dir, "h.sqlite");
  for (const p of [path, join(dir, "other.sqlite")]) {
    const seed = new Database(p);
    seed.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1), (2)");
    seed.close();
  }
  server = start();
  at = `http://127.0.0.1:${server.port}`;
});
afterAll(() => { server.stop(true); rmSync(dir, { recursive: true, force: true }); });

describe("other websites can't use the API", () => {
  const wipe = { sql: "DELETE FROM t", commit: true };

  it("refuses a cross-site write, however it's dressed up", async () => {
    expect((await post("/run", wipe, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post("/run", wipe, { origin: "null" })).status).toBe(403);
    expect((await post("/run", wipe, { origin: "http://127.0.0.1:1" })).status).toBe(403);   // another local app
    expect((await post("/run", wipe, { "content-type": "text/plain" })).status).toBe(415);
    expect(rowCount()).toBe(2);
  });

  it("refuses a rebound hostname, for reads and the page itself", async () => {
    const headers = { host: "evil.example" };
    expect((await fetch(`${at}/api/catalog`, { headers })).status).toBe(403);
    expect((await fetch(`${at}/`, { headers })).status).toBe(403);
  });

  it("accepts our own page, localhost, and names given with --allow-host", async () => {
    expect((await post("/run", { sql: "SELECT 1" }, { origin: at })).status).toBe(200);
    expect((await fetch(`${at}/api/tables`, { headers: { host: "localhost:9999" } })).status).toBe(200);
    const proxied = start({ allowHosts: ["db.internal"] });
    try {
      const res = await fetch(`http://127.0.0.1:${proxied.port}/api/tables`, { headers: { host: "DB.internal" } });
      expect(res.status).toBe(200);
    } finally { proxied.stop(true); }
  });
});

describe("running statements", () => {
  it("stays responsive during a runaway query, and stops it", async () => {
    const slow = post("/run", { sql: SLOW });
    await Bun.sleep(150);
    const t = performance.now();
    expect((await fetch(`${at}/api/health`)).status).toBe(200);
    expect(performance.now() - t).toBeLessThan(300);
    const res = await slow;
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("timeout");
  });

  it("previews, commits and audits a write", async () => {
    const sql = "INSERT INTO t VALUES (3)";
    expect((await (await post("/run", { sql })).json()).committed).toBe(false);
    expect(rowCount()).toBe(2);
    const done = await (await post("/run", { sql, commit: true })).json();
    expect(done.committed).toBe(true);
    expect(rowCount()).toBe(3);
    const audit = new Database(join(dir, ".workbench", "h.sqlite.sqlite"), { readonly: true });
    const rows = audit.query("SELECT sql, committed, snapshot FROM audit ORDER BY id").all();
    audit.close();
    expect(rows).toEqual([
      { sql, committed: 0, snapshot: null },
      { sql, committed: 1, snapshot: done.snapshot },
    ]);
  });

  it("never writes when started read-only", async () => {
    const ro = start({ write: false });
    try {
      const res = await fetch(`http://127.0.0.1:${ro.port}/api/run`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sql: "WITH x AS (SELECT 1) DELETE FROM t", commit: true }),
      });
      expect(res.status).toBe(403);
      expect(rowCount()).toBe(3);
    } finally { ro.stop(true); }
  });

  it("cancels a read, by its id", async () => {
    const patient = start({ queryTimeoutMs: 0 });
    const call = (route, body) => fetch(`http://127.0.0.1:${patient.port}/api${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      for (const [route, body] of [["/run", { sql: SLOW }], ["/export", { sql: SLOW, format: "csv" }]]) {
        const slow = call(route, { ...body, id: "mine" });
        await Bun.sleep(150);
        expect((await (await call("/cancel", { id: "other" })).json()).cancelled).toBe(false);
        expect(await (await call("/cancel", { id: "mine" })).json()).toEqual({ cancelled: true });
        expect(await (await slow).json()).toEqual({ error: "Cancelled.", code: "cancelled" });
        expect((await (await call("/cancel", { id: "mine" })).json()).cancelled).toBe(false);   // it's gone
      }
    } finally { patient.stop(true); }
  });

  it("leaves a write to finish, and says why", async () => {
    const sql = "INSERT INTO t WITH RECURSIVE c(x) AS (SELECT 100 UNION ALL SELECT x + 1 FROM c WHERE x < 1500000) SELECT x FROM c";
    const slow = post("/run", { sql, id: "w" });
    await Bun.sleep(100);
    const answer = await (await post("/cancel", { id: "w" })).json();
    expect(answer.cancelled).toBe(false);
    expect(answer.reason).toContain("changes data");
    expect(await (await slow).json()).toMatchObject({ mode: "write", committed: false, rowsAffected: 1499901 });
  });

  it("keeps history only when asked, including reads and failures", async () => {
    expect((await fetch(`${at}/api/history`)).status).toBe(404);
    const keeping = start({ history: true });
    const url = `http://127.0.0.1:${keeping.port}/api`;
    const run = (sql) => fetch(`${url}/run`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql }) });
    try {
      expect((await (await fetch(`${url}/capabilities`)).json()).history).toBe(true);
      for (const sql of ["SELECT id FROM t WHERE id < 3", "SELECT nope FROM t", "DELETE FROM t WHERE id = 1", "  "]) await run(sql);
      const { entries } = await (await fetch(`${url}/history`)).json();
      expect(entries.map((e) => [e.sql, e.kind, e.rows])).toEqual([
        ["DELETE FROM t WHERE id = 1", "preview", 1], ["SELECT nope FROM t", "error", null], ["SELECT id FROM t WHERE id < 3", "read", 2]]);
      expect(entries[1].error).toContain("nope");
      expect((await fetch(`${url}/history`, { method: "DELETE", headers: { origin: "https://evil.example" } })).status).toBe(403);
      expect((await fetch(`${url}/history`, { method: "DELETE" })).status).toBe(200);
      expect((await (await fetch(`${url}/history`)).json()).entries).toEqual([]);
    } finally { keeping.stop(true); }
  });

  it("edits, explains, and restores over HTTP - but not when read-only or for another database", async () => {
    const d = new Database(path);
    d.exec("CREATE TABLE IF NOT EXISTS e (id INTEGER PRIMARY KEY, v TEXT); INSERT OR REPLACE INTO e VALUES (1, 'a')");
    const v = () => d.query("SELECT v FROM e").get().v;
    const edit = { table: "e", key: ["id"], edits: [{ key: [1], set: [["v", "a", "b"]] }], commit: true };
    const ro = start({ write: false });
    const roPost = (route, body) => fetch(`http://127.0.0.1:${ro.port}/api${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      expect((await roPost("/edit", edit)).status).toBe(403);
      expect((await post("/edit", { ...edit, db: "/another.db" })).status).toBe(409);
      expect(v()).toBe("a");
      const done = await (await post("/edit", edit)).json();
      expect([done.committed, v()]).toEqual([true, "b"]);

      const file = done.snapshot;
      expect((await (await fetch(`${at}/api/snapshots`)).json()).snapshots[0]).toMatchObject({ file, before: { sql: done.statements[0] } });
      expect((await (await post("/snapshots/compare", { file })).json()).tables).toEqual([{ name: "e", now: 1, then: 1, removed: 1, returned: 1 }]);
      expect((await roPost("/snapshots/restore", { file })).status).toBe(403);
      expect((await post("/snapshots/restore", { file, db: "/another.db" })).status).toBe(409);
      expect((await post("/snapshots/restore", { file: "../h.sqlite" })).status).toBe(400);
      expect(v()).toBe("b");
      expect((await post("/snapshots/restore", { file, db: path })).status).toBe(200);
      expect(v()).toBe("a");
      expect((await (await post("/run", { sql: "SELECT v FROM e" })).json()).rows).toEqual([["a"]]);   // the server sees it too

      expect((await (await post("/explain", { sql: "SELECT * FROM e" })).json()).steps[0].detail).toBe("SCAN e");
    } finally { ro.stop(true); d.exec("DROP TABLE e"); d.close(); }
  });

  describe("switching mode and opening files", () => {
    const using = async (opts, fn) => {
      const s = start(opts);
      const call = async (route, body) => {
        const r = await fetch(`http://127.0.0.1:${s.port}/api${route}`, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: r.status, ...(await r.json()) };
      };
      try { await fn(call); } finally { s.stop(true); }
    };
    const wipe = { sql: "DELETE FROM t" };

    it("neither exists unless allowed", () => using({ write: false }, async (call) => {
      expect((await call("/mode", { write: true })).status).toBe(404);
      expect((await call("/open", {})).status).toBe(404);
      expect((await call("/run", wipe)).status).toBe(403);
      expect((await call("/run", { sql: "SELECT * FROM t" })).origins).toBeUndefined();
    }));

    it("switches to read/write and back", () => using({ write: false, canSwitch: true }, async (call) => {
      expect((await call("/run", wipe)).status).toBe(403);
      expect((await call("/run", { sql: "SELECT * FROM t" })).origins).toEqual([{ table: "t", column: "id" }]);
      expect((await call("/mode", { write: true, db: "/another.db" })).status).toBe(409);
      expect((await call("/mode", { write: true })).canWrite).toBe(true);
      expect((await call("/run", wipe)).rowsAffected).toBe(rowCount());   // a preview
      expect((await call("/connect", { name: "other.sqlite" })).canWrite).toBe(true);
      expect((await call("/mode", { write: false })).canWrite).toBe(false);
      expect((await call("/run", { ...wipe, commit: true })).status).toBe(403);
    }));

    it("won't promise to edit a file it can't change", () => using({ write: false, canSwitch: true }, async (call) => {
      chmodSync(path, 0o444);
      try {
        const r = await call("/mode", { write: true });
        expect([r.status, r.error]).toEqual([400, "You don't have permission to change h.sqlite."]);
      } finally { chmodSync(path, 0o644); }
      expect((await call("/capabilities")).canWrite).toBe(false);
    }));

    it("opens a file from anywhere, and stays put if it's cancelled or no database", async () => {
      const away = mkdtempSync(join(tmpdir(), "sqlite-wb-away-"));
      const found = join(away, "far.db"), text = join(away, "notes.db");
      const d = new Database(found); d.exec("CREATE TABLE far (id INTEGER PRIMARY KEY)"); d.close();
      writeFileSync(text, "not a database, just some text that is long enough to have a header".repeat(20));
      let pick = null, asked;
      const chooseFile = async (folder) => { asked = folder; return pick; };
      try {
        await using({ chooseFile }, async (call) => {
          const current = async () => (await call("/capabilities")).database.path;
          expect((await call("/open", {})).cancelled).toBe(true);
          expect(asked).toBe(dir);
          pick = text;
          const bad = await call("/open", {});
          expect([bad.status, bad.error]).toEqual([400, expect.stringContaining("Could not open notes.db")]);
          expect(await current()).toBe(path);
          pick = found;
          expect((await call("/open", { path: "/etc/passwd" })).database.path).toBe(found);   // the page has no say
          expect((await call("/tables")).tables.map((t) => t.name)).toEqual(["far"]);
          expect((await call("/databases")).local.map((l) => l.name)).toEqual(["far.db", "notes.db"]);
        });
      } finally { rmSync(away, { recursive: true, force: true }); }
    });
  });

  // Last: it leaves the server on the other database.
  it("won't commit against a database switched from another window", async () => {
    expect((await post("/connect", { name: "other.sqlite" })).status).toBe(200);
    const res = await post("/run", { sql: "DELETE FROM t", commit: true, db: path });
    expect(res.status).toBe(409);
    expect((await (await post("/run", { sql: "SELECT count(*) FROM t" })).json()).rows).toEqual([[2]]);
  });
});
