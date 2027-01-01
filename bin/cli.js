#!/usr/bin/env bun
// sqlite-workbench <db.sqlite> [options]
//
// Points the workbench at a SQLite file and serves a browser SQL workbench next
// to it. Read-only by default; --write opts in to editing (with guard rails).
// Given <host>:<path>, it runs the workbench on that machine instead, over SSH.

import { parseArgs } from "node:util";
import { existsSync, statSync, accessSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, basename, dirname } from "node:path";
import { openSqlite } from "../src/server/sqlite.js";
import { openSidecar, migrateLegacySidecar, sidecarPath } from "../src/server/sidecar.js";
import { startServer } from "../src/server/server.js";
import { connectRemote, parseTarget } from "../src/remote/connect.js";
import { newToken } from "../src/server/guard.js";
import { getProject, loadProjects, projectDb, projectInLink, registryProblem, whyLocked } from "../src/server/registry.js";
import { BUILD, VERSION } from "../src/server/version.js";
import { APP_PATH, openWindow, windowClosed } from "../src/app/window.js";
import { lastDatabase, rememberDatabase } from "../src/app/last-database.js";
import { runRemote } from "../src/remote/cli.js";
import { canShowDialogs, chooseDatabase, showError } from "../src/app/dialogs.js";

const USAGE = `sqlite-workbench <db.sqlite> [options]
sqlite-workbench <host>:<path> [options]
sqlite-workbench --project <name> [options]

  <db.sqlite>          path to the SQLite database file (required)
  <host>:<path>        a database on a machine you can reach with "ssh <host>". The
                       workbench must be installed there too: it runs next to the
                       database, and its page opens here through an SSH tunnel

Options:
  --project <name>     open the database of a local project in projects.json. A link
                       to sqlite-workbench://<name> does the same in the Linux app
  --app                open in a window of its own (Linux; needs Brave, Chrome, Chromium
                       or Edge). Without a database, opens the last one, or asks
                       if there is none. Stops when the window closes
  --write              start with editing on (default: read-only). You can also switch
                       in the page, unless --host or --allow-host lets others in
  --port <n>           port to listen on (default: 9999; any free one with --app)
  --host <addr>        address to bind (default: 127.0.0.1; use 0.0.0.0 to expose)
  --base <path>        API base path (default: /api)
  --data-dir <path>    databases the UI may switch to (default: the DB's folder)
  --set-wal            switch the DB to WAL journal mode (explicit opt-in)
  --snippets-in-db     store saved snippets in the target DB instead of a sidecar
  --persist-tabs       keep open tabs and their SQL across browser restarts, in
                       the sidecar (default: tabs live in sessionStorage and are
                       discarded when the browser tab closes)
  --history            keep a searchable history of every query run, in the sidecar
                       (default: it lasts until the browser tab closes)
  --query-timeout <s>  stop a read query after this many seconds (default: 30;
                       0 = no limit). Writes are never stopped part-way
  --allow-host <name>  also accept requests addressed to this hostname, e.g.
                       behind a reverse proxy (repeatable; localhost and IP
                       addresses always work)
  --remote-bin <path>  with <host>:<path>, where the workbench is on that machine,
                       if it isn't on the PATH
  --no-open            with <host>:<path>, only print the address
  --token              refuse anyone without the secret in the printed address, for a
                       server that other people can log in to. On by itself when
                       started over SSH; --no-token turns that off
  -v, --version        show version and exit
  -h, --help           show this help

Examples:
  sqlite-workbench ./app.db
  sqlite-workbench ./app.db --write
  sqlite-workbench --app ./app.db
  sqlite-workbench ./app.db --port 8080 --host 127.0.0.1
  sqlite-workbench myserver:/srv/myapp/app.db
  sqlite-workbench user@myserver:~/app.db --write
  sqlite-workbench --app --project myapp
`;

// Started from the menu there is no terminal to print an error in, so show a dialog.
const inWindow = process.argv.includes("--app");
async function die(msg, code = 1) {
  console.error(msg);
  if (inWindow && !process.stderr.isTTY) await showError(msg.split("\n\n")[0]).catch(() => {});
  process.exit(code);
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      app: { type: "boolean", default: false },
      write: { type: "boolean", default: false },
      project: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      base: { type: "string" },
      "data-dir": { type: "string" },
      "set-wal": { type: "boolean", default: false },
      "snippets-in-db": { type: "boolean", default: false },
      "persist-tabs": { type: "boolean", default: false },
      history: { type: "boolean", default: false },
      "query-timeout": { type: "string" },
      "allow-host": { type: "string", multiple: true, default: [] },
      "remote-bin": { type: "string" },
      "no-open": { type: "boolean", default: false },
      // For our own use: how src/remote/connect.js starts the workbench on the other
      // machine. It stops when its input ends or falls silent, so it can't be left behind.
      tunnel: { type: "boolean", default: false },
      token: { type: "boolean" },
      "no-token": { type: "boolean", default: false },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
} catch (e) {
  await die(`${e.message}\n\n${USAGE}`);
}

const { values, positionals } = parsed;

