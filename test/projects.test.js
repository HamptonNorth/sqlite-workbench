// Projects on this computer: opened by name, from a link or the page, and the lock
// that keeps one read-only however it is opened.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/server/sqlite.js";
import { openSidecar } from "../src/server/sidecar.js";
import { startServer } from "../src/server/server.js";
import { loadProjects, projectAt, projectDb, projectInLink, whyLocked } from "../src/server/registry.js";

const CLI = join(import.meta.dir, "../bin/cli.js");
let dir, locked, free, server, before;

const registry = (content) => writeFileSync(process.env.SWB_PROJECTS, typeof content === "string" ? content : JSON.stringify(content));
const seed = (path, rows = 1) => {
  const d = new Database(path);
  d.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY)");
  for (let i = 0; i < rows; i++) d.exec("INSERT INTO t DEFAULT VALUES");
  d.close();
};
function start(path, opts) {
  const makeConnection = (dbPath, { write = false } = {}) => {
    const sqlite = openSqlite({ dbPath, write }), sidecar = openSidecar(dbPath);
    return { dbPath, sqlite, sidecar, close() { sqlite.close(); sidecar.close(); } };
  };
  return startServer({ connection: makeConnection(path), makeConnection, dataDir: join(path, ".."),
    host: "127.0.0.1", port: 0, canSwitch: true, connectRemote: () => { throw new Error("not over SSH"); }, ...opts });
}
const api = async (route, body) => {
  const res = await fetch(`http://127.0.0.1:${server.port}/api${route}`, body === undefined ? {}
    : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, ...(await res.json()) };
};

beforeAll(() => { before = process.env.SWB_PROJECTS; });
afterAll(() => { if (before === undefined) delete process.env.SWB_PROJECTS; else process.env.SWB_PROJECTS = before; });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "swb-projects-"));
  mkdirSync(join(dir, "money"));
  locked = join(dir, "money", "locked.db");
  free = join(dir, "free.db");
  seed(locked); seed(free);
  process.env.SWB_PROJECTS = join(dir, "projects.json");
  registry({ projects: {
    money: { db: locked, readOnly: true }, "my shop": { db: "free.db" }, gone: { db: "/no/such.db" }, far: { host: "nuc", remoteDb: "/a.db" } } });
  server = start(free);
});
afterEach(() => { server.stop(true); rmSync(dir, { recursive: true, force: true }); });

describe("the registry", () => {
  it("finds a local project's file, and the project of a file", () => {
    expect(projectDb("money")).toBe(locked);
    expect(projectDb("my shop")).toBe(free);                 // relative to projects.json
    for (const name of ["far", "nobody", "//"]) expect(projectDb(name)).toBeNull();
    registry({ projects: { home: { db: "~/x.db" } } });
    expect(projectDb("home")).toBe(join(process.env.HOME, "x.db"));
    expect(projectAt(locked)).toBeNull();
    expect(loadProjects()).toMatchObject([{ name: "home", local: true }]);
  });

  it("locks the file itself, however its path is written", () => {
    const link = join(dir, "link.db");
    symlinkSync(locked, link);
    for (const path of [locked, link, join(dir, "money/../money/locked.db")]) expect(whyLocked(path)).toContain('"money" is set to read-only');
    expect(whyLocked(free)).toBeNull();
    registry({ projects: { money: { db: locked, readOnly: "true" } } });   // a likely slip
    expect(whyLocked(locked)).not.toBeNull();
    registry({ projects: { money: { db: locked, readOnly: false } } });
    expect(whyLocked(locked)).toBeNull();
  });

  it("allows no changes while a mistake in it may be hiding a lock", () => {
    registry('{ "projects": { "money": { "readOnly": true, } }');
    expect(whyLocked(free)).toContain("Editing is off until this is fixed");
  });

  it("takes nothing but a name from a link", () => {
    expect(projectInLink("sqlite-workbench://money")).toBe("money");
    expect(projectInLink("sqlite-workbench://my%20shop/")).toBe("my shop");   // browsers add the slash
    expect(projectInLink("SQLITE-WORKBENCH:money")).toBe("money");
    expect(projectInLink("sqlite-workbench://%zz")).toBe("%zz");
    for (const text of [free, "nuc:/srv/app.db", "sqlite-workbench.db"]) expect(projectInLink(text)).toBeNull();
  });
});

