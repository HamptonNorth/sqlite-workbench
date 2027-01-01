// The workbench inside another app. The app serves the page, knows who is signed in,
// and passes on each request together with what that person may do:
//
//   const workbench = createWorkbench({ dbPath, base: "/api/workbench" });
//   workbench.fetch(req, { user: { name, canWrite, isAdmin }, server });
//
// It can reach that one database and nothing else. Opening files, switching
// databases, other servers and projects.json are all in server.js, which isn't used.

import { basename, dirname, resolve, sep } from "node:path";
import { about } from "./about.js";
import { databaseRoutes, json, readJson, wrongDb } from "./routes.js";
import { refuseCrossSite } from "./guard.js";
import { openSqlite } from "./sqlite.js";
import { openSidecar } from "./sidecar.js";
import { VERSION } from "./version.js";

/** Sent by the page while its editing is on. Being allowed to edit isn't enough:
 *  every page opens read-only, and this is how one person's choice stays theirs. */
export const EDITING_HEADER = "x-workbench-editing";

/**
 * @param {object} opts
 * @param {string} opts.dbPath         the database; it must exist
 * @param {string} opts.base           path the app passes on, e.g. "/api/workbench"
 * @param {string[]} [opts.hidden]     tables to leave out of the lists. For tidiness: anyone
 *   who can use the workbench can still query them
 * @param {number} [opts.queryTimeoutMs] stop a read after this long; 0 = never
 * @param {(w: { who, sql, rowsAffected, committed, snapshot }) => any} [opts.onWrite]
 *   told of every write, previews included (committed: false), after it is done
 * @returns {{ fetch(req: Request, o: object): Promise<Response>, close(): void }}
 */
export function createWorkbench({ dbPath, base, hidden = [], queryTimeoutMs = 30_000, onWrite } = {}) {
  if (!dbPath) throw new TypeError("createWorkbench needs a dbPath");
  if (!/^\/.*[^/]$/.test(base ?? "")) throw new TypeError('createWorkbench needs a base such as "/api/workbench"');
  const path = resolve(dbPath), name = basename(path), folder = dirname(path) + sep;
  // Never a writable connection here. A write opens its own, in its own process.
  const sqlite = openSqlite({ dbPath: path, write: false, hidden });
  const sidecar = openSidecar(path);
  const conn = { dbPath: path, sqlite, sidecar };
  if (!sqlite.isWal) console.warn(`workbench: ${name} isn't in WAL mode, so the app can't save while a query is running.`);

  const handle = databaseRoutes({ queryTimeoutMs, timeoutAdvice: "Narrow the query.", onWrite });

  async function answer(req, { user, server }) {
    const { pathname } = new URL(req.url);
    if (!pathname.startsWith(`${base}/`)) return json({ error: "not found" }, 404);
    const refused = refuseCrossSite(req);
    if (refused) return json({ error: refused.error }, refused.status);
    if (!user) return json({ error: "You don't have access to the SQL workbench." }, 403);
    // Without a name nobody could tell afterwards who changed what.
    if (typeof user.name !== "string" || !user.name) throw new TypeError("the workbench needs user.name");

    const route = pathname.slice(base.length), { method } = req;
    const mayWrite = user.canWrite === true, isAdmin = user.isAdmin === true;
    const canWrite = mayWrite && req.headers.get(EDITING_HEADER) === "1";

    if (method === "GET" && route === "/capabilities") {
      return json({
        base, version: VERSION, canWrite, readOnly: !canWrite, canSwitch: mayWrite, snapshots: isAdmin,
        database: { name, path: name }, user: user.name,
      });
    }
    if (method === "GET" && route === "/about") return json(about(sqlite, { canWrite, embedded: true }));

    // The page's own switch. Nothing is kept here: it decides what the page sends.
    if (method === "POST" && route === "/mode") {
      const body = await readJson(req);
      const wrong = wrongDb(name, body.db);
      if (wrong) return wrong;
      if (body.write === true && !mayWrite) return json({ error: "Your access is read-only.", code: "read_only" }, 403);
      return json({ ok: true, canWrite: body.write === true });
    }

    return await handle(req, route, {
      conn, dbId: name, canWrite, origins: mayWrite, who: user.name, isAdmin, snapshots: isAdmin,
      noLimit: () => server?.timeout?.(req, 0), inUse: () => true,
    }) ?? json({ error: "not found" }, 404);
  }

  return {
    /**
     * Answer one request under `base`.
     * @param {Request} req
     * @param {object} o
     * @param {{ name: string, canWrite?: boolean, isAdmin?: boolean }|null} o.user whoever is
     *   signed in, if they may read the whole database; else null. canWrite lets them turn
     *   editing on. isAdmin lets them see and restore snapshots, and change anyone's snippets.
     * @param {import("bun").Server} [o.server] so that a slow query isn't cut off by idleTimeout
     */
    async fetch(req, { user, server } = {}) {
      let res;
      try { res = await answer(req, { user, server }); }
      catch (e) {
        console.error("workbench:", e);
        return json({ error: "The workbench had a problem. Details are in the app's log." }, 500);
      }
      if (res.ok) return res;
      // Where files are on the server is nobody's business but the operator's.
      const body = await res.json();
      return json({ ...body, error: body.error?.replaceAll(folder, "") }, res.status);
    },
    close() { sqlite.close(); sidecar.close(); },
  };
}
