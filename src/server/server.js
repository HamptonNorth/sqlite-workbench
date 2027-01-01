// Bun.serve wrapper. Binds localhost by default - a tool that can DELETE FROM
// should not be internet-reachable unless the operator explicitly asks for it
// (--host 0.0.0.0). Routing is deliberately hand-rolled: the safety-critical
// logic lives in core.js as plain functions, and this file just maps HTTP to
// those. No web framework, so a future Node port stays cheap.

import { hostname } from "node:os";
import { readdirSync, existsSync, statSync, accessSync, constants } from "node:fs";
import { resolve, join, basename, dirname, sep } from "node:path";
import {
  handleTables, handleCatalog, handleSchema, handleCheck, handleExplain, handleListSnapshots, isRead,
  handleListSnippets, handleCreateSnippet, handleUpdateSnippet, handleDeleteSnippet,
} from "./core.js";
import { colourOf, loadProjects, getProject, isLocked, lockNote, projectAt, projectDb, registryProblem, whyLocked } from "./registry.js";
import { projectScript } from "./opsplan.js";
import { VERSION, NAME } from "./version.js";
import { about } from "./about.js";
import { clientFiles } from "./client-assets.js";
import { refuse, withoutToken } from "./guard.js";
import { runJob } from "./exec.js";
import { openSession } from "./remote-session.js";
import { historyEntry } from "../shared/history.js";

// Connectable databases in the data dir: .db / .sqlite files, minus the
// workbench's own sidecars. Presentational - path guards on /connect are the
// real control.
function listLocalDbs(dataDir) {
  let files;
  try { files = readdirSync(dataDir); } catch { return []; }
  return files
    .filter((f) => (f.endsWith(".db") || f.endsWith(".sqlite")) && !f.endsWith(".workbench.sqlite"))
    .sort()
    .map((f) => ({ name: f, path: join(dataDir, f) }));
}

const html = String.raw;

// ---- client assets ---------------------------------------------------------
// Prepared once, lazily, and cached (the API base is fixed for a server's life).
let _assetsPromise = null;

async function buildAssets(base) {
  const assets = new Map();
  for (const [name, text] of await clientFiles()) assets.set(`/${name}`, { body: text, type: "text/javascript; charset=utf-8" });
  // index.html is static; inject the configured API base into the mount point.
  let shell = assets.get("/index.html").body;
  if (base !== "/api") shell = shell.replace('base="/api"', `base="${base}"`);
  for (const path of ["/", "/index.html", `/${NAME}`]) assets.set(path, { body: shell, type: "text/html; charset=utf-8" }); // the last is the app window's
  return assets;
}

function clientAssets(base) {
  if (!_assetsPromise) _assetsPromise = buildAssets(base);
  return _assetsPromise;
}