if (values.version) {
  console.log(`sqlite-workbench ${VERSION}${BUILD ? ` (built ${BUILD.date.slice(0, 10)}, ${BUILD.commit})` : ""}`);
  process.exit(0);
}

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

// From the desktop: a link clicked in a browser, or a file as an address.
const link = positionals.length === 1 ? projectInLink(positionals[0]) : null;
if (link !== null) { positionals.pop(); values.project ??= link; }
else if (positionals[0]?.startsWith("file://")) {
  try { positionals[0] = fileURLToPath(positionals[0]); }
  catch { await die(`error: can't open ${positionals[0]}`); }
}
if (values.project !== undefined) {
  if (positionals.length) await die("error: give either --project or a database, not both");
  const name = values.project, file = projectDb(name);
  if (!file) {
    const problem = registryProblem(), known = loadProjects().filter((p) => p.local).map((p) => p.name).join(", ");
    await die(`error: ${problem ?? (getProject(name)
      ? `"${name}" is on another computer. Open it from "Connect to" in the workbench`
      : `there is no project "${name}" in projects.json. ${known ? `Projects on this computer: ${known}` : "It has no projects on this computer"}`)}`);
  }
  positionals.push(file);
}

if (values.app) {
  if (process.platform !== "linux") await die("error: --app is for Linux only. Run without it and open the address in your browser");
  if (values.host) await die("error: --app can't be combined with --host");
  // The address is an argument of the browser's, and every account can read those.
  if (values.token) await die("error: --app can't be combined with --token");
  if (positionals.length === 0) {
    const file = lastDatabase() ?? await chooseDatabase().catch((e) => die(`error: ${e.message}`));
    if (!file) process.exit(0); // cancelled
    positionals.push(file);
  }
}
if (values.token && values["no-token"]) await die("error: --token can't be combined with --no-token");
if (positionals.length === 0) await die(`error: no database file given\n\n${USAGE}`);
if (positionals.length > 1) await die(`error: expected one database file, got ${positionals.length}\n\n${USAGE}`);

// A database on another machine. A file here whose name has a colon still opens.
const target = values.project !== undefined || existsSync(positionals[0]) ? null : parseTarget(positionals[0]);
if (target) {
  for (const name of ["app", "host", "base", "allow-host", "no-token", "tunnel"]) {
    if (values[name]?.length || values[name] === true) await die(`error: --${name} can't be used with a database on another machine`);
  }
  if (!target.path) await die(`error: no path given after ${target.host}:`);
  const localPort = values.port === undefined ? undefined : Number(values.port);
  if (localPort !== undefined && !(Number.isInteger(localPort) && localPort >= 1 && localPort <= 65535)) await die(`error: invalid --port: ${values.port}`);
  const options = ["set-wal", "snippets-in-db", "persist-tabs", "history"].filter((name) => values[name]).map((name) => `--${name}`);
  if (values["query-timeout"] !== undefined) options.push(`--query-timeout=${values["query-timeout"]}`);
  process.exit(await runRemote({ ...target, localPort, options, write: values.write, dataDir: values["data-dir"],
    bin: values["remote-bin"], open: !values["no-open"] }));
}
if (values["remote-bin"] !== undefined || values["no-open"]) await die("error: --remote-bin and --no-open are for a database on another machine, <host>:<path>");

const dbPath = resolve(positionals[0]);

// Fail early and clearly if the file can't be used.
try {
  const st = statSync(dbPath);
  if (!st.isFile()) await die(`error: not a file: ${dbPath}`);
} catch {
  await die(`error: database file not found: ${dbPath}`);
}
try {
  // The workbench must READ and WRITE the file (snapshots, WAL, edits), so check
  // for both even in read-only mode - a read-only DB can't be snapshotted safely.
  accessSync(dbPath, constants.R_OK);
} catch {
  await die(`error: cannot read database file (check permissions): ${dbPath}`);
}

// These all change the file itself.
for (const name of ["write", "set-wal", "snippets-in-db"]) {
  const locked = values[name] && whyLocked(dbPath);
  if (locked) await die(`error: --${name} can't be used: ${locked}`);
}

const port = values.port ? Number(values.port) : values.app ? 0 : 9999; // 0 = any free port
if (!Number.isInteger(port) || port < (values.app ? 0 : 1) || port > 65535) await die(`error: invalid --port: ${values.port}`);
const queryTimeout = values["query-timeout"] === undefined ? 30 : Number(values["query-timeout"]);
if (!(queryTimeout >= 0 && queryTimeout <= 86400)) await die(`error: invalid --query-timeout: ${values["query-timeout"]}`);
const host = values.host || "127.0.0.1";
const base = values.base || "/api";
// Databases the UI may switch to. Default: the folder of the DB we opened (which
// is ./data in the standard dev workflow), so sibling databases are one click away.
const dataDir = values["data-dir"] ? resolve(values["data-dir"]) : dirname(dbPath);

