// The compiled app, built and used as a user would: things that work from source
// can break inside one executable (files on disk, child processes, trimmed APIs).

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowClosed } from "../src/app/window.js";

const ROOT = join(import.meta.dir, "..");
const APP = join(ROOT, "dist/sqlite-workbench");

describe.skipIf(process.platform !== "linux")("compiled app", () => {
  let dir, db, env;
  const running = [];

  // Starts the app and waits for the address it prints.
  async function start(args, extra = {}) {
    const app = Bun.spawn([APP, ...args], { cwd: dir, env: { ...env, ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    running.push(app);
    let text = "";
    for await (const chunk of app.stdout) {
      text += new TextDecoder().decode(chunk);
      const url = text.match(/Open +(http:\S+)/)?.[1];
      if (url) return { app, url, api: caller(url) };
    }
    throw new Error(`did not start: ${text}${await new Response(app.stderr).text()}`);
  }
  const caller = (url) => async (path, body) => {
    const r = await fetch(`${url}/api${path}`, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };

  beforeAll(() => {
    const built = Bun.spawnSync([process.execPath, "scripts/build.js"], { cwd: ROOT, stderr: "pipe", stdout: "pipe" });
    if (built.exitCode !== 0) throw new Error(built.stderr.toString());
    dir = mkdtempSync(join(tmpdir(), "swb-compiled-"));
    db = join(dir, "app.db");
    const d = new Database(db);
    d.run("PRAGMA journal_mode = WAL");
    d.run("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)");
    d.run("INSERT INTO t VALUES (1, 'one'), (2, 'two')");
    d.close();
    // No Bun on the PATH, and settings of its own.
    env = { HOME: dir, PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: join(dir, "config"), XDG_DATA_HOME: join(dir, "data"), XDG_DATA_DIRS: join(dir, "none") };
  });
  afterAll(() => {
    for (const app of running) app.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  test("serves the page with its script", async () => {
    const { url } = await start([db, "--port", "18981"]);
    const page = await fetch(`${url}/`);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain("<sqlite-workbench");
    const script = await fetch(`${url}/workbench.js`);
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect((await script.text()).length).toBeGreaterThan(100_000);
  });

  test("knows its version, build date and commit", async () => {
    const { version } = await Bun.file(join(ROOT, "package.json")).json();
    const today = new Date().toISOString().slice(0, 10);
    expect(Bun.spawnSync([APP, "--version"], { env }).stdout.toString()).toStartWith(`sqlite-workbench ${version} (built ${today}, `);
    const { api } = await start([db, "--port", "18985", "--history"]);
    const about = await api("/about"), details = Object.fromEntries(about.details);
    expect(about).toMatchObject({ version, built: expect.stringContaining(today), commit: expect.stringMatching(/^([0-9a-f]{7,}\+?|unknown)$/) });
    expect(details).toMatchObject({ "Running as": "compiled app, in a browser", Program: APP, Options: "--port --history", Database: db, Mode: "read-only", "Journal mode": "wal" });
    expect(details.SQLite).toMatch(/^3\./);
  });

  test("read-only: reads, exports and explains, and refuses a write", async () => {
    const { api } = await start([db, "--port", "18982", "--query-timeout", "1"]);
    expect((await api("/run", { sql: "SELECT * FROM t" })).rows).toEqual([[1, "one"], [2, "two"]]);
    expect((await api("/export", { sql: "SELECT * FROM t", format: "csv" })).text).toContain("two");
    expect((await api("/explain", { sql: "SELECT * FROM t" })).status).toBe(200);
    expect((await api("/run", { sql: "DELETE FROM t", commit: true })).status).toBe(403);
    const slow = await api("/run", { sql: "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n" });
    expect(slow.code).toBe("timeout");
  });

  test("--write: previews, commits with a snapshot, and restores it", async () => {
    const { api } = await start([db, "--port", "18983", "--write"]);
    const names = async () => (await api("/run", { sql: "SELECT name FROM t ORDER BY id" })).rows.flat();
    const sql = "UPDATE t SET name = 'changed' WHERE id = 1";
    expect((await api("/run", { sql })).committed).toBe(false);
    expect(await names()).toEqual(["one", "two"]);
    expect((await api("/run", { sql, commit: true })).committed).toBe(true);
    expect(await names()).toEqual(["changed", "two"]);
    const { snapshots } = await api("/snapshots");
    expect((await api("/snapshots/restore", { file: snapshots[0].file })).status).toBe(200);
    expect(await names()).toEqual(["one", "two"]);
  });

  test("--app opens a window, stays while it is open, and stops when it closes", async () => {
    // A stand-in for the browser that notes how it was called, then exits at once,
    // as a browser does when another workbench window already has it running.
    const browser = join(dir, "brave-origin");
    writeFileSync(browser, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\n`);
    chmodSync(browser, 0o755);
    const { app, url } = await start(["--app", db], { SWB_BROWSER: browser });
    while (!existsSync(join(dir, "args"))) await Bun.sleep(20);
    const args = readFileSync(join(dir, "args"), "utf8").split("\n");
    expect(args[0]).toBe(`--app=${url}/sqlite-workbench`);
    expect(await (await fetch(`${url}/sqlite-workbench`)).text()).toContain("<sqlite-workbench");

    const page = new WebSocket(`${url.replace("http", "ws")}/api/window`, { headers: { origin: url } });
    await new Promise((ok, fail) => { page.onopen = ok; page.onerror = fail; });
    await Bun.sleep(300);
    expect(app.exitCode).toBe(null);
    page.close();
    expect(await app.exited).toBe(0);
  }, 15_000);

  test("--app without a database asks for one, and stops if that is cancelled", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const dialog = (script) => { writeFileSync(join(bin, "zenity"), `#!/bin/sh\n${script}\n`); chmodSync(join(bin, "zenity"), 0o755); };
    const extra = { SSH_CONNECTION: "", PATH: `${bin}:/bin`, XDG_CURRENT_DESKTOP: "GNOME", SWB_BROWSER: "/bin/true" };
    const forget = () => rmSync(join(dir, "config/sqlite-workbench/last-database"), { force: true });
    dialog("exit 1");
    forget();
    const cancelled = Bun.spawn([APP, "--app"], { env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
    expect(await cancelled.exited).toBe(0);
    expect(await new Response(cancelled.stderr).text()).toBe("");
    dialog(`echo "${db}"`);
    const { api } = await start(["--app"], extra);
    expect((await api("/capabilities")).database.path).toBe(db);
    // "Open…" in the page uses the same dialog, and quitting closes it.
    const shown = await start(["--app"], { ...extra, DISPLAY: ":none" });
    expect(await shown.api("/capabilities")).toMatchObject({ canOpen: true, canSwitch: true, canWrite: false });
    expect((await shown.api("/open", {})).database.path).toBe(db);
    expect((await shown.api("/mode", { write: true })).canWrite).toBe(true);
    expect((await shown.api("/run", { sql: "DELETE FROM t" })).rowsAffected).toBe(2);

    // Next time it opens the last database without asking, also one switched to in the page.
    const second = join(dir, "second.db"), opened = async () => (await (await start(["--app"], extra)).api("/capabilities")).database.path;
    const d = new Database(second); d.run("CREATE TABLE s (id)"); d.close();
    dialog("exit 1");
    expect(await opened()).toBe(db);
    expect((await shown.api("/connect", { name: "second.db" })).status).toBe(200);
    expect(await opened()).toBe(second);
    // If that one has gone, it asks again.
    rmSync(second);
    dialog(`echo "${db}"`);
    expect(await opened()).toBe(db);

    dialog(`echo $$ > "${dir}/pid"; exec sleep 30`);
    shown.api("/open", {}).catch(() => {});
    while (!existsSync(join(dir, "pid"))) await Bun.sleep(20);
    await Bun.sleep(50);
    shown.app.kill();
    await shown.app.exited;
    await Bun.sleep(100);
    expect(existsSync(`/proc/${readFileSync(join(dir, "pid"), "utf8").trim()}`)).toBe(false);
    const shared = await start([db, "--host", "0.0.0.0", "--port", "18984"], { ...extra, DISPLAY: ":none" });
    expect(await shared.api("/capabilities")).toMatchObject({ canOpen: false, canSwitch: false });

    // An error is shown in a dialog too, as there may be no terminal.
    dialog(`printf '%s\\n' "$@" > "${dir}/shown"`);
    const missing = Bun.spawn([APP, "--app", "/no/such.db"], { env: { ...env, ...extra }, stdout: "ignore", stderr: "ignore" });
    expect(await missing.exited).toBe(1);
    expect(readFileSync(join(dir, "shown"), "utf8")).toContain("database file not found: /no/such.db");
  });

  test("a link opens its project, and doesn't change what the menu opens", async () => {
    const shop = join(dir, "shop.db"), last = join(dir, "config/sqlite-workbench/last-database");
    const d = new Database(shop); d.run("CREATE TABLE s (id)"); d.close();
    writeFileSync(join(dir, "projects.json"), JSON.stringify({ projects: { shop: { db: shop, readOnly: true } } }));
    const remembered = existsSync(last) && readFileSync(last, "utf8");
    const { api } = await start(["--app", "sqlite-workbench://shop"], { SWB_BROWSER: "/bin/true" });
    expect(await api("/capabilities")).toMatchObject({ canWrite: false, canSwitch: false, database: { path: shop } });
    expect(existsSync(last) && readFileSync(last, "utf8")).toBe(remembered);
  });

  test("another website can't hold the window open", async () => {
    const { url } = await start(["--app", db], { SWB_BROWSER: "/bin/true" });
    const r = await fetch(`${url}/api/window`, { headers: { origin: "http://evil.example", upgrade: "websocket" } });
    expect(r.status).toBe(403);
  });

  test("installs for the user, and uninstalls without a trace", () => {
    const install = (...args) => Bun.spawnSync([process.execPath, "scripts/install.js", ...args], { cwd: ROOT, env });
    expect(install().exitCode).toBe(0);
    const app = join(dir, ".local/bin/sqlite-workbench");
    expect(Bun.spawnSync([app, "--version"], { env }).stdout.toString()).toStartWith("sqlite-workbench ");
    const entry = readFileSync(join(dir, "data/applications/sqlite-workbench.desktop"), "utf8");
    expect(entry).toContain(`Exec="${app}" --app %u`);
    expect(entry).toContain("x-scheme-handler/sqlite-workbench;");
    expect(entry).not.toContain("@");
    expect(install("--uninstall").exitCode).toBe(0);
    expect(existsSync(app)).toBe(false);
    expect(readdirSync(join(dir, "data/applications")).filter((f) => f.startsWith("sqlite"))).toEqual([]);
  });
});

describe("windowClosed", () => {
  const quick = { grace: 40, step: 2 };
  test("a reload doesn't count, a closed window does", async () => {
    let pages = 1;
    const done = windowClosed({ exitCode: 0 }, () => pages, quick);
    setTimeout(() => { pages = 0; }, 20);
    setTimeout(() => { pages = 1; }, 35);
    const start = Date.now();
    setTimeout(() => { pages = 0; }, 100);
    expect(await done).toBe(true);
    expect(Date.now() - start).toBeGreaterThan(130);
  });
  test("waits for a browser still starting, and reports one that never showed the page", async () => {
    const browser = { exitCode: null, signalCode: null };
    setTimeout(() => { browser.exitCode = 1; }, 150);
    const start = Date.now();
    expect(await windowClosed(browser, () => 0, quick)).toBe(false);
    expect(Date.now() - start).toBeGreaterThan(220);
  });
});
