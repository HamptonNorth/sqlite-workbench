// Opens a database on another machine: starts the workbench THERE, over SSH, and
// tunnels its port back here. The file is only ever touched by a process on its
// own machine, which SQLite's locking and WAL need (a network mount breaks both).
//
// One ssh process does everything, so there is one sign-in and one thing to stop:
//
//   ssh -L 127.0.0.1:<local>:127.0.0.1:<remote> <host> sqlite-workbench <file> ...
//
// It is the system's own ssh, so ~/.ssh/config, keys, the agent and known_hosts
// all apply. It runs with BatchMode: it fails rather than ask for a password.
//
// Nothing here prints or exits, so the server can use it as well as the CLI.

import { createServer } from "node:net";
import { get } from "node:http";
import { TOKEN_HEADER } from "../server/guard.js";

/** `code` is one of the keys of EXPLAIN, below. `detail` is what ssh or the remote workbench said. */
export class RemoteError extends Error {
  constructor(code, host, detail = "") {
    super(EXPLAIN[code](host, detail));
    this.name = "RemoteError";
    this.code = code;
    this.detail = detail;
  }
}

const saying = (detail) => (detail ? `\n${detail}` : "");
const EXPLAIN = {
  "bad-target": (host) => `Not a host ssh can use: ${host}`,
  "no-ssh": () => "The ssh program wasn't found on this computer.",
  "sign-in": (host, detail) => `${host} refused the sign-in. The workbench never asks for a password or passphrase, so "ssh ${host}" must work without typing one. If your key has a passphrase, load it first with ssh-add.${saying(detail)}`,
  "host-key": (host, detail) => `ssh doesn't trust ${host}'s host key. Run "ssh ${host}" in a terminal once to check it.${saying(detail)}`,
  unreachable: (host, detail) => `Could not reach ${host}.${saying(detail)}`,
  "not-installed": (host) => `sqlite-workbench isn't installed on ${host}, or isn't on the PATH there. See "Working directly on the server" in docs/OPERATIONS.md, or give its location with --remote-bin.`,
  "too-old": (host, detail) => `The sqlite-workbench on ${host} is too old for this. Update it there.${saying(detail)}`,
  database: (host, detail) => `${host} could not open the database.${saying(detail)}`,
  tunnel: (host, detail) => `Connected to ${host}, but the tunnel to it doesn't work.${saying(detail)}`,
  timeout: (host, detail) => `${host} took too long to answer.${saying(detail)}`,
  failed: (host, detail) => `The workbench on ${host} did not start.${saying(detail)}`,
  dropped: (host, detail) => `The connection to ${host} was lost.${saying(detail)}`,
  cancelled: (host) => `Connecting to ${host} was cancelled.`,
};

/**
 * Reads "host:/path", as scp does: a colon before any slash means another machine.
 * @returns {{ host: string, path: string } | null} null for a local path
 */
export function parseTarget(text, { platform = process.platform } = {}) {
  if (platform === "win32" && /^[a-z]:/i.test(text)) return null; // a drive
  const m = text.match(/^(?:([^@/:[\]]+@)?\[([^\]/]+)\]|([^/:]+)):([^]*)$/);
  return m && { host: m[3] ?? `${m[1] ?? ""}${m[2]}`, path: m[4] };
}

export const shQuote = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
/** Quoted for the remote shell, which must still expand a leading ~/ */
const remotePath = (p) => (p.startsWith("~/") ? `"$HOME"/${shQuote(p.slice(2))}` : shQuote(p));

// The command for the remote machine. It must not hold anything secret: other
// accounts there can see it. A login shell isn't used, so ~/.profile hasn't set
// up the PATH; add the places our installer and Bun use.
function remoteCommand({ path, port, write, bin, dataDir, options }) {
  const args = ["--tunnel", "--token", `--port ${port}`, write && "--write", dataDir && `--data-dir=${remotePath(dataDir)}`,
    ...options.map(shQuote), "--", remotePath(path)].filter(Boolean).join(" ");
  const program = bin ? remotePath(bin) : "sqlite-workbench";
  // sh, because the account's own shell may be something like fish.
  return `exec sh -c ${shQuote([
    'PATH="$PATH:$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin"; export PATH',
    `command -v ${program} >/dev/null 2>&1 || { echo "${NOT_INSTALLED}" >&2; exit 127; }`,
    `exec ${program} ${args}`,
  ].join("\n"))}`;
}
const NOT_INSTALLED = "sqlite-workbench: not installed";