// A connection bundles the SQLite handles + the sidecar (audit + snippets) for
// one database. The server can swap it at runtime (POST /connect) to switch DBs.
// Audit/snippets live in .workbench/<db>.sqlite, never the target schema (unless
// --snippets-in-db). Lazy: no sidecar file appears until first write/snippet.
function makeConnection(p, { write = values.write, setWal = false } = {}) {
  const cp = resolve(p);
  const moved = migrateLegacySidecar(cp);
  if (moved) console.log(`[workbench] moved sidecar out of the db-name glob: ${moved} -> ${sidecarPath(cp)}`);
  return {
    dbPath: cp,
    sqlite: openSqlite({ dbPath: cp, write, setWal }),
    sidecar: openSidecar(cp, { snippetsInDb: values["snippets-in-db"] }),
    close() {
      try { this.sqlite.close(); } catch { /* ignore */ }
      try { this.sidecar.close(); } catch { /* ignore */ }
    },
  };
}

let connection;
try {
  connection = makeConnection(dbPath, { setWal: values["set-wal"] }); // this database only, not others opened later
} catch (e) {
  await die(`error: could not open database: ${e.message}`);
}
const sqlite = connection.sqlite; // for the banner below

// Started over SSH means this is probably a server with other accounts on it, and any
// of them can reach 127.0.0.1. Made here and only printed: arguments aren't private.
const overSsh = Boolean(process.env.SSH_CONNECTION);
const token = values.token || (overSsh && !values.app && !values["no-token"]) ? newToken() : undefined;

let pages = 0; // open in the app window
// On your own computer the page can switch to read/write and open any database.
// Not once other people may be using it, through the network or a proxy.
const personal = ["127.0.0.1", "localhost", "::1"].includes(host) && !values["allow-host"].length;
const server = startServer({ connection, makeConnection, dataDir, host, port, base,
  persistTabs: values["persist-tabs"], history: values.history, queryTimeoutMs: queryTimeout * 1000, allowHosts: values["allow-host"], token, overSsh,
  onPages: values.app ? (n) => { pages = n; } : undefined,
  options: process.argv.slice(2).filter((a) => a.startsWith("-")).join(" ") || "none",
  onSwitch: values.app ? rememberDatabase : undefined,
  connectRemote: personal && !values.tunnel ? connectRemote : undefined,   // the menu's remote projects
  canSwitch: personal, chooseFile: personal && canShowDialogs() ? chooseDatabase : undefined });
if (values.app && values.project === undefined) rememberDatabase(dbPath); // a link isn't a choice of what the menu opens

// ---- friendly startup banner ----
let tableCount = null;
try { tableCount = sqlite.listTables().length; } catch { /* leave unknown */ }

const dbName = basename(dbPath);
const tablesNote = tableCount == null ? "" : `  (${tableCount} ${tableCount === 1 ? "table" : "tables"})`;
const mode = values.write ? "read / write  (editing enabled)" : personal ? "read-only  (switch to editing in the page, or start with --write)" : "read-only  (use --write to enable editing)";
// 0.0.0.0 isn't clickable/browsable; point the user at localhost but flag it.
const browseHost = host === "0.0.0.0" ? "localhost" : host;
const url = `http://${browseHost}:${server.port}`;

console.log("");
console.log(`  sqlite-workbench  v${VERSION}`);
console.log("");
console.log(`  ✓ Connected to ${dbName}${tablesNote}`);
console.log(`    ${dbPath}`);
console.log("");
console.log(`  Mode   ${mode}`);
console.log(`  Open   ${url}${token ? `/#token=${token}` : ""}   ← open this in your browser`);
if (token) {
  console.log(`  Note   only this full address works; anyone who has it can use the workbench`);
}
if (host === "0.0.0.0") {
  console.log(`  Note   ⚠ exposed on ALL interfaces (0.0.0.0) — reachable from other machines`);
}
if (!sqlite.isWal) {
  console.log("");
  console.log(`  ⚠ Journal mode is "${sqlite.journalMode || "unknown"}", not WAL. As a second process`);
  console.log(`    writing this file, concurrent access with the host app will be contentious.`);
  console.log(`    Run once with --set-wal to switch — it's persistent, so you won't be asked again.`);
}
console.log("");
console.log(`  Press Ctrl+C to stop.`);
console.log("");

let stopping = false;
async function shutdown() {
  if (stopping) process.exit(1); // asked twice: don't wait for a server
  stopping = true;
  server.closeDialog();
  try { await server.closeRemote(); } catch (e) { console.error(`could not disconnect cleanly: ${e.message}`); }
  if (pages) { server.closePages(); await Bun.sleep(200); } // let the message out
  try { server.stop(); } catch { /* ignore */ }
  try { connection.close(); } catch { /* ignore */ }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

if (values.tunnel) {
  const SILENCE = 10 * 60_000; // the other end sends something every 30 seconds
  let silent = setTimeout(shutdown, SILENCE);
  (async () => {
    for await (const _ of Bun.stdin.stream()) { clearTimeout(silent); silent = setTimeout(shutdown, SILENCE); }
  })().catch(() => {}).finally(shutdown);
}

if (values.app) {
  let browser;
  try { browser = openWindow(`${url}${APP_PATH}`); }
  catch (e) { await die(`error: ${e.message}`); }
  if (!(await windowClosed(browser, () => pages))) await die("error: the browser closed before the workbench could open");
  shutdown();
}
