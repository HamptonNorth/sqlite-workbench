// The part of the API that is about the open database and nothing else. Shared by
// the standalone workbench (server.js), which adds choosing and switching
// databases, and the one inside another app (embed.js), which must not have that.

import {
  handleTables, handleCatalog, handleSchema, handleCheck, handleExplain, handleListSnapshots, isRead,
  handleListSnippets, handleCreateSnippet, handleUpdateSnippet, handleDeleteSnippet,
} from "./core.js";
import { basename } from "node:path";
import { runJob } from "./exec.js";
import { historyEntry } from "../shared/history.js";

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// core.js handlers return { status, body }; adapt to a Response.
export const send = (r) => json(r.body, r.status);

export async function readJson(req) {
  try { return (await req.json()) ?? {}; } catch { return {}; }
}

// A database can be switched from another window (the standalone workbench has one
// connection for the whole server). A page still showing the old one must not run -
// least of all commit - against the new one, so it says which database it means.
export const wrongDb = (id, db) =>
  db !== undefined && db !== id
    ? json({ error: `Not run: the workbench is now connected to ${basename(id)}, switched from another window. Reload the page.`, code: "db_changed" }, 409)
    : null;

/**
 * @param {object} opts
 * @param {number} opts.queryTimeoutMs  stop a read after this long; 0 = never
 * @param {string} [opts.timeoutAdvice] what to do about it, for whoever ran it
 * @param {boolean} [opts.history]      record every query run, in the sidecar
 * @param {boolean} [opts.persistTabs]  keep open tabs in the sidecar
 * @param {(entry: object) => any} [opts.onWrite] told of every write, previews included
 * @returns {(req: Request, route: string, c: object) => Promise<Response|null>}
 *   null if it's none of these routes. `c` says what this request is about and may do:
 *     conn      { dbPath, sqlite, sidecar }
 *     dbId      what the page calls this database
 *     canWrite  whether this request may change anything
 *     origins   whether the page may offer to edit cells, now or after switching
 *     who       name for the audit trail and snippets | null
 *     isAdmin   may change anyone's snippets
 *     snapshots whether this person may see and restore snapshots
 *     noLimit() lifts the HTTP server's own time limit
 *     inUse()   whether conn is still the open one, after waiting
 */
