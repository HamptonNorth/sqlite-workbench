// Opening a database on another machine, with test/fake-ssh.js as the network: the
// real CLI runs at both ends.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectRemote, parseTarget } from "../src/remote/connect.js";

const CLI = join(import.meta.dir, "../bin/cli.js");
const ODD = "it's $(touch pwned) \"db\".sqlite";   // nothing in a name may reach a shell
const FAKE = { SWB_SSH: join(import.meta.dir, "fake-ssh.js") };
let dir, home, log;
const before = {};

const program = (name, script) => { writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${script}\n`); chmodSync(join(dir, "bin", name), 0o755); };
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const code = (promise) => promise.then(() => "connected", (e) => e.code);
// The remote workbench listens on the port its command line names.
const remotePort = () => Number(calls().at(-1).args.at(-1).match(/--port (\d+)/)[1]);
const answers = (port) => fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false);
const gone = async (port) => { for (let i = 0; i < 100 && await answers(port); i++) await Bun.sleep(50); return !(await answers(port)); };

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "swb-remote-"));
  home = join(dir, "home");
  log = join(dir, "log");
  mkdirSync(home);
  mkdirSync(join(dir, "bin"));
  for (const name of ["app.db", ODD]) {
    const d = new Database(join(home, name));
    d.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1), (2)");
    d.close();
  }
  Object.assign(FAKE, { FAKE_SSH_HOME: home, FAKE_SSH_BIN: join(dir, "bin"), FAKE_SSH_LOG: log });
  for (const [k, v] of Object.entries(FAKE)) { before[k] = process.env[k]; process.env[k] = v; }
});
beforeEach(() => {
  rmSync(log, { force: true });
  program("sqlite-workbench", `exec "${process.execPath}" "${CLI}" "$@"`);
});
afterAll(() => {
  for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(dir, { recursive: true, force: true });
});

describe("reading host:/path", () => {
  it("tells another machine from a local file, as scp does", () => {
    expect(parseTarget("nuc:/srv/app.db")).toEqual({ host: "nuc", path: "/srv/app.db" });
    expect(parseTarget("me@nuc:app.db")).toEqual({ host: "me@nuc", path: "app.db" });
    expect(parseTarget("me@[::1]:/a:b.db")).toEqual({ host: "me@::1", path: "/a:b.db" });
    for (const local of ["app.db", "./odd:name.db", "/srv/odd:name.db"]) expect(parseTarget(local)).toBe(null);
    expect(parseTarget("C:\\app.db", { platform: "win32" })).toBe(null);
  });
});

describe("connecting", () => {
  it("opens read-only, wants the secret, and stops the other end on close", async () => {
    const remote = await connectRemote({ host: "nuc", path: "~/app.db" });
    const port = remotePort();
    try {
      const api = (path, init) => fetch(`${remote.origin}/api${path}`, init).then(async (r) => ({ status: r.status, ...(await r.json()) }));
      const run = (sql) => ({ method: "POST", headers: { "content-type": "application/json", ...remote.headers }, body: JSON.stringify({ sql, commit: true }) });
      expect((await api("/tables")).status).toBe(401);
      expect(await api("/capabilities", { headers: remote.headers })).toMatchObject({ canWrite: false, canSwitch: true, canOpen: false, database: { path: join(home, "app.db") } });
      expect((await api("/run", run("SELECT id FROM t"))).rows).toEqual([[1], [2]]);
      expect((await api("/run", run("DELETE FROM t"))).status).toBe(403);
      const secret = remote.pageUrl.split("#token=")[1];
      expect(JSON.stringify(calls())).not.toContain(secret);
    } finally { await remote.close(); }
    await remote.close();                    // twice is fine
    expect(await remote.closed).toBe(null);
    expect(await gone(port)).toBe(true);
  }, 20_000);

  it("writes to the real file with write, whatever its name", async () => {
    const remote = await connectRemote({ host: "nuc", path: ODD, write: true, dataDir: "~/", options: ["--query-timeout=5"] });
    try {
      const r = await fetch(`${remote.origin}/api/run`, { method: "POST", headers: { "content-type": "application/json", ...remote.headers }, body: JSON.stringify({ sql: "INSERT INTO t VALUES (3)", commit: true }) });
      expect((await r.json()).committed).toBe(true);
    } finally { await remote.close(); }
    const d = new Database(join(home, ODD), { readonly: true });
    expect(d.query("SELECT count(*) AS n FROM t").get().n).toBe(3);
    d.close();
    expect(existsSync(join(home, "pwned"))).toBe(false);
  }, 20_000);

  it("never lets ssh ask for anything, nor take the host for an option", async () => {
    expect(await code(connectRemote({ host: "denied", path: "/x" }))).toBe("sign-in");
    const { args } = calls()[0];
    expect(args).toContain("BatchMode=yes");
    expect(args.slice(-3, -1)).toEqual(["--", "denied"]);
    expect(await code(connectRemote({ host: "-oProxyCommand=x", path: "/x" }))).toBe("bad-target");
    expect(calls().length).toBe(1);
  });

  it("says what went wrong", async () => {
    expect(await code(connectRemote({ host: "stranger", path: "/x" }))).toBe("host-key");
    expect(await code(connectRemote({ host: "nowhere", path: "/x" }))).toBe("unreachable");
    expect(await code(connectRemote({ host: "nuc", path: "/no/such.db" }))).toBe("database");
    writeFileSync(join(home, "notes.db"), "not a database, but long enough to look like one ".repeat(30));
    expect(await code(connectRemote({ host: "nuc", path: "notes.db" }))).toBe("database");
    expect(await code(connectRemote({ host: "no-tunnel", path: "app.db" }))).toBe("tunnel");
    expect(await code(connectRemote({ host: "nuc", path: "app.db", bin: "~/nope" }))).toBe("not-installed");
    expect(await code(connectRemote({ host: "nuc", path: "app.db", ssh: "x", timeoutMs: 1 }))).toBe("timeout");
    program("sqlite-workbench", `echo "Unknown option '--tunnel'. To specify a positional argument" >&2; exit 1`);
    expect(await code(connectRemote({ host: "nuc", path: "app.db" }))).toBe("too-old");
    rmSync(join(dir, "bin/sqlite-workbench"));
    expect(await code(connectRemote({ host: "nuc", path: "app.db" }))).toBe("not-installed");
  }, 30_000);

  it("gives up on a silent host, or when told to", async () => {
    expect(await code(connectRemote({ host: "silent", path: "/x", timeoutMs: 300 }))).toBe("timeout");
    expect(await code(connectRemote({ host: "silent", path: "/x", signal: AbortSignal.timeout(300) }))).toBe("cancelled");
  }, 20_000);

  it("tries another port when one is taken", async () => {
    program("sqlite-workbench", `[ -e "${dir}/tried" ] || { touch "${dir}/tried"; echo "Failed to start server. Is port 20000 in use?" >&2; exit 1; }
exec "${process.execPath}" "${CLI}" "$@"`);
    const remote = await connectRemote({ host: "nuc", path: "app.db" });
    await remote.close();
    expect(calls().length).toBe(2);
  }, 20_000);

  it("reports a dropped link, and the other end stops by itself", async () => {
    const remote = await connectRemote({ host: "nuc", path: "app.db" });
    const port = remotePort();
    process.kill(calls().at(-1).pid, "SIGKILL");
    expect((await remote.closed).code).toBe("dropped");
    expect(await gone(port)).toBe(true);
  }, 20_000);
});

describe("sqlite-workbench host:/path", () => {
  const start = (args, env = {}) => Bun.spawn([process.execPath, CLI, ...args], { env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });

  for (const signal of ["SIGINT", "SIGKILL"]) {
    it(`opens the page, and ${signal} leaves nothing running`, async () => {
      program("xdg-open", `printf %s "$1" > "${dir}/opened"`);
      rmSync(join(dir, "opened"), { force: true });
      writeFileSync(join(dir, "projects.json"), JSON.stringify({ colours: { nuc: "#c00" } }));
      const cli = start(["me@nuc:app.db"], { SWB_PROJECTS: join(dir, "projects.json"), DISPLAY: ":none", PATH: `${join(dir, "bin")}:${process.env.PATH}` });
      let text = "";
      for await (const chunk of cli.stdout) { text += new TextDecoder().decode(chunk); if (text.includes("Ctrl+C")) break; }
      const address = text.match(/Open +(\S+)/)[1];
      const link = new URLSearchParams(new URL(address).hash.slice(1));
      expect([link.get("server"), link.get("colour")]).toEqual(["nuc", "#c00"]);
      if (process.platform === "linux") {
        while (!existsSync(join(dir, "opened"))) await Bun.sleep(20);
        const opened = readFileSync(join(dir, "opened"), "utf8");
        expect(opened).not.toContain(link.get("token"));
        expect((await fetch(opened, { redirect: "manual" })).headers.get("location")).toBe(address);
        expect(await fetch(opened).then(() => true, () => false)).toBe(false);   // good for one visit
      }
      const port = remotePort();
      cli.kill(signal);
      await cli.exited;
      if (signal === "SIGINT") expect(cli.exitCode).toBe(0);
      expect(await gone(port)).toBe(true);
      expect(await gone(Number(new URL(address).port))).toBe(true);
    }, 20_000);
  }

  it("explains a failure, and refuses options that make no sense", async () => {
    const said = async (...args) => { const p = start(args); const t = await new Response(p.stderr).text(); return [await p.exited, t]; };
    expect(await said("denied:/x")).toEqual([1, expect.stringContaining("refused the sign-in")]);
    expect(await said("nuc:/x", "--host", "0.0.0.0")).toEqual([1, expect.stringContaining("--host can't be used")]);
    expect(await said("nuc:")).toEqual([1, expect.stringContaining("no path given")]);
    expect(await said("./x.db", "--no-open")).toEqual([1, expect.stringContaining("another machine")]);
  }, 20_000);
});
