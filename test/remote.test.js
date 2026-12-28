// The remote edit flow, run for real - scripts/remote.js and the bash script it
// generates - against a stand-in ssh and scp that work on a local "server"
// folder. The point throughout: a commit that exists only in the server's -wal
// must survive, or the flow must stop before touching anything.

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
let dir, server, live, env;

const rows = (path) => {
  const d = new Database(path);
  try { return d.query("SELECT v FROM t ORDER BY rowid").all().map((r) => r.v); } finally { d.close(); }
};

function executable(path, text) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

// A WAL database whose writer was killed. "base" is in the main file; "in wal"
// is committed but only in the -wal.
function killedService(path) {
  const code = `
    import { Database } from "bun:sqlite";
    const d = new Database(process.argv[1]);
    d.run("PRAGMA journal_mode = WAL");
    d.run("PRAGMA wal_autocheckpoint = 0");
    d.run("CREATE TABLE t (v TEXT)");
    d.run("INSERT INTO t VALUES ('base')");
    d.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
    d.run("INSERT INTO t VALUES ('in wal')");
    process.kill(process.pid, "SIGKILL");`;
  Bun.spawnSync([process.execPath, "-e", code, path]);
  expect(existsSync(`${path}-wal`)).toBe(true);
}

// A rollback-journal database whose writer was killed in the middle of a large
// transaction: half-written pages in the main file, the originals in -journal.
function killedMidWrite(path) {
  const code = `
    import { Database } from "bun:sqlite";
    const d = new Database(process.argv[1]);
    d.run("CREATE TABLE t (v TEXT)");
    d.run("INSERT INTO t VALUES ('base')");
    d.run("CREATE TABLE big (n INTEGER PRIMARY KEY, x TEXT)");
    d.run("WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 2000) INSERT INTO big SELECT n, printf('%0500d', 0) FROM s");
    d.run("PRAGMA cache_size = 5");
    d.run("BEGIN");
    d.run("UPDATE t SET v = 'uncommitted'");
    d.run("UPDATE big SET x = printf('%0500d', 1)");
    process.kill(process.pid, "SIGKILL");`;
  Bun.spawnSync([process.execPath, "-e", code, path]);
  expect(statSync(`${path}-journal`).size).toBeGreaterThan(0);
}

const halfWritten = (path) => {
  const d = new Database(path);
  try { return d.query("SELECT count(*) AS n FROM big WHERE x LIKE '%1'").get().n; } finally { d.close(); }
};

// Stands in for the workbench: commits one row and dies without checkpointing,
// so the edit itself is only in the local copy's -wal.
const EDITOR = `
  import { Database } from "bun:sqlite";
  const d = new Database(process.argv[2]);
  d.run("PRAGMA wal_autocheckpoint = 0");
  d.run("INSERT INTO t VALUES ('edited')");
  if (process.env.DURING_EDIT) Bun.spawnSync(["sh", "-c", process.env.DURING_EDIT]);
  console.log("EDITED");
  if (!process.argv.includes("--port")) process.exit(0);
  process.on("SIGINT", () => process.exit(0));
  setInterval(() => {}, 1000);`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "swb-remote-"));
  server = join(dir, "server dir");
  live = join(server, "app.sqlite");
  // The scripts write to ./data beside themselves, so run them from a copy.
  for (const f of ["scripts/remote.js", "src/server/opsplan.js"]) cpSync(join(ROOT, f), join(dir, f));
  for (const d of ["bin", "data", "fake", "home"]) mkdirSync(join(dir, d));
  mkdirSync(server);
  writeFileSync(join(dir, "bin/cli.js"), EDITOR);
  const home = join(dir, "home");
  executable(join(dir, "fake/ssh"), `#!/bin/sh\n[ "$1" = -t ] && shift\nshift\ncd "${home}" && exec sh -c "$1"\n`);
  executable(join(dir, "fake/sudo"), `#!/bin/sh\necho "$@" >> "${dir}/sudo.log"\nexec "$@"\n`);
  executable(join(dir, "fake/scp"), `#!/bin/sh
case "$2" in h:*) [ -z "$FAIL_UPLOAD" ] || exit 1 ;; esac
at() { case "$1" in h:/*) echo "\${1#h:}" ;; h:*) echo "${home}/\${1#h:}" ;; *) echo "$1" ;; esac; }
exec cp "$(at "$1")" "$(at "$2")"\n`);
  env = { ...process.env, PATH: `${join(dir, "fake")}:${dirname(process.execPath)}:${process.env.PATH}`, SWB_PROJECTS: join(dir, "projects.json") };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function register(extra = {}) {
  writeFileSync(env.SWB_PROJECTS, JSON.stringify({ projects: { app: { host: "h", remoteDb: live, stop: "true", start: "true", ...extra } } }));
}

async function finish(proc, out = "") {
  const err = new Response(proc.stderr).text();
  for await (const chunk of proc.stdout) {
    out += Buffer.from(chunk).toString();
    if (proc.stdin && out.includes("EDITED")) { proc.stdin.write("\n"); proc.stdin.end(); proc.stdin = null; }
  }
  return { code: await proc.exited, out: out + await err };
}

