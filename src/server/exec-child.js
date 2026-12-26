// The process that runs one statement. Reads a job as JSON on stdin, prints
// { status, body } as JSON on stdout, exits. Started by exec.js.
//
//   { op: "run",    dbPath, write, sql, commit, who }
//   { op: "export", dbPath, sql, format }
//
// `write` is false for a read-only user, so this process then never opens a
// writable connection at all - the boundary described in sqlite.js.

import { openSqlite } from "./sqlite.js";
import { openSidecar } from "./sidecar.js";
import { handleRun, handleExport } from "./core.js";

const job = await Bun.stdin.json();
const write = job.op === "run" && job.write === true;

// Ctrl+C in the terminal reaches this process too. Let a write finish and be
// audited rather than dying part-way.
if (write) process.on("SIGINT", () => {});

const sqlite = openSqlite({ dbPath: job.dbPath, write });
const sidecar = openSidecar(job.dbPath);
let result;
try {
  result = job.op === "export"
    ? handleExport(sqlite, job)
    : handleRun(sqlite, {
        sql: job.sql,
        commit: job.commit === true,
        canWrite: write,
        who: job.who ?? null,
        // Audited here, straight after the commit, so the record doesn't depend
        // on the server still being there to receive the answer.
        onExecute: sidecar.appendAudit,
      });
} finally {
  sqlite.close();
  sidecar.close();
}
await Bun.write(Bun.stdout, JSON.stringify(result));