// A plain list of tables, served only if the client bundle can't be built.
function landingPage({ sqlite }) {
  const tables = sqlite.listTables();
  const walWarning = sqlite.isWal
    ? ""
    : html`<p class="warn">⚠ Journal mode is <b>${sqlite.journalMode || "unknown"}</b>, not WAL.
        Concurrent access with the host app will be contentious. Start with
        <code>--set-wal</code> to switch (explicit opt-in).</p>`;
  const rows = tables
    .map(
      (t) =>
        html`<tr><td>${t.name}</td><td class="type">${t.type}</td><td class="num">${
          t.rows ?? "—"
        }</td></tr>`
    )
    .join("");
  return html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>SQLite Workbench</title>
    <style>
      :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, sans-serif; }
      body { margin: 2rem auto; max-width: 44rem; padding: 0 1rem; line-height: 1.5; }
      h1 { font-size: 1.25rem; margin-bottom: 0.25rem; }
      .sub { color: #666; font-size: 0.85rem; margin-top: 0; }
      .warn { background: #fff4e5; border: 1px solid #f0c98a; color: #7a4b00; padding: 0.5rem 0.75rem; border-radius: 6px; font-size: 0.85rem; }
      table { border-collapse: collapse; width: 100%; font-size: 0.85rem; margin-top: 1rem; }
      th, td { text-align: left; padding: 0.3rem 0.5rem; border-bottom: 1px solid #ddd; }
      th { color: #666; font-weight: 600; }
      .type { color: #888; }
      .num { text-align: right; font-variant-numeric: tabular-nums; color: #555; }
      code { background: rgba(127,127,127,0.15); padding: 0.05rem 0.3rem; border-radius: 4px; }
    </style>
  </head>
  <body>
    <h1>SQLite Workbench</h1>
    <p class="sub">
      Connected: <b>${tables.length}</b> table(s)/view(s) ·
      ${sqlite.canWrite ? "read/write (--write)" : "read-only"} ·
      journal mode <b>${sqlite.journalMode || "unknown"}</b>
    </p>
    <p class="sub"><code>${sqlite.dbPath}</code></p>
    ${walWarning}
    <table>
      <thead><tr><th>name</th><th>type</th><th>rows</th></tr></thead>
      <tbody>${rows || html`<tr><td colspan="3">no tables</td></tr>`}</tbody>
    </table>
  </body>
</html>`;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// core.js handlers return { status, body }; adapt to a Response.
const send = (r) => json(r.body, r.status);

async function readJson(req) {
  try { return await req.json(); } catch { return {}; }
}

/**
 * Start the HTTP server.
 * @param {object} opts
 * @param {object} opts.connection   { dbPath, sqlite, sidecar, close() } - the
 *   active connection. Swappable at runtime via POST /connect.
 * @param {function} opts.makeConnection (dbPath) -> a new connection object.
 * @param {string} opts.dataDir   directory whose databases the UI may switch to.
 * @param {string} opts.host
 * @param {number} opts.port
 * @param {string} opts.base     API base path (e.g. "/api")
 * @param {object} [opts.policy] { canRead(req), canWrite(req), whoOf(req),
 *   isAdmin(req) } - NOT USED YET: a place for logins, which the workbench doesn't
 *   have, so nothing passes it. Without it anyone who can reach the server may
 *   read, write follows --write, and nobody has a name: the audit trail's "who" and
 *   a snippet's owner are always null.
 * @param {number} [opts.queryTimeoutMs] stop a read after this long; 0 = never
 * @param {boolean} [opts.history] record every query run, in the sidecar
 * @param {boolean} [opts.canSwitch] the page may switch between read-only and
 *   read/write. Only for someone at their own computer: see bin/cli.js.
 * @param {(folder: string, signal: AbortSignal) => Promise<string|null>} [opts.chooseFile]
 *   shows a file dialog, so the page can open any database. The page never sends
 *   a path itself: only the person at the computer can pick one.
 * @param {(path: string) => void} [opts.onSwitch] told when another database is opened
 * @param {(target: { host: string, path: string, bin?: string, signal: AbortSignal }) => Promise<object>} [opts.connectRemote]
 *   opens a database over SSH, so the page can open the registry's projects, both remote
 *   and local. The page only names a project: it never sends a host or a path.
 * @param {string} [opts.options] how it was started, for the About box
 * @param {boolean} [opts.overSsh] this was started over SSH, so whoever uses it is
 *   on another computer
 * @param {string[]} [opts.allowHosts] extra hostnames the browser may use to
 *   reach us (see guard.js); localhost and IP addresses always work.
 * @param {string} [opts.token] secret every API request must carry (see guard.js).
 *   The page's own files are served without it: they are the same for everyone.
 * @param {(count: number) => void} [opts.onPages] told how many pages are open,
 *   each time that changes. For the app, which quits when its window closes.
 */
export function startServer({ connection, makeConnection, dataDir, host, port, base = "/api", policy, persistTabs = false,
  history = false, queryTimeoutMs = 30_000, allowHosts = [], token, onPages, canSwitch = false, chooseFile, connectRemote, onSwitch, overSsh = false, options = "" } = {}) {
  // The active connection - mutable so the UI can switch databases. Handlers
  // read `conn.sqlite` / `conn.sidecar` fresh on each request.
  let conn = connection;
  let dataDirResolved = resolve(dataDir);   // follows a database opened elsewhere
  let choosing = null;                       // the file dialog on screen
  // A database open over SSH, which then stands in for `conn`. That stays open
  // underneath, to go back to.
  let remote = null;
  let connecting = null;                     // cancels the one being opened

  function leaveRemote() {
    connecting?.abort();
    const session = remote;
    remote = null;
    return session?.close();
  }

  // Read/write carries over to the next database, as --write always has.
  function switchTo(path, write = conn.sqlite.canWrite) {
    const next = makeConnection(path, { write: write && !whyLocked(path) });
    try { next.sqlite.listTables(); }          // opening is lazy; this proves it's a database
    catch (e) { next.close(); throw e; }
    const prev = conn;
    conn = next;
    prev.close();
    leaveRemote()?.catch((e) => console.error(`could not disconnect cleanly: ${e.message}`));
    onSwitch?.(path);
  }

  const canRead = policy?.canRead ?? (() => true);
  const canWrite = policy?.canWrite ?? (() => conn.sqlite.canWrite);
  const whoOf = policy?.whoOf ?? (() => null);
  const isAdmin = policy?.isAdmin ?? (() => false);

  const hosts = [host, ...allowHosts];

  // The database can be switched from another window (it's one connection for the
  // whole server). A page still showing the old one must not run - least of all
  // commit - against the new one, so it says which database it means.
  const wrongDb = (c, db) =>
    db !== undefined && db !== c.dbPath
      ? json({ error: `Not run: the workbench is now connected to ${basename(c.dbPath)}, switched from another window. Reload the page.`, code: "db_changed" }, 409)
      : null;

  // Statements in progress, by the id the page gave them, so it can cancel one.
  const running = new Map();
  async function runCancellable(req, id, job, canKill) {
    const cancel = new AbortController();
    const entry = { canKill, cancel, who: whoOf(req) };
    if (id) running.set(id, entry);
    try {
      return await runJob(job, { canKill, timeoutMs: queryTimeoutMs, signal: AbortSignal.any([req.signal, cancel.signal]) });
    } finally {
      if (running.get(id) === entry) running.delete(id);
    }
  }

  const currentDb = () => remote?.database ?? { name: basename(conn.dbPath), path: conn.dbPath };

  // Which computer the database is on, for the page to name and colour itself by.
  // Started over SSH, this one is a server too, whatever tunnel the page came through.
  const place = () => {
    if (remote) return { name: remote.server, remote: true, colour: colourOf(remote.server) };
    const name = hostname();
    return { name, remote: overSsh, colour: colourOf(overSsh ? name : "local") };
  };

  async function openProject(name) {
    const project = getProject(name);
    if (!project) return json({ error: "unknown project" }, 404);
    const file = projectDb(name);
    if (file) {
      if (!existsSync(file)) return json({ error: `There is no file at ${file}, where projects.json says "${name}" is.` }, 404);
      try { switchTo(file, false); }
      catch (e) { return json({ error: `Could not open ${basename(file)}: ${e.message}` }, 400); }
      dataDirResolved = dirname(file);
      return json({ ok: true, database: currentDb() });
    }
    if (typeof project.host !== "string" || typeof project.remoteDb !== "string" || !project.host || !project.remoteDb) {
      return json({ error: `"${name}" needs a host and a remoteDb in projects.json.` }, 400);
    }
    if (connecting) return json({ error: "Already connecting to a server." }, 409);
    const cancel = connecting = new AbortController();
    try {
      const link = await connectRemote({ host: project.host, path: project.remoteDb, bin: project.remoteBin, signal: cancel.signal });
      const next = await openSession(project, link);
      if (cancel.signal.aborted) {             // too late for connectRemote to notice
        await next.close();
        return json({ cancelled: true });
      }
      const prev = remote;
      remote = next;
      prev?.close().catch((e) => console.error(`could not disconnect cleanly: ${e.message}`));
      return json({ ok: true, database: currentDb() });
    } catch (e) {
      if (cancel.signal.aborted) return json({ cancelled: true });
      return json({ error: e.message, code: e.code, detail: e.detail }, 502);
    } finally { connecting = null; }
  }

  const pages = new Set();
  const websocket = {
    open(ws) { pages.add(ws); onPages?.(pages.size); },
    close(ws) { pages.delete(ws); onPages?.(pages.size); },
    message() {},
  };

  const server = Bun.serve({
    websocket,
    hostname: host,
    port,
    async fetch(req, srv) {
      const refused = refuse(req, { allowHosts: hosts });
      if (refused) return json({ error: refused.error }, refused.status);

      const url = new URL(req.url);
      const { pathname } = url;
      const method = req.method;

      // Everything under `base` is the API. canRead gates all of it.
      if (pathname === base || pathname.startsWith(`${base}/`)) {
        const locked = withoutToken(req, token);
        if (locked) return json({ error: locked.error, code: locked.code }, locked.status);

        const route = pathname.slice(base.length); // e.g. "/tables", "/schema/users"

        if (route === "/health" && !remote) {
          return json({ ok: true, version: VERSION, tables: conn.sqlite.listTables().length, wal: conn.sqlite.isWal });
        }

        // Ungated: the UI reads this before anything to show the right badge and
        // enable/disable the write path. It's a capability flag, not data.
        if (route === "/capabilities") {
          if (remote) {
            srv.timeout(req, 0);
            const caps = await remote.capabilities(), locked = isLocked(getProject(remote.project));
            return json({ ...caps, canSwitch: caps.canSwitch && (caps.canWrite || !locked), locked: locked ? lockNote(remote.project) : null, place: place(), base, version: VERSION, app: !!onPages, canOpen: !!chooseFile });
          }
          const w = canWrite(req), locked = whyLocked(conn.dbPath);
          return json({ base, version: VERSION, canWrite: w, readOnly: !w, database: currentDb(), place: place(), persistTabs, history, app: !!onPages,
            canSwitch: canSwitch && (w || !locked), locked, canOpen: !!chooseFile });
        }

        if (!canRead(req)) return json({ error: "forbidden" }, 403);

        if (method === "GET" && route === "/about" && !remote) {
          return json(about(conn.sqlite, { app: !!onPages, options, url: url.origin }));
        }

        // Held open by the page for as long as the app's window is.
        if (route === "/window" && onPages) {
          return srv.upgrade(req) ? undefined : json({ error: "expected a WebSocket" }, 426);
        }

        // What can we connect to: the current db, local databases in the data
        // dir, and remote projects from the registry.
        if (method === "GET" && route === "/databases") {
          return json({
            current: currentDb(),
            dataDir: dataDirResolved,
            local: listLocalDbs(dataDirResolved),
            projects: loadProjects().filter((p) => !p.local || connectRemote),
            projectsProblem: registryProblem(),  // why there are none, if the registry has a mistake in it
            canConnect: !!connectRemote,       // else the page can only explain the projects
            project: remote ? remote.project : projectAt(conn.dbPath),  // the one that is open
          });
        }

        if (method === "POST" && route === "/remote/connect" && connectRemote) {
          srv.timeout(req, 0);
          return openProject(String((await readJson(req)).name ?? ""));
        }
        if (method === "POST" && route === "/remote/cancel") {
          connecting?.abort();
          return json({ ok: true });
        }
        // The page asks now and then, to say so as soon as the connection drops.
        if (method === "GET" && route === "/remote/status") {
          return json({ database: currentDb(), lost: remote?.lost ?? null });
        }
        // Back to the local database, once any change being saved there has been.
        if (method === "POST" && route === "/remote/disconnect") {
          srv.timeout(req, 0);
          try { await leaveRemote(); }
          catch (e) { console.error(`could not disconnect cleanly: ${e.message}`); }
          return json({ ok: true, database: currentDb() });
        }

        // The exact runnable script for a project's investigate/edit flow, so a
        // newcomer can read (and run) it by hand instead of trusting the tool.
        if (method === "GET" && route === "/project-script") {
          const pname = url.searchParams.get("name") ?? "";
          const action = url.searchParams.get("action") === "investigate" ? "investigate" : "edit";
          const proj = getProject(pname);
          if (!proj) return json({ error: "unknown project" }, 404);
          return json({ name: pname, action, script: projectScript(action, pname, proj) });
        }

        // Switch the active connection to a database in the data dir. Restricted
        // to the data dir with a hard path check - the UI can't point us at
        // arbitrary files on disk.
        if (method === "POST" && route === "/connect") {
          const { name } = await readJson(req);
          const safe = String(name ?? "");
          if (!safe || safe.includes("/") || safe.includes("\\") || safe.includes("..")) {
            return json({ error: "bad database name" }, 400);
          }
          if (safe.endsWith(".workbench.sqlite")) {
            return json({ error: "that's a workbench sidecar, not a database" }, 400);
          }
          const target = resolve(join(dataDirResolved, safe));
          if (target !== join(dataDirResolved, safe) || !target.startsWith(dataDirResolved + sep)) {
            return json({ error: "outside the data directory" }, 400);
          }
          if (!existsSync(target) || !statSync(target).isFile()) {
            return json({ error: "no such database" }, 404);
          }
          try {
            switchTo(target);
            return json({ ok: true, database: currentDb(), canWrite: conn.sqlite.canWrite });
          } catch (e) {
            return json({ error: `could not open database: ${e.message}` }, 500);
          }
        }

        // Open any database, picked in a file dialog on this computer.
        if (method === "POST" && route === "/open" && chooseFile) {
          if (choosing) return json({ error: "The file dialog is already open. It may be behind this window." }, 409);
          srv.timeout(req, 0);                 // someone may take their time
          choosing = new AbortController();
          let file;
          try { file = await chooseFile(dirname(conn.dbPath), AbortSignal.any([req.signal, choosing.signal])); }
          catch (e) { return json({ error: e.message }, 500); }
          finally { choosing = null; }
          if (!file || req.signal.aborted) return json({ cancelled: true });
          const target = resolve(file);
          if (target.endsWith(".workbench.sqlite")) return json({ error: "that's a workbench sidecar, not a database" }, 400);
          try { switchTo(target); }
          catch (e) { return json({ error: `Could not open ${basename(target)}: ${e.message}` }, 400); }
          dataDirResolved = dirname(target);
          return json({ ok: true, database: currentDb() });
        }

        // Everything from here on is about the open database, wherever that is.
        if (remote) {
          srv.timeout(req, 0);
          const body = method === "GET" || method === "DELETE" ? undefined : await readJson(req);
          if (route === "/mode" && body.write === true && isLocked(getProject(remote.project))) {
            return json({ error: lockNote(remote.project), code: "locked" }, 403);
          }
          return send(await remote.forward(method, route + url.search, body, req.signal));
        }

        // Switch between read-only and read/write. Read-only is still a connection
        // that can't write; switching replaces it.
        if (method === "POST" && route === "/mode" && canSwitch) {
          const body = await readJson(req);
          const wrong = wrongDb(conn, body.db);
          if (wrong) return wrong;
          const write = body.write === true;
          const locked = write && whyLocked(conn.dbPath);
          if (locked) return json({ error: locked, code: "locked" }, 403);
          if (write) {
            try { accessSync(conn.dbPath, constants.W_OK); }
            catch { return json({ error: `You don't have permission to change ${basename(conn.dbPath)}.` }, 400); }
          }
          try { switchTo(conn.dbPath, write); }
          catch (e) { return json({ error: `could not reopen the database: ${e.message}` }, 500); }
          return json({ ok: true, canWrite: canWrite(req) });
        }

        if (method === "GET" && route === "/tables") {
          return send(handleTables(conn.sqlite));
        }

        if (method === "GET" && route === "/catalog") {
          return send(handleCatalog(conn.sqlite));
        }

        if (method === "GET" && route.startsWith("/schema/")) {
          const name = decodeURIComponent(route.slice("/schema/".length));
          return send(handleSchema(conn.sqlite, name));
        }

        if (method === "POST" && route === "/check") {
          const { sql } = await readJson(req);
          return send(handleCheck(conn.sqlite, sql));
        }

        if (method === "POST" && route === "/run") {
          const body = await readJson(req);
          const c = conn;
          const wrong = wrongDb(c, body.db);
          if (wrong) return wrong;
          // Reads can be stopped; a write is always left to finish.
          let canKill = true;
          try { canKill = isRead(c.sqlite, body.sql); } catch { /* the job reports the error */ }
          srv.timeout(req, 0);   // our own limit applies, not the idle-connection one
          const started = Date.now();
          const result = await runCancellable(req, body.id, {
            op: "run", dbPath: c.dbPath, sql: body.sql, params: body.params, commit: body.commit === true, origins: canSwitch,
            write: c.sqlite.canWrite && canWrite(req), who: whoOf(req),
          }, canKill);
          if (history && String(body.sql ?? "").trim()) {
            try {
              c.sidecar.addHistory({ who: whoOf(req), ...historyEntry(body.sql, result.body, started) });
              if (c !== conn) c.sidecar.close();   // switched away meanwhile; that reopened it
            } catch (e) { console.error(`could not record history: ${e.message}`); }
          }
          return send(result);
        }

        // Stop a read. A write always runs to its end, so that what happened to
        // the data is never in doubt.
        if (method === "POST" && route === "/cancel") {
          const { id } = await readJson(req);
          const job = running.get(id);
          if (!job || job.who !== whoOf(req)) return json({ cancelled: false, reason: "It had already finished." });
          if (!job.canKill) {
            return json({ cancelled: false, reason: "This statement changes data, so it's left to finish rather than being stopped part-way." });
          }
          job.cancel.abort();
          return json({ cancelled: true });
        }

        // Cells edited, and rows added or deleted, in the grid. Like /run: a preview unless `commit` is set.
        if (method === "POST" && route === "/edit") {
          const body = await readJson(req);
          const wrong = wrongDb(conn, body.db);
          if (wrong) return wrong;
          srv.timeout(req, 0);
          return send(await runJob({
            op: "edit", dbPath: conn.dbPath, table: body.table, key: body.key,
            edits: body.edits, deletes: body.deletes, inserts: body.inserts,
            commit: body.commit === true, write: conn.sqlite.canWrite && canWrite(req), who: whoOf(req),
          }));
        }

        if (method === "POST" && route === "/explain") {
          const { sql } = await readJson(req);
          return send(handleExplain(conn.sqlite, sql));
        }

        // ---- snapshots ----
        if (method === "GET" && route === "/snapshots") {
          return send(handleListSnapshots(conn.sqlite, conn.sidecar.snapshotLog()));
        }
        if (method === "POST" && (route === "/snapshots/compare" || route === "/snapshots/restore")) {
          const body = await readJson(req);
          const wrong = wrongDb(conn, body.db);
          if (wrong) return wrong;
          srv.timeout(req, 0);
          const job = { dbPath: conn.dbPath, file: String(body.file ?? "") };
          return send(route === "/snapshots/compare"
            ? await runCancellable(req, body.id, { op: "compare", ...job }, true)
            : await runJob({ op: "restore", ...job, write: conn.sqlite.canWrite && canWrite(req), who: whoOf(req) }));
        }

        // ---- query history (opt-in: --history) ----
        // Without the flag the browser keeps its own, for as long as its tab is open.
        if (route === "/history") {
          if (!history) return json({ error: "history isn't being saved (use --history)" }, 404);
          if (method === "GET") return json({ entries: conn.sidecar.listHistory(whoOf(req)) });
          if (method === "DELETE") { conn.sidecar.clearHistory(whoOf(req)); return json({ ok: true }); }
        }

        if (method === "POST" && route === "/export") {
          const body = await readJson(req);
          const wrong = wrongDb(conn, body.db);
          if (wrong) return wrong;
          srv.timeout(req, 0);
          return send(await runCancellable(req, body.id,
            { op: "export", dbPath: conn.dbPath, sql: body.sql, params: body.params, format: body.format }, true));
        }

        // ---- snippets (sidecar store) ----
        {
          const store = conn.sidecar;
          if (method === "GET" && route === "/snippets") {
            return send(handleListSnippets(store));
          }
          if (method === "POST" && route === "/snippets") {
            const body = await readJson(req);
            return send(handleCreateSnippet(store, { name: body.name, sql: body.sql, who: whoOf(req) }));
          }
          if ((method === "PUT" || method === "DELETE") && route.startsWith("/snippets/")) {
            const id = Number(route.slice("/snippets/".length));
            if (!Number.isInteger(id)) return json({ error: "bad snippet id" }, 400);
            const auth = { who: whoOf(req), isAdmin: isAdmin(req) };
            if (method === "DELETE") return send(handleDeleteSnippet(store, id, auth));
            const body = await readJson(req);
            return send(handleUpdateSnippet(store, id, { name: body.name, sql: body.sql }, auth));
          }

          // ---- open-tab state (opt-in: --persist-tabs) ----
          // Working SQL written to disk is a privacy decision, so the route is
          // 404 unless the operator asked for it. Tab state follows the DATABASE
          // (it lives in that database's sidecar), not the browser origin - the
          // workbench picks whatever port is free, so origin-keyed storage loses
          // the tabs the moment it opens on 10000 instead of 9999.
          if (route === "/tab-state") {
            if (!persistTabs) return json({ error: "tab persistence is disabled (use --persist-tabs)" }, 404);
            if (method === "GET") {
              const raw = store.getUiState("tabs");
              return json({ state: raw ? JSON.parse(raw) : null });
            }
            if (method === "PUT") {
              const body = await readJson(req);
              if (body?.state == null) store.clearUiState("tabs");
              else store.setUiState("tabs", JSON.stringify(body.state));
              return json({ ok: true });
            }
          }
        }

        return json({ error: "not found" }, 404);
      }

      // Static client assets: index.html at "/" plus the bundled JS (+ chunks).
      if (method === "GET") {
        try {
          const assets = await clientAssets(base);
          const a = assets.get(pathname);
          if (a) return new Response(a.body, { headers: { "content-type": a.type } });
        } catch (e) {
          console.error(`client bundle failed: ${e?.message ?? e}`);
          // Fall back to the plain server-rendered page so the tool is still
          // usable (list of tables) even if the bundle can't be built. Not when a
          // secret is needed: this page has data in it, and can't ask for one.
          if (!token && (pathname === "/" || pathname === "/index.html")) {
            return new Response(landingPage({ sqlite: conn.sqlite }), {
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
        }
      }

      return json({ error: "not found" }, 404);
    },
  });
  server.closeDialog = () => choosing?.abort();
  server.closeRemote = async () => { await leaveRemote(); };
  // Ask the app's window to close, when the app is stopped some other way.
  server.closePages = () => { for (const ws of pages) ws.send("close"); };
  return server;
}