const flows = {
  "remote.js": (more) => {
    const p = Bun.spawn([process.execPath, "scripts/remote.js", "edit", "app", "--yes"], { cwd: dir, env: { ...env, ...more }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    return finish({ stdin: p.stdin, stdout: p.stdout, stderr: p.stderr, exited: p.exited });
  },
  "the generated script": (more) => {
    const made = Bun.spawnSync([process.execPath, "scripts/remote.js", "edit", "app", "--script"], { cwd: dir, env });
    writeFileSync(join(dir, "edit.sh"), made.stdout);
    return finish(Bun.spawn(["bash", "edit.sh"], { cwd: dir, env: { ...env, ...more }, stdout: "pipe", stderr: "pipe" }));
  },
};

for (const [name, edit] of Object.entries(flows)) {
  describe(`remote edit with ${name}`, () => {
    for (const sudo of [false, true]) {
      test(`keeps commits that are only in the -wal${sudo ? " (sudo)" : ""}`, async () => {
        killedService(live);
        register({ sudo });
        const { code, out } = await edit();
        expect(out).toContain("Done");
        expect(code).toBe(0);
        expect(rows(live)).toEqual(["base", "in wal", "edited"]);
        const backup = readdirSync(server).find((f) => /\.bak-[^-].*(?<!-wal|-shm)$/.test(f));
        expect(rows(join(server, backup))).toEqual(["base", "in wal"]);
        expect(readdirSync(join(dir, "home"))).toEqual([]);
        expect(existsSync(join(dir, "sudo.log"))).toBe(sudo);
      });
    }

    for (const sudo of [false, true]) {
      test(`rolls back a transaction cut short by a kill${sudo ? " (sudo)" : ""}`, async () => {
        killedMidWrite(live);
        register({ sudo });
        const { code, out } = await edit();
        expect(out).toContain("Done");
        expect(code).toBe(0);
        expect(existsSync(`${live}-journal`)).toBe(false);
        expect(rows(live)).toEqual(["base", "edited"]);
        expect(halfWritten(live)).toBe(0);
        const backup = join(server, readdirSync(server).find((f) => f.includes(".bak-") && !f.endsWith("-journal")));
        expect(rows(backup)).toEqual(["base"]);
        expect(halfWritten(backup)).toBe(0);
      });
    }

    test("accepts the spent journal that journal_mode = PERSIST leaves", async () => {
      const d = new Database(live);
      d.run("PRAGMA journal_mode = PERSIST");
      d.run("CREATE TABLE t (v TEXT)");
      d.run("INSERT INTO t VALUES ('base')");
      d.close();
      expect(statSync(`${live}-journal`).size).toBeGreaterThan(0);
      register();
      expect((await edit()).code).toBe(0);
      expect(rows(live)).toEqual(["base", "edited"]);
    });

    // Such a journal ends with the super-journal's name, length, checksum and
    // the journal magic. Without that file SQLite drops the journal unread.
    test("stops at a journal shared with other attached databases", async () => {
      killedMidWrite(live);
      appendFileSync(`${live}-journal`, Buffer.from("d9d505f920a163d7", "hex"));
      const before = readFileSync(live);
      register();
      const { code, out } = await edit();
      expect(code).not.toBe(0);
      expect(out).toContain("more than one database");
      expect(readFileSync(live).equals(before)).toBe(true);
      expect(existsSync(`${live}-journal`)).toBe(true);
    });

    test("still works when the service stopped cleanly", async () => {
      killedService(live);
      rows(live); // opening and closing it checkpoints
      register();
      expect((await edit()).code).toBe(0);
      expect(rows(live)).toEqual(["base", "in wal", "edited"]);
    });

    test("refuses to upload when only the -wal changed during the edit", async () => {
      killedService(live);
      register();
      const { code, out } = await edit({ DURING_EDIT: `printf x >> '${live}-wal'` });
      expect(code).not.toBe(0);
      expect(out).toMatch(/remote.* changed since download/i);
      expect(rows(live)).toEqual(["base", "in wal"]);
    });

    test("a failed upload leaves the database and its -wal alone", async () => {
      killedService(live);
      register();
      expect((await edit({ FAIL_UPLOAD: "1" })).code).not.toBe(0);
      expect(rows(live)).toEqual(["base", "in wal"]);
    });

    test("stops at a symlink, or a file it can't read", async () => {
      killedService(live);
      const link = join(dir, "link.sqlite");
      symlinkSync(live, link);
      register({ remoteDb: link });
      const linked = await edit();
      expect(linked.code).not.toBe(0);
      expect(linked.out).toContain("symlink");
      register({ remoteDb: join(server, "missing.sqlite") });
      expect((await edit()).code).not.toBe(0);
      expect(rows(live)).toEqual(["base", "in wal"]);
    });
  });
}