describe("the page", () => {
  it("opens a local project by name, read-only even after editing another", async () => {
    expect((await api("/databases")).projects.map((p) => [p.name, p.local])).toEqual([["money", true], ["my shop", true], ["gone", true], ["far", false]]);
    expect((await api("/mode", { write: true })).canWrite).toBe(true);
    expect((await api("/remote/connect", { name: "money" })).database.path).toBe(locked);
    expect((await api("/databases")).project).toBe("money");
    expect(await api("/capabilities")).toMatchObject({ canWrite: false, canSwitch: false, locked: expect.stringContaining('"money"') });
    expect((await api("/remote/connect", { name: "my shop" })).status).toBe(200);
    expect(await api("/capabilities")).toMatchObject({ canWrite: false, canSwitch: true, locked: null });
  });

  it("can't change a locked database, whatever it asks", async () => {
    await api("/remote/connect", { name: "money" });
    expect(await api("/mode", { write: true })).toMatchObject({ status: 403, code: "locked" });
    expect((await api("/run", { sql: "DELETE FROM t", commit: true })).status).toBe(403);
    expect((await api("/edit", { table: "t", key: ["id"], deletes: [{ key: [1] }], commit: true })).status).toBe(403);
    expect((await api("/run", { sql: "SELECT count(*) FROM t" })).rows).toEqual([[1]]);
  });

  it("drops editing when it switches to a locked database another way", async () => {
    server.stop(true);
    seed(join(dir, "money", "other.db"));
    server = start(join(dir, "money", "other.db"));
    await api("/mode", { write: true });
    expect(await api("/connect", { name: "locked.db" })).toMatchObject({ status: 200, canWrite: false });
  });

  it("says so when the file isn't there, and stays where it was", async () => {
    expect(await api("/remote/connect", { name: "gone" })).toMatchObject({ status: 404, error: expect.stringContaining("/no/such.db") });
    expect((await api("/capabilities")).database.path).toBe(free);
  });

  it("offers none of them to people on other computers", async () => {
    server.stop(true);
    server = start(free, { connectRemote: undefined });
    expect((await api("/databases")).projects.map((p) => p.name)).toEqual(["far"]);
    expect((await api("/remote/connect", { name: "money" })).status).toBe(404);
  });

  it("shows the new file when an app puts another in its place", async () => {
    const rows = async () => (await api("/tables")).tables.find((t) => t.name === "t").rows;
    expect(await rows()).toBe(1);
    const restored = join(dir, "restored.db");
    seed(restored, 5);
    renameSync(restored, free);
    expect(await rows()).toBe(5);
  });
});

describe("the command line", () => {
  const run = async (...args) => {
    const p = Bun.spawn([process.execPath, CLI, ...args, "--port", "18986"], { env: { ...process.env, SSH_CONNECTION: "" }, stdout: "pipe", stderr: "pipe" });
    let out = "";
    for await (const chunk of p.stdout) {
      out += new TextDecoder().decode(chunk);
      if (out.includes("Press Ctrl+C")) { p.kill(); break; }
    }
    const err = await new Response(p.stderr).text();
    await p.exited;
    return out + err;
  };

  it("opens a project by name, by link, and a file by address", async () => {
    expect(await run("--project", "money")).toContain(locked);
    expect(await run("sqlite-workbench://my%20shop")).toContain(free);
    expect(await run(`file://${free}`)).toContain(free);
  });

  it("explains what it can't open", async () => {
    expect(await run("sqlite-workbench://nobody")).toContain('there is no project "nobody" in projects.json. Projects on this computer: money, my shop, gone');
    expect(await run("sqlite-workbench://far")).toContain('"far" is on another computer');
    expect(await run("sqlite-workbench:///etc/passwd")).toContain("there is no project");
    expect(await run("sqlite-workbench://nuc:/srv/app.db")).toContain("there is no project");
    expect(await run("--project", "money", free)).toContain("not both");
  });

  it("won't start editing a locked database", async () => {
    for (const option of ["--write", "--set-wal", "--snippets-in-db"]) {
      expect(await run(locked, option)).toContain(`${option} can't be used: "money" is set to read-only`);
    }
  });
});
