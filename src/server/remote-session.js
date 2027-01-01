// A database open on another computer. The page stays on this server's address and
// this passes its API requests on, through the SSH tunnel that connectRemote() holds
// open. So the menu and the app window carry on working, and the secret of the
// workbench at the other end never reaches the browser.

import { request } from "node:http";
import { posix } from "node:path";
import { serverName } from "./registry.js";
import { VERSION } from "./version.js";

const refusal = (error, code) => ({ status: code === "db_changed" ? 409 : 502, body: { error, code } });

// Not fetch: Bun's sends plain http through HTTP_PROXY, even for 127.0.0.1, and the
// secret with it. The whole reply is read before any is passed on, so that a
// connection lost half-way is an error and not an empty answer.
function call(url, { method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, signal, agent: false, headers: {
      ...headers, ...(body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }) } }, (res) => {
      const parts = [];
      res.on("data", (part) => parts.push(part));
      res.on("error", reject);
      res.on("aborted", () => reject(new Error("the reply was cut short")));
      res.on("end", () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(parts).toString("utf8")) }); }
        catch { reject(new Error("the reply was cut short")); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * @param {object} project  its entry in the registry: { name, host, remoteDb }
 * @param {object} link     what connectRemote() resolved to
 * @returns {Promise<object>} the session. Rejects, with the link closed, if the
 *   workbench at the other end can't be used from this page.
 */
export async function openSession(project, link) {
  const server = serverName(project.host);
  const lostSignal = new AbortController();
  const saving = new Set();   // requests that change data, still under way
  let lost = null;            // why the connection dropped, once it has
  let closing = null;
  let caps;

  link.closed.then((e) => {
    if (closing) return;
    lost = e?.message ?? `The connection to ${server} was closed.`;
    lostSignal.abort();
  });

  const send = (method, route, body, signal) =>
    call(`${link.origin}/api${route}`, { method, headers: link.headers, signal, body: body === undefined ? undefined : JSON.stringify(body) });

  try {
    // The page and the API it calls are one program: a mismatch could misread a change.
    if (link.version !== VERSION) {
      throw Object.assign(new Error(`${server} has version ${link.version} of the workbench, and this is ${VERSION}. Install ${VERSION} there, or update this one.`), { code: "version" });
    }
    const reply = await send("GET", "/capabilities", undefined, lostSignal.signal);
    if (reply.status !== 200) throw new Error(reply.body.error || `The workbench on ${server} answered with HTTP ${reply.status}.`);
    caps = reply.body;
  } catch (e) {
    closing = link.close();
    await closing;
    throw e;
  }

  const path = caps.database.path;
  // Two servers can hold the same path, so the host is part of which database it is.
  const database = { name: `${server}: ${posix.basename(path)}`, path: `${project.host}:${path}` };

  return {
    project: project.name,
    server,
    database,
    get lost() { return lost; },

    /** What the page may do. Still answers once the connection is lost, so a reload works. */
    async capabilities() {
      if (!lost) {
        const reply = await send("GET", "/capabilities", undefined, lostSignal.signal).catch(() => null);
        if (reply?.status === 200) caps = reply.body;
      }
      return { ...caps, canWrite: caps.canWrite && !lost, readOnly: !caps.canWrite || !!lost, canSwitch: caps.canSwitch && !lost, database,
        remote: { project: project.name, server, lost } };
    },

    /**
     * Pass one request on.
     * @param {AbortSignal} signal  the page went away
     */
    async forward(method, route, body, signal) {
      if (body?.db !== undefined) {
        if (body.db !== database.path) {
          return refusal(`Not run: the workbench is now connected to ${database.name}, switched from another window. Reload the page.`, "db_changed");
        }
        body = { ...body, db: path };
      }
      if (lost) return refusal(`Not run: the connection to ${server} was lost.`, "remote_lost");

      // Like a local one, a change is left to finish whatever the page does.
      const saves = body?.commit === true || route === "/snapshots/restore";
      const sent = send(method, route, body, saves ? lostSignal.signal : AbortSignal.any([lostSignal.signal, signal]));
      if (saves) saving.add(sent);
      try {
        const reply = await sent;
        if (route === "/about" && reply.body.details) reply.body.details.unshift(["Connected to", `${project.host}, over SSH`]);
        return reply;
      } catch (e) {
        const what = lost ? `The connection to ${server} was lost` : `The workbench on ${server} didn't answer (${e.message})`;
        return refusal(saves
          ? `${what} while a change was being saved. It may or may not have been saved: check before you try it again.`
          : `${what}.`, lost ? "remote_lost" : "remote_failed");
      } finally { saving.delete(sent); }
    },

    /** Lets a change being saved finish, then disconnects. */
    close() {
      return closing ??= Promise.allSettled(saving).then(() => link.close());
    },
  };
}
