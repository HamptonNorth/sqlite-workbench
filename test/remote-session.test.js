// Opening a remote project from the page: the page talks to one workbench, which
// passes its requests on to another. The SSH connection itself is faked here.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/server/sqlite.js";
import { openSidecar } from "../src/server/sidecar.js";
import { startServer } from "../src/server/server.js";
import { TOKEN_HEADER } from "../src/server/guard.js";
import { registryProblem } from "../src/server/registry.js";
import { VERSION } from "../src/server/version.js";

const SECRET = "only-for-the-server";
let dir, localDb, remoteDb, far, near, links, connect, projectsBefore;

function start(dbPath, opts) {
  const makeConnection = (dbPath, { write = false } = {}) => {
    const sqlite = openSqlite({ dbPath, write }), sidecar = openSidecar(dbPath);
    return { dbPath, sqlite, sidecar, close() { sqlite.close(); sidecar.close(); } };
  };
  return startServer({ connection: makeConnection(dbPath), makeConnection, dataDir: join(dbPath, ".."),
    host: "127.0.0.1", port: 0, canSwitch: true, ...opts });
}

// What connectRemote() resolves to, with a way to cut the connection.
function fakeLink(server = far, over = {}) {
  let settle;
  const link = {
    origin: `http://127.0.0.1:${server.port}`, headers: { [TOKEN_HEADER]: SECRET }, version: VERSION, closes: 0,
    closed: new Promise((resolve) => { settle = resolve; }),
    async close() { link.closes++; settle(null); },
    drop() { settle(new Error("The connection dropped.")); },
    ...over,
  };
  links.push(link);
  return link;
}

const api = async (route, body, server = near) => {
  const res = await fetch(`http://127.0.0.1:${server.port}/api${route}`, body === undefined ? {}
    : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, headers: res.headers, ...(await res.json()) };
};
const names = (file) => {
  const d = new Database(file, { readonly: true });
  try { return d.query("SELECT name FROM t ORDER BY id").all().map((r) => r.name); } finally { d.close(); }
};
const open = (name = "nuc") => api("/remote/connect", { name });

