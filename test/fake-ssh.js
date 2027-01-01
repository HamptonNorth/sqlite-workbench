#!/usr/bin/env bun
// Stands in for ssh in tests (SWB_SSH): runs the "remote" command on this machine
// and forwards the port, as "ssh -L" does. Some host names act out a failure, with
// the words the real OpenSSH uses.
//
//   FAKE_SSH_HOME  the remote home folder
//   FAKE_SSH_BIN   a folder put on the remote PATH
//   FAKE_SSH_LOG   a file to note { args, pid } in

import { appendFileSync } from "node:fs";
import { connect, createServer } from "node:net";

const args = process.argv.slice(2);
const at = args.indexOf("--"), [host, command] = args.slice(at + 1);
const [, localPort, , remotePort] = args[args.indexOf("-L") + 1].split(":");
const fail = (text) => { console.error(text); process.exit(255); };
if (process.env.FAKE_SSH_LOG) appendFileSync(process.env.FAKE_SSH_LOG, `${JSON.stringify({ args, pid: process.pid })}\n`);

if (host === "denied") fail("me@denied: Permission denied (publickey,password).");
if (host === "stranger") fail("No ED25519 host key is known for stranger and you have requested strict checking.\nHost key verification failed.");
if (host === "nowhere") fail("ssh: Could not resolve hostname nowhere: Name or service not known");
if (host === "silent") await Bun.sleep(60_000);

if (host !== "no-tunnel") {
  const tunnel = createServer((near) => {
    const far = connect(Number(remotePort), "127.0.0.1");
    near.pipe(far).pipe(near);
    for (const s of [near, far]) s.on("error", () => { near.destroy(); far.destroy(); });
  });
  tunnel.on("error", () => fail(`bind [127.0.0.1]:${localPort}: Address already in use\nchannel_setup_fwd_listener_tcpip: cannot listen to port: ${localPort}\nCould not request local forwarding.`));
  await new Promise((ok) => tunnel.listen(Number(localPort), "127.0.0.1", ok));
}

const env = { HOME: process.env.FAKE_SSH_HOME, PATH: `${process.env.FAKE_SSH_BIN}:/usr/bin:/bin`, SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 22" };
const child = Bun.spawn(["/bin/sh", "-c", command], { cwd: env.HOME, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