const sshArgs = (host, localPort, remotePort, command) => [
  "-T", "-a", "-x",                       // no terminal, agent or X11 forwarding
  "-S", "none",                           // a shared connection would outlive us, and keep the tunnel
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=15",
  "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", // notice a dead link within a minute
  "-o", "ExitOnForwardFailure=yes",
  "-o", "RemoteCommand=none",             // one set in ~/.ssh/config would clash with ours
  "-o", "LogLevel=INFO",                  // errors are read below, so don't let the config hide them
  "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
  "--", host, command,
];

// What went wrong, from what ssh and the remote workbench wrote. ssh itself exits
// with 255; any other status came from the remote command.
function explain(host, code, text) {
  const ours = text.match(/^error: (.*)$/m)?.[1];
  if (text.includes(NOT_INSTALLED)) return new RemoteError("not-installed", host);
  if (/Unknown option/i.test(text)) return new RemoteError("too-old", host, text.match(/^.*Unknown option[^.\n]*/im)[0]);
  if (code !== 255) return new RemoteError(/database|not a file/.test(ours) ? "database" : "failed", host, ours ?? text);
  if (/host key|HOST IDENTIFICATION/i.test(text)) return new RemoteError("host-key", host, text);
  if (/Permission denied|Too many authentication failures/i.test(text)) return new RemoteError("sign-in", host, text);
  if (/forwarding/i.test(text)) return new RemoteError("tunnel", host, text);
  return new RemoteError("unreachable", host, text);
}

const freePort = () => new Promise((ok, fail) => {
  const s = createServer().once("error", fail);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); });
});
// Below the range systems hand out by themselves, so rarely taken.
const guessPort = () => 20_000 + Math.floor(Math.random() * 12_000);

// Not fetch: that would send the request, and the secret, to a proxy if HTTP_PROXY is set.
const getJson = (url, headers, signal) => new Promise((ok, fail) => {
  get(url, { headers, signal, agent: false }, (res) => {
    let text = "";
    res.setEncoding("utf8").on("data", (d) => { text += d; }).on("error", fail).on("end", () => {
      let body = {};
      try { body = JSON.parse(text); } catch { /* an error page */ }
      ok({ status: res.statusCode, body });
    });
  }).on("error", fail);
});

const BEAT_MS = 30_000; // see --tunnel in bin/cli.js

/**
 * Start the workbench on `host` and connect to it. Resolves once it answers.
 * @param {object} opts
 * @param {string} opts.host        anything "ssh <host>" accepts
 * @param {string} opts.path        the database there; relative to the home folder, or ~/...
 * @param {boolean} [opts.write]    start with editing on
 * @param {number} [opts.localPort] this end of the tunnel; any free one by default
 * @param {string} [opts.dataDir]   as --data-dir, a folder on the remote machine
 * @param {string[]} [opts.options] more options for the remote workbench
 * @param {string} [opts.bin]       the workbench's path there, if it isn't on the PATH
 * @param {string} [opts.ssh]       the ssh program; SWB_SSH overrides it, for testing
 * @param {number} [opts.timeoutMs] for the whole of connecting
 * @param {AbortSignal} [opts.signal] gives up connecting. Once connected, use close()
 * @returns {Promise<{ host: string, path: string, origin: string, pageUrl: string, headers: Record<string, string>,
 *   version: string, closed: Promise<RemoteError|null>, close: () => Promise<void> }>}
 *   `origin` is the tunnel's address, `headers` go with each API call, and `pageUrl`
 *   opens the page with its secret. `closed` settles when the connection ends: with
 *   null after close(), or an error if it dropped by itself.
 * @throws {RemoteError}
 */
export async function connectRemote(opts) {
  const { host, path, localPort, timeoutMs = 45_000, signal } = opts;
  if (!host || host.startsWith("-") || /[\s\0]/.test(host)) throw new RemoteError("bad-target", host);
  if (!path) throw new RemoteError("database", host, "No path given.");
  const limit = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, limit]) : limit;
  for (let tries = 1; ; tries++) {
    try {
      return await attempt({ ...opts, localPort: localPort || await freePort(), remotePort: guessPort() }, stop, () => signal?.aborted);
    } catch (e) {
      // Another program had the port, at either end.
      const taken = /port \d+ in use|EADDRINUSE/i.test(e.detail) || (!localPort && /cannot listen to port|Address already in use/i.test(e.detail));
      if (!taken || tries === 4) throw e;
    }
  }
}

