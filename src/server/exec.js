// Runs one statement in its own short-lived process (exec-child.js).
//
// bun:sqlite is synchronous, so a slow query on the server's own thread freezes
// every other request. A Worker isn't enough: terminate() can't interrupt SQLite
// mid-query, it just burns CPU unseen. A process can be killed, costs a few
// milliseconds to start, and leaves no connection state behind.
//
// Only reads are ever killed. A write is left to finish, so its outcome is
// always known.

import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

// The compiled app has no script on disk, so it starts itself (bin/compiled.js).
const SCRIPT = fileURLToPath(new URL("./exec-child.js", import.meta.url));
/* global WORKBENCH_COMPILED - defined by scripts/build.js */
const [CHILD, CWD] = typeof WORKBENCH_COMPILED !== "undefined" ? ["--run-job", "/"] : [SCRIPT, dirname(SCRIPT)];

// Reads in flight, so quitting the server doesn't orphan a runaway query.
const killable = new Set();
process.on("exit", () => { for (const c of killable) c.kill("SIGKILL"); });

/**
 * @param {object} job  see exec-child.js
 * @param {object} [o]
 * @param {boolean} [o.canKill]    true for reads: enables timeout and signal
 * @param {number} [o.timeoutMs]   0 = no limit
 * @param {string} [o.timeoutAdvice] what to do about that limit
 * @param {AbortSignal} [o.signal] aborted by Cancel, or when the browser goes away
 * @returns {Promise<{status:number, body:object, writes?:object[]}>}
 */
export async function runJob(job, { canKill = false, timeoutMs = 0, signal,
  timeoutAdvice = "Narrow the query, or raise the limit with --query-timeout <seconds>." } = {}) {
  const child = Bun.spawn([process.execPath, CHILD], {
    cwd: CWD,
    stdin: new Blob([JSON.stringify(job)]),
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false, timer = null;
  const kill = () => child.kill("SIGKILL");
  if (canKill) {
    killable.add(child);
    if (timeoutMs > 0) timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    if (signal?.aborted) kill();
    signal?.addEventListener("abort", kill, { once: true });
  }

  try {
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (timedOut) {
      return {
        status: 400,
        body: {
          error: `Stopped after ${timeoutMs / 1000}s. ${timeoutAdvice}`,
          code: "timeout",
        },
      };
    }
    try { return JSON.parse(out); } catch { /* died before answering */ }
    if (canKill && signal?.aborted) return { status: 400, body: { error: "Cancelled.", code: "cancelled" } };
    return { status: 500, body: { error: `The query process stopped unexpectedly. ${err.trim().split("\n").pop()}`.trim() } };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", kill);
    killable.delete(child);
  }
}
