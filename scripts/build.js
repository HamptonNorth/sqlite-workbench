// Compiles the workbench to dist/sqlite-workbench, one file that needs no Bun, for Linux.
//   bun run build             extra options go to "bun compile", for example --no-aot
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundleClient } from "../src/server/client-bundle.js";

if (process.platform !== "linux") {
  console.error("The compiled app is for Linux only. Elsewhere, run it from source: bun run start");
  process.exit(1);
}

const cwd = join(import.meta.dir, "..");
const client = join(cwd, "dist/client");
rmSync(client, { recursive: true, force: true });
mkdirSync(client, { recursive: true });
for (const [name, text] of await bundleClient()) writeFileSync(join(client, name), text);

// For the About box. "+" means there were changes that aren't in that commit.
const git = (...args) => { const r = Bun.spawnSync(["git", ...args], { cwd }); return r.exitCode === 0 ? r.stdout.toString().trim() : null; };
const commit = git("rev-parse", "--short", "HEAD");
const build = { date: new Date().toISOString(), commit: commit ? commit + (git("status", "--porcelain") ? "+" : "") : "unknown" };

const { exitCode } = Bun.spawnSync(
  [process.execPath, "compile", "--trim", "--define", "WORKBENCH_COMPILED=true",
    "--define", `WORKBENCH_BUILD=${JSON.stringify(build)}`, "--asset", "dist/client",
    "--outfile", "dist/sqlite-workbench", ...process.argv.slice(2), "bin/compiled.js"],
  { cwd, stdout: "inherit", stderr: "inherit" });
rmSync(client, { recursive: true, force: true });
process.exit(exitCode);