beforeAll(() => { projectsBefore = process.env.SWB_PROJECTS; });
afterAll(() => {
  if (projectsBefore === undefined) delete process.env.SWB_PROJECTS; else process.env.SWB_PROJECTS = projectsBefore;
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sqlite-wb-far-"));
  for (const side of ["near", "far"]) mkdirSync(join(dir, side));
  localDb = join(dir, "near", "local.db");
  remoteDb = join(dir, "far", "app.db");
  for (const [file, name] of [[localDb, "local row"], [remoteDb, "remote row"]]) {
    const d = new Database(file);
    d.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)");
    d.query("INSERT INTO t (name) VALUES (?)").run(name);
    d.close();
  }
  process.env.SWB_PROJECTS = join(dir, "projects.json");
  writeFileSync(process.env.SWB_PROJECTS, JSON.stringify({ projects: {
    nuc: { host: "me@nuc.example", remoteDb }, vps: { host: "vps.example", remoteDb }, bare: { host: "bare.example" } } }));
  links = [];
  connect = async () => fakeLink();
  far = start(remoteDb, { token: SECRET });
  near = start(localDb, { connectRemote: (target) => connect(target) });
});
afterEach(async () => {
  await near.closeRemote();
  near.stop(true); far.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

describe("opening a project", () => {
  it("says which computer it is on, with the colour set for that in the registry", async () => {
    connect = async () => fakeLink();
    const place = async (server) => (await api("/capabilities", undefined, server)).place;
    expect(await place()).toEqual({ name: hostname(), remote: false, colour: null });
    await open();
    expect(await place()).toEqual({ name: "nuc.example", remote: true, colour: null });
    const registry = JSON.parse(readFileSync(process.env.SWB_PROJECTS, "utf8"));
    writeFileSync(process.env.SWB_PROJECTS, JSON.stringify({ ...registry, colours: { local: "green", "nuc.example": "orange", "vps.example": 7 } }));
    expect((await place()).colour).toBe("orange");             // no restart
    await open("vps");
    expect(await place()).toEqual({ name: "vps.example", remote: true, colour: null });
    await api("/remote/disconnect", {});
    expect((await place()).colour).toBe("green");
    const shell = start(localDb, { overSsh: true });           // someone else's tunnel to it
    try { expect(await place(shell)).toEqual({ name: hostname(), remote: true, colour: null }); }
    finally { shell.stop(true); }
  });

  it("says why, when the registry has a mistake in it", async () => {
    const file = process.env.SWB_PROJECTS;
    const problem = async (text) => { writeFileSync(file, text); return (await api("/databases")).projectsProblem; };
    expect((await api("/databases")).projectsProblem).toBeNull();
    for (const [text, why] of [['{ "projects": {} } // mine', "isn't valid JSON"], ["[]", "isn't a JSON object"], ["null", "isn't a JSON object"], ['{ "projects": [] }', '"projects" in it'],
      ['{ "colours": "red" }', '"colours" in it']]) {
      expect(await problem(text)).toContain(why);
    }
    expect(await problem("{")).toContain(file);
    expect((await api("/databases")).projects).toEqual([]);
    expect(await problem("{}")).toBeNull();                  // no restart
    rmSync(file);
    expect((await api("/databases")).projectsProblem).toContain("no such file");
    delete process.env.SWB_PROJECTS;
    expect(registryProblem(dir)).toBeNull();                 // having none is fine
  });

  it("documents registries that work as they are", () => {
    const root = join(import.meta.dir, "..");
    const examples = [...readFileSync(join(root, "docs/OPERATIONS.md"), "utf8").matchAll(/```jsonc?\n([^]*?)```/g)].map((m) => m[1]);
    expect(examples.length).toBe(2);
    for (const text of [...examples, readFileSync(join(root, "projects.example.json"), "utf8")]) {
      writeFileSync(process.env.SWB_PROJECTS, text);
      expect(registryProblem()).toBeNull();
    }
  });

  it("shows the remote database, read-only, and commits an edit to it", async () => {
    const asked = [];
    connect = async ({ host, path }) => { asked.push([host, path]); return fakeLink(); };
    expect((await open()).database.name).toBe("nuc.example: app.db");
    expect(asked).toEqual([["me@nuc.example", remoteDb]]);

    const caps = await api("/capabilities");
    expect(caps).toMatchObject({ canWrite: false, canSwitch: true, remote: { project: "nuc", server: "nuc.example", lost: null } });
    expect(await api("/databases")).toMatchObject({ project: "nuc", canConnect: true, local: [{ name: "local.db" }] });
    const db = caps.database.path;
    expect((await api("/run", { sql: "SELECT name FROM t", db })).rows[0]).toEqual(["remote row"]);

    expect((await api("/mode", { write: true, db })).canWrite).toBe(true);
    const change = { sql: "UPDATE t SET name = 'changed'", db };
    await api("/run", change);
    expect(names(remoteDb)).toEqual(["remote row"]);          // only a preview
    expect((await api("/run", { ...change, commit: true })).committed).toBe(true);
    expect(names(remoteDb)).toEqual(["changed"]);
    expect(names(localDb)).toEqual(["local row"]);
  });

  it("starts read-only even after editing a local database", async () => {
    await api("/mode", { write: true, db: localDb });
    await open();
    expect((await api("/capabilities")).canWrite).toBe(false);
  });

  it("never tells the page the secret", async () => {
    await open();
    for (const route of ["/capabilities", "/databases", "/about", "/remote/status"]) {
      const reply = await api(route);
      expect(JSON.stringify([reply, [...reply.headers]])).not.toContain(SECRET);
    }
  });

  it("doesn't run an edit meant for the same path on another server, or for the local database", async () => {
    await open("nuc");
    const { path } = (await api("/capabilities")).database;
    await api("/mode", { write: true, db: path });            // the far one is shared by both names here
    await open("vps");
    for (const db of [path, localDb, remoteDb]) {
      expect(await api("/run", { sql: "DELETE FROM t", commit: true, db })).toMatchObject({ status: 409, code: "db_changed" });
    }
    await api("/remote/disconnect", {});
    expect((await api("/run", { sql: "DELETE FROM t", commit: true, db: path })).status).toBe(409);
    expect(names(remoteDb)).toEqual(["remote row"]);
    expect(names(localDb)).toEqual(["local row"]);
    expect(links.map((l) => l.closes)).toEqual([1, 1]);
  });

  it("only opens what is in the registry, and only when allowed to", async () => {
    connect = () => { throw new Error("must not be called"); };
    expect((await open("elsewhere")).status).toBe(404);
    expect((await open("bare")).error).toContain("remoteDb");
    const shared = start(localDb, {});
    try {
      expect((await api("/remote/connect", { name: "nuc" }, shared)).status).toBe(404);
      expect((await api("/databases", undefined, shared)).canConnect).toBe(false);
    } finally { shared.stop(true); }
  });
});

describe("when it goes wrong", () => {
  it("says why it could not connect, and keeps the local database open", async () => {
    connect = async () => { throw Object.assign(new Error("nuc.example refused your key."), { code: "sign-in" }); };
    expect(await open()).toMatchObject({ status: 502, code: "sign-in", error: "nuc.example refused your key." });
    expect((await api("/capabilities")).database.path).toBe(localDb);
    expect((await api("/run", { sql: "SELECT name FROM t", db: localDb })).rows[0]).toEqual(["local row"]);
  });

  it("refuses another version of the workbench, and hangs up", async () => {
    connect = async () => fakeLink(far, { version: "0.0.1" });
    expect((await open()).error).toContain("0.0.1");
    expect(links[0].closes).toBe(1);
  });

  it("can be cancelled, even if the connection comes up just after", async () => {
    let arrive;
    connect = () => new Promise((resolve) => { arrive = () => resolve(fakeLink()); });
    const opening = open();
    while (!arrive) await Bun.sleep(1);
    expect((await open("vps")).status).toBe(409);             // one at a time
    await api("/remote/cancel", {});
    arrive();
    expect((await opening).cancelled).toBe(true);
    expect(links[0].closes).toBe(1);
    expect((await api("/capabilities")).database.path).toBe(localDb);
  });

  it("notices a dropped connection, sends nothing more, and can reconnect", async () => {
    await open();
    const db = (await api("/capabilities")).database.path;
    links[0].drop();
    await Bun.sleep(1);
    expect((await api("/remote/status")).lost).toContain("dropped");
    expect(await api("/run", { sql: "SELECT 1", db })).toMatchObject({ status: 502, code: "remote_lost" });
    expect(await api("/capabilities")).toMatchObject({ canWrite: false, database: { path: db }, remote: { project: "nuc" } });
    expect((await open()).database.path).toBe(db);
    expect((await api("/run", { sql: "SELECT name FROM t", db })).rows).toHaveLength(1);
  });

  it("doesn't claim to know what became of a change it was saving", async () => {
    // A server that takes the change and never answers.
    const stuck = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (req.url.endsWith("/capabilities")
      ? Response.json({ canWrite: true, database: { name: "app.db", path: remoteDb } }) : new Promise(() => {})) });
    try {
      connect = async () => fakeLink(stuck);
      await open();
      const db = (await api("/capabilities")).database.path;
      const saving = api("/run", { sql: "DELETE FROM t", commit: true, db }), reading = api("/run", { sql: "SELECT 1", db });
      await Bun.sleep(30);
      links[0].drop();
      expect((await saving).error).toContain("may or may not have been saved");
      expect((await reading).error).not.toContain("saved");
    } finally { stuck.stop(true); }
  });
});

