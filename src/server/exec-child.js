// The process that runs one statement. Reads a job as JSON on stdin, prints
// { status, body, writes } as JSON on stdout, exits. Started by exec.js.
//
//   { op: "run",    dbPath, write, sql, params, commit, who, origins }
//   { op: "edit",   dbPath, write, table, key, edits, deletes, inserts, commit, who }
//   { op: "export", dbPath, sql, params, format }
//   { op: "compare", dbPath, file }          a snapshot with the database now
//   { op: "restore", dbPath, write, file, who }
//
// `write` is false for a read-only user, so this process then never opens a
// writable connection at all - the boundary described in sqlite.js.

import { openSqlite } from "./sqlite.js";
import { openSidecar } from "./sidecar.js";
import { handleRun, handleEdit, handleExport, handleCompareSnapshot, handleRestore } from "./core.js";

const job = await Bun.stdin.json();
const write = ["run", "edit", "restore"].includes(job.op) && job.write === true;

// Ctrl+C in the terminal reaches this process too. Let a write finish and be
// audited rather than dying part-way.
if (write) process.on("SIGINT", () => {});

const sqlite = openSqlite({ dbPath: job.dbPath, write });
const sidecar = openSidecar(job.dbPath);
const writes = [];   // what was audited, for the app the workbench is part of
const by = {
  canWrite: write,
  who: job.who ?? null,
  // Audited here, straight after the commit, so the record doesn't depend on the
  // server still being there to receive the answer.
  onExecute: (w) => { writes.push(w); sidecar.appendAudit(w); },
};
const commit = job.commit === true;
let result;
try {
  switch (job.op) {
    case "export": result = handleExport(sqlite, job); break;
    case "compare": result = handleCompareSnapshot(sqlite, { file: job.file, log: sidecar.snapshotLog() }); break;
    case "restore": result = await handleRestore(sqlite, { file: job.file, log: sidecar.snapshotLog(), ...by }); break;
    case "edit": result = handleEdit(sqlite, { table: job.table, key: job.key, edits: job.edits, deletes: job.deletes, inserts: job.inserts, commit, ...by }); break;
    default: result = handleRun(sqlite, { sql: job.sql, params: job.params, commit, origins: write || job.origins === true, ...by });
  }
} finally {
  sqlite.close();
  sidecar.close();
}
await Bun.write(Bun.stdout, JSON.stringify({ ...result, writes }));
