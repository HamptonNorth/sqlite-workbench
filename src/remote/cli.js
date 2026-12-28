// sqlite-workbench host:/path/app.db - the terminal's side of connect.js.

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { connectRemote } from "./connect.js";
import { colourOf, registryProblem, serverName } from "../server/registry.js";
import { VERSION } from "../server/version.js";

// Other accounts on this computer can read a browser's arguments, so don't put the
// secret there: give a throwaway address, good for one visit, that leads to it.
function throwaway(url) {
  const path = `/${randomBytes(16).toString("hex")}`;
  return new Promise((ok, fail) => {
    const server = createServer((req, res) => {
      if (req.url !== path) { res.writeHead(404).end(); return; }
      res.writeHead(302, { location: url, "cache-control": "no-store", connection: "close" }).end();
      server.close();
    }).once("error", fail);
    server.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${server.address().port}${path}`));
  });
}

// The page comes from the other machine, which doesn't know what we call it here, nor
// the colour chosen for it. Say so in the address, beside the secret.
function withPlace(url, host) {
  const server = serverName(host), colour = colourOf(server);
  return `${url}&${new URLSearchParams({ server, ...(colour && { colour }) })}`;
}

// The person's usual browser. Not on a server, where nobody would see it.
async function openPage(url) {
  const [cmd, ...args] = { darwin: ["open"], win32: ["rundll32", "url.dll,FileProtocolHandler"] }[process.platform] ?? ["xdg-open"];
  if (cmd === "xdg-open" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  try {
    Bun.spawn([cmd, ...args, await throwaway(url)], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true }).unref();
    return true;
  } catch { return false; }
}

/** Runs until Ctrl+C or the connection ends. @returns {Promise<number>} the exit status */
export async function runRemote({ open = true, ...opts }) {
  const { host, path, write } = opts;
  const quit = new AbortController();
  let remote;
  const onSignal = () => { quit.abort(); remote?.close(); };
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, onSignal);

  console.log(`\n  Connecting to ${host} …`);
  try {
    remote = await connectRemote({ ...opts, signal: quit.signal });
  } catch (e) {
    if (quit.signal.aborted) return 0;
    console.error(`error: ${e.message}`);
    return 1;
  }
  if (quit.signal.aborted) { await remote.close(); return 0; }

  const pageUrl = withPlace(remote.pageUrl, host);
  const opened = open && await openPage(pageUrl);
  console.log("");
  console.log(`  sqlite-workbench  v${remote.version} on ${host}${remote.version === VERSION ? "" : `  (v${VERSION} here)`}`);
  console.log("");
  console.log(`  ✓ Connected to ${host}:${path}`);
  console.log("");
  console.log(`  Mode   ${write ? "read / write  (editing enabled)" : "read-only  (switch to editing in the page, or start with --write)"}`);
  console.log(`  Open   ${pageUrl}   ← ${opened ? "opening in your browser" : "open this in your browser"}`);
  const problem = registryProblem();   // or the colour would be missing without a word
  if (problem) console.log(`  Note   ⚠ ${problem}`);
  console.log(`  Note   This works on the live file on ${host}, not on a copy. Keep the address private: it lets its holder in.`);
  console.log("");
  console.log(`  Press Ctrl+C to stop, here and on ${host}.`);
  console.log("");

  const dropped = await remote.closed;
  if (!dropped) return 0;
  console.error(`error: ${dropped.message}`);
  return 1;
}