describe("disconnecting", () => {
  it("goes back to the local database that was open", async () => {
    await open();
    expect((await api("/remote/disconnect", {})).database.path).toBe(localDb);
    expect(links[0].closes).toBe(1);
    expect((await api("/databases")).project).toBeNull();
  });

  it("happens when another database is opened", async () => {
    await open();
    expect((await api("/connect", { name: "local.db" })).database.path).toBe(localDb);
    expect(links[0].closes).toBe(1);
  });

  it("lets a change being saved finish first", async () => {
    let answer;
    const slow = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (req.url.endsWith("/capabilities")
      ? Response.json({ canWrite: true, database: { name: "app.db", path: remoteDb } })
      : new Promise((resolve) => { answer = () => resolve(Response.json({ committed: true })); })) });
    try {
      connect = async () => fakeLink(slow);
      await open();
      const db = (await api("/capabilities")).database.path;
      const saving = api("/run", { sql: "DELETE FROM t", commit: true, db });
      while (!answer) await Bun.sleep(1);
      const leaving = api("/remote/disconnect", {});
      await Bun.sleep(30);
      expect(links[0].closes).toBe(0);
      answer();
      expect((await saving).committed).toBe(true);
      await leaving;
      expect(links[0].closes).toBe(1);
    } finally { slow.stop(true); }
  });
});

