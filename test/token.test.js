// The per-run secret (--token), for a server where other accounts can reach the port.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOKEN_HEADER } from "../src/server/guard.js";

const CLI = join(import.meta.dir, "../bin/cli.js");
let dir, db, nextPort = 18990;
const running = [];

function spawn(args, env = {}) {
  const { SSH_CONNECTION, ...clean } = process.env;   // the tests may themselves run over SSH
  const app = Bun.spawn([process.execPath, CLI, ...args], { env: { ...clean, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  running.push(app);
  return app;
}

/** Start it, and read the address it prints, as the connect command does. */
async function start(args = [], env) {
  const app = spawn([db, "--write", "--port", String(nextPort++), ...args], env);
  let text = "";
  for await (const chunk of app.stdout) {
    text += new TextDecoder().decode(chunk);
    const url = text.match(/Open +(http:\S+)\s/)?.[1];
    if (url) { const u = new URL(url); return { origin: u.origin, token: new URLSearchParams(u.hash.slice(1)).get("token") }; }
  }
  throw new Error(`did not start: ${text}${await new Response(app.stderr).text()}`);
}
const rowCount = () => {
  const d = new Database(db, { readonly: true });
  try { return d.query("SELECT count(*) AS n FROM t").get().n; } finally { d.close(); }
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "swb-token-"));
  db = join(dir, "app.db");
  const d = new Database(db);
  d.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1), (2)");
  d.close();
});
afterAll(() => {
  for (const app of running) app.kill();
  rmSync(dir, { recursive: true, force: true });
});

describe("with --token", () => {
  let origin, token;
  beforeAll(async () => { ({ origin, token } = await start(["--token"])); });
  const get = (path, headers = {}) => fetch(`${origin}${path}`, { headers });
  const run = (sql, headers = {}) => fetch(`${origin}/api/run`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ sql, commit: true }),
  });

  it("refuses every API route without the secret, even harmless ones", async () => {
    for (const path of ["/api", "/api/health", "/api/capabilities", "/api/about", "/api/databases", "/api/tables", "/api/catalog",
      "/api/schema/t", "/api/snapshots", "/api/snippets", "/api/window", "/api/nonesuch"]) {
      const res = await get(path);
      expect([path, res.status]).toEqual([path, 401]);
      expect((await res.json()).code).toBe("token");
    }
  });

  it("refuses a write without it, and changes nothing", async () => {
    expect((await run("DELETE FROM t")).status).toBe(401);
    expect(rowCount()).toBe(2);
  });

  it("refuses a wrong secret, and the right one anywhere but the header", async () => {
    for (const wrong of ["", "x", token.slice(1), `${token}x`, "x".repeat(token.length)]) {
      expect((await get("/api/tables", { [TOKEN_HEADER]: wrong })).status).toBe(401);
    }
    expect((await get(`/api/tables?token=${token}`)).status).toBe(401);
    expect((await get("/api/tables", { cookie: `token=${token}` })).status).toBe(401);
  });

  it("accepts the secret, also through a tunnel from another local port", async () => {
    const key = { [TOKEN_HEADER]: token };
    expect((await get("/api/health", key)).status).toBe(200);
    // What the browser sends when its end of the tunnel is port 5555.
    const res = await run("INSERT INTO t VALUES (3)", { ...key, host: "127.0.0.1:5555", origin: "http://127.0.0.1:5555" });
    expect((await res.json()).committed).toBe(true);
    expect(rowCount()).toBe(3);
  });

  it("still refuses another website that has the secret", async () => {
    expect((await run("DELETE FROM t", { [TOKEN_HEADER]: token, origin: "https://evil.example" })).status).toBe(403);
  });

  it("serves the page without it, but not the secret or any data", async () => {
    const res = await get("/");
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain("<sqlite-workbench");
    expect(page).not.toContain(token);
  });

  it("doesn't tell the About box the secret", async () => {
    expect(await (await get("/api/about", { [TOKEN_HEADER]: token })).text()).not.toContain(token);
  });
});

describe("when there is a secret", () => {
  it("is off for ordinary local use", async () => {
    const { origin, token } = await start();
    expect(token).toBe(null);
    expect((await fetch(`${origin}/api/tables`)).status).toBe(200);
  });

  it("is on when started over SSH, and different each time", async () => {
    const ssh = { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22" };
    const [a, b] = [await start([], ssh), await start([], ssh)];
    expect(a.token.length).toBeGreaterThan(40);
    expect(a.token).not.toBe(b.token);
    expect((await fetch(`${a.origin}/api/tables`)).status).toBe(401);
    expect((await start(["--no-token"], ssh)).token).toBe(null);
  });

  it("won't be passed to the app window's browser, whose arguments anyone can read", async () => {
    // Without a terminal the app shows its errors in a dialog, which waits for someone
    // to press OK. So nothing but stand-ins on the PATH.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const name of ["kdialog", "zenity"]) writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/shown"\n`, { mode: 0o755 });
    const app = spawn(["--app", "--token", db], { PATH: bin });
    expect(await app.exited).toBe(1);
    expect(readFileSync(join(dir, "shown"), "utf8")).toContain("--app can't be combined with --token");
  });
});