export function databaseRoutes({ queryTimeoutMs, timeoutAdvice, history = false, persistTabs = false, onWrite }) {
  // Statements in progress, by the id the page gave them, so it can cancel one.
  const running = new Map();
  async function runCancellable(req, id, who, job, canKill) {
    const cancel = new AbortController();
    const entry = { canKill, cancel, who };
    if (id) running.set(id, entry);
    try {
      return await run(job, { canKill, timeoutMs: queryTimeoutMs, timeoutAdvice, signal: AbortSignal.any([req.signal, cancel.signal]) });
    } finally {
      if (running.get(id) === entry) running.delete(id);
    }
  }

  // The write has happened, and is in the sidecar's audit trail, by the time
  // onWrite hears of it. So if that fails, say so but don't fail the request.
  async function run(job, options) {
    const { writes = [], ...result } = await runJob(job, options);
    if (onWrite) for (const w of writes) {
      try { await onWrite(w); } catch (e) { console.error(`onWrite failed: ${e?.message ?? e}`); }
    }
    return result;
  }

  return async function handle(req, route, c) {
    const { method } = req;
    const { sqlite, sidecar, dbPath } = c.conn;

    if (method === "GET" && route === "/tables") return send(handleTables(sqlite));
    if (method === "GET" && route === "/catalog") return send(handleCatalog(sqlite));
    if (method === "GET" && route.startsWith("/schema/")) {
      return send(handleSchema(sqlite, decodeURIComponent(route.slice("/schema/".length))));
    }

    if (method === "POST" && route === "/check") return send(handleCheck(sqlite, (await readJson(req)).sql));
    if (method === "POST" && route === "/explain") return send(handleExplain(sqlite, (await readJson(req)).sql));

    if (method === "POST" && route === "/run") {
      const body = await readJson(req);
      const wrong = wrongDb(c.dbId, body.db);
      if (wrong) return wrong;
      // Reads can be stopped; a write is always left to finish.
      let canKill = true;
      try { canKill = isRead(sqlite, body.sql); } catch { /* the job reports the error */ }
      c.noLimit();   // our own limit applies, not the idle-connection one
      const started = Date.now();
      const result = await runCancellable(req, body.id, c.who, {
        op: "run", dbPath, sql: body.sql, params: body.params, commit: body.commit === true,
        origins: c.origins, write: c.canWrite, who: c.who,
      }, canKill);
      if (history && String(body.sql ?? "").trim()) {
        try {
          sidecar.addHistory({ who: c.who, ...historyEntry(body.sql, result.body, started) });
          if (!c.inUse()) sidecar.close();   // switched away meanwhile; that reopened it
        } catch (e) { console.error(`could not record history: ${e.message}`); }
      }
      return send(result);
    }

    // Stop a read. A write always runs to its end, so that what happened to
    // the data is never in doubt.
    if (method === "POST" && route === "/cancel") {
      const { id } = await readJson(req);
      const job = running.get(id);
      if (!job || job.who !== c.who) return json({ cancelled: false, reason: "It had already finished." });
      if (!job.canKill) {
        return json({ cancelled: false, reason: "This statement changes data, so it's left to finish rather than being stopped part-way." });
      }
      job.cancel.abort();
      return json({ cancelled: true });
    }

    // Cells edited, and rows added or deleted, in the grid. Like /run: a preview unless `commit` is set.
    if (method === "POST" && route === "/edit") {
      const body = await readJson(req);
      const wrong = wrongDb(c.dbId, body.db);
      if (wrong) return wrong;
      c.noLimit();
      return send(await run({
        op: "edit", dbPath, table: body.table, key: body.key,
        edits: body.edits, deletes: body.deletes, inserts: body.inserts,
        commit: body.commit === true, write: c.canWrite, who: c.who,
      }));
    }

    // ---- snapshots ----
    if (route === "/snapshots" || route.startsWith("/snapshots/")) {
      if (!c.snapshots) return json({ error: "Only an administrator can use snapshots." }, 403);
      if (method === "GET" && route === "/snapshots") return send(handleListSnapshots(sqlite, sidecar.snapshotLog()));
      if (method === "POST" && (route === "/snapshots/compare" || route === "/snapshots/restore")) {
        const body = await readJson(req);
        const wrong = wrongDb(c.dbId, body.db);
        if (wrong) return wrong;
        c.noLimit();
        const job = { dbPath, file: String(body.file ?? "") };
        return send(route === "/snapshots/compare"
          ? await runCancellable(req, body.id, c.who, { op: "compare", ...job }, true)
          : await run({ op: "restore", ...job, write: c.canWrite, who: c.who }));
      }
    }

    // ---- query history (opt-in: --history) ----
    // Without the flag the browser keeps its own, for as long as its tab is open.
    if (route === "/history") {
      if (!history) return json({ error: "history isn't being saved (use --history)" }, 404);
      if (method === "GET") return json({ entries: sidecar.listHistory(c.who) });
      if (method === "DELETE") { sidecar.clearHistory(c.who); return json({ ok: true }); }
    }

    if (method === "POST" && route === "/export") {
      const body = await readJson(req);
      const wrong = wrongDb(c.dbId, body.db);
      if (wrong) return wrong;
      c.noLimit();
      return send(await runCancellable(req, body.id, c.who,
        { op: "export", dbPath, sql: body.sql, params: body.params, format: body.format }, true));
    }

    // ---- snippets (sidecar store) ----
    const auth = { who: c.who, isAdmin: c.isAdmin };
    if (method === "GET" && route === "/snippets") return send(handleListSnippets(sidecar, auth));
    if (method === "POST" && route === "/snippets") {
      const body = await readJson(req);
      return send(handleCreateSnippet(sidecar, { name: body.name, sql: body.sql, who: c.who }));
    }
    if ((method === "PUT" || method === "DELETE") && route.startsWith("/snippets/")) {
      const id = Number(route.slice("/snippets/".length));
      if (!Number.isInteger(id)) return json({ error: "bad snippet id" }, 400);
      if (method === "DELETE") return send(handleDeleteSnippet(sidecar, id, auth));
      const body = await readJson(req);
      return send(handleUpdateSnippet(sidecar, id, { name: body.name, sql: body.sql }, auth));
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
        const raw = sidecar.getUiState("tabs");
        return json({ state: raw ? JSON.parse(raw) : null });
      }
      if (method === "PUT") {
        const body = await readJson(req);
        if (body.state == null) sidecar.clearUiState("tabs");
        else sidecar.setUiState("tabs", JSON.stringify(body.state));
        return json({ ok: true });
      }
    }
    return null;
  };
}