it("doesn't send the secret through a proxy", async () => {
  const seen = [];
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) { seen.push(req.headers.get(TOKEN_HEADER)); return new Response("no"); } });
  const script = `import { openSession } from ${JSON.stringify(join(import.meta.dir, "../src/server/remote-session.js"))};
    const s = await openSession({ name: "nuc", host: "nuc", remoteDb: "/x" }, { origin: "http://127.0.0.1:${far.port}",
      headers: { "${TOKEN_HEADER}": "${SECRET}" }, version: "${VERSION}", closed: new Promise(() => {}), close: async () => {} });
    console.log((await s.forward("GET", "/tables", undefined, new AbortController().signal)).status); process.exit();`;
  const env = { ...process.env };
  for (const name of ["NO_PROXY", "no_proxy"]) delete env[name];
  for (const name of ["HTTP_PROXY", "http_proxy"]) env[name] = `http://127.0.0.1:${proxy.port}`;
  try {
    const child = Bun.spawn([process.execPath, "-e", script], { env, stdout: "pipe", stderr: "inherit" });
    expect((await new Response(child.stdout).text()).trim()).toBe("200");
    expect(seen).toEqual([]);
  } finally { proxy.stop(true); }
});

// The real thing at both ends, with fake-ssh.js as the network.
describe("from the menu to the server", () => {
  const CLI = join(import.meta.dir, "../bin/cli.js");
  let child, at, log;
  const call = (route, body) => api(route, body, { port: at });
  const farPort = () => Number(JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)).args.at(-1).match(/--port (\d+)/)[1]);
  const answers = (port) => fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false);
  const gone = async (port) => { for (let i = 0; i < 100 && await answers(port); i++) await Bun.sleep(50); return !(await answers(port)); };

  beforeEach(async () => {
    mkdirSync(join(dir, "bin"));
    log = join(dir, "log");
    writeFileSync(join(dir, "bin/sqlite-workbench"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
    writeFileSync(process.env.SWB_PROJECTS, JSON.stringify({ projects: {
      nuc: { host: "nuc", remoteDb }, denied: { host: "denied", remoteDb }, missing: { host: "nuc", remoteDb: "/no/such.db" } } }));
    const env = { ...process.env, SWB_SSH: join(import.meta.dir, "fake-ssh.js"), FAKE_SSH_HOME: join(dir, "far"), FAKE_SSH_BIN: join(dir, "bin"), FAKE_SSH_LOG: log };
    delete env.SSH_CONNECTION;
    child = Bun.spawn([process.execPath, CLI, localDb, "--port", String(20_000 + Math.floor(Math.random() * 12_000))], { env, stdout: "pipe", stderr: "inherit" });
    let banner = "";
    for await (const chunk of child.stdout) {
      banner += new TextDecoder().decode(chunk);
      if (at = Number(banner.match(/Open +http:\/\/127\.0\.0\.1:(\d+)/)?.[1])) break;
    }
  });
  afterEach(async () => { child.kill("SIGINT"); await child.exited; });

  it("opens, edits and leaves a project", async () => {
    const { database } = await call("/remote/connect", { name: "nuc" });
    expect(database).toEqual({ name: "nuc: app.db", path: `nuc:${remoteDb}` });
    const db = database.path, port = farPort();
    expect((await call("/run", { sql: "SELECT name FROM t", db })).rows).toEqual([["remote row"]]);
    await call("/mode", { write: true, db });
    expect((await call("/run", { sql: "UPDATE t SET name = 'changed'", commit: true, db })).committed).toBe(true);
    expect(names(remoteDb)).toEqual(["changed"]);
    expect((await call("/remote/disconnect", {})).database.path).toBe(localDb);
    expect(await gone(port)).toBe(true);
    expect(names(localDb)).toEqual(["local row"]);
  }, 20_000);

  it("explains a failure", async () => {
    expect(await call("/remote/connect", { name: "denied" })).toMatchObject({ code: "sign-in", status: 502 });
    expect(await call("/remote/connect", { name: "missing" })).toMatchObject({ code: "database", status: 502 });
    expect((await call("/capabilities")).database.path).toBe(localDb);
  }, 20_000);

  it("notices when ssh dies, and stops the server's end when stopped itself", async () => {
    await call("/remote/connect", { name: "nuc" });
    process.kill(JSON.parse(readFileSync(log, "utf8").trim()).pid, "SIGKILL");
    for (let i = 0; i < 100 && !(await call("/remote/status")).lost; i++) await Bun.sleep(20);
    expect((await call("/remote/status")).lost).toContain("was lost");
    expect((await call("/remote/connect", { name: "nuc" })).ok).toBe(true);
    const port = farPort();
    child.kill("SIGINT");
    await child.exited;
    expect(await gone(port)).toBe(true);
  }, 20_000);
});