async function attempt({ host, path, localPort, remotePort, write = false, dataDir, options = [], bin, ssh }, stop, cancelled) {
  const command = remoteCommand({ path, port: remotePort, write, bin, dataDir, options });
  if (stop.aborted) throw new RemoteError(cancelled() ? "cancelled" : "timeout", host);
  let child;
  try {
    // Detached, so that Ctrl+C in the terminal leaves it to close() to end in order.
    child = Bun.spawn([process.env.SWB_SSH || ssh || "ssh", ...sshArgs(host, localPort, remotePort, command)],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true, env: process.env });
  } catch (e) { throw new RemoteError("no-ssh", host, e.message); }

  // The remote workbench stops when its input ends, which happens however we or
  // the link die. A beat now and then covers a link that is cut without a word.
  const send = (f) => { try { Promise.resolve(f()).catch(() => {}); } catch { /* it has gone */ } };
  const beat = setInterval(() => send(() => { child.stdin.write("\n"); return child.stdin.flush(); }), BEAT_MS);
  let closing;
  const close = () => closing ??= (async () => {
    clearInterval(beat);
    send(() => child.stdin.end());
    for (const sig of ["SIGTERM", "SIGKILL"]) {
      if (await Promise.race([child.exited.then(() => true), Bun.sleep(3000)])) return;
      child.kill(sig);
    }
    await child.exited;
  })();

  let errors = "";
  const readErrors = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) {
      // Keep the end, without anything that could drive a terminal.
      errors = (errors + decoder.decode(chunk, { stream: true })).replace(/[^\P{Cc}\n]/gu, "").slice(-4000);
    }
  })().catch(() => {});
  const ended = child.exited.then(async (code) => {
    clearInterval(beat);
    await Promise.race([readErrors, Bun.sleep(500)]);
    return code;
  });

  const stopped = Promise.withResolvers();
  const onStop = () => stopped.reject(new RemoteError(cancelled() ? "cancelled" : "timeout", host, errors.trim()));
  stop.addEventListener("abort", onStop, { once: true });
  const failed = ended.then((code) => { throw explain(host, code, errors.trim()); });
  for (const p of [failed, stopped.promise]) p.catch(() => {}); // may lose the race

  try {
    // Only the workbench we started can know the secret, so finding it in the
    // banner also proves that it, and no other program, has the remote port.
    const token = await Promise.race([readBanner(child.stdout, remotePort), failed, stopped.promise]);
    const origin = `http://127.0.0.1:${localPort}`;
    const headers = { [TOKEN_HEADER]: token };
    const health = await Promise.race([
      getJson(`${origin}/api/health`, headers, stop).catch((e) => { throw new RemoteError("tunnel", host, errors.trim() || e.message); }),
      failed, stopped.promise,
    ]);
    if (health.status !== 200) throw new RemoteError("database", host, health.body.error ?? "It can't be read. Check that it is a SQLite database, and that your login there may read it and its folder.");
    return {
      host, path, origin, headers, pageUrl: `${origin}/#token=${token}`, version: health.body.version, close,
      closed: ended.then(() => (closing ? null : new RemoteError("dropped", host, errors.trim()))),
    };
  } catch (e) {
    await close();
    throw e;
  } finally {
    stop.removeEventListener("abort", onStop);
  }
}

// Resolves with the secret, then keeps reading so that the remote end never blocks.
function readBanner(stdout, port) {
  const found = Promise.withResolvers(), decoder = new TextDecoder();
  const line = new RegExp(`^ *Open +http://127\\.0\\.0\\.1:${port}/#token=([A-Za-z0-9_-]+)(?=\\s)`, "m");
  (async () => {
    let text = "", done = false;
    for await (const chunk of stdout) {
      if (done) continue;
      text = (text + decoder.decode(chunk, { stream: true })).slice(-20_000);
      const token = text.match(line)?.[1];
      if (token) { done = true; text = ""; found.resolve(token); }
    }
  })().catch(() => {}); // it ended, which `failed` reports
  return found.promise;
}
