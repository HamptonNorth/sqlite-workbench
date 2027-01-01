// The project registry - the same file scripts/remote.js uses. The server reads
// it so the UI can list remote projects alongside local databases, and open them
// over SSH (see remote-session.js) or show the operator the ops commands.
//
// Resolution order: $SWB_PROJECTS, then ./projects.json, then
// ~/.config/sqlite-workbench/projects.json.

import { existsSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { homedir } from "node:os";

export function resolveRegistryPath(cwd = process.cwd()) {
  if (process.env.SWB_PROJECTS) return resolve(process.env.SWB_PROJECTS);
  const local = resolve(cwd, "projects.json");
  if (existsSync(local)) return local;
  return join(homedir(), ".config", "sqlite-workbench", "projects.json");
}

// Never throws - a missing or malformed registry is an empty one.
function readRegistry(cwd) {
  const path = resolveRegistryPath(cwd);
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, "utf8")) ?? {}; }
  catch { return {}; }
}

/** The server in what ssh is given: "me@nuc" is "nuc". */
export const serverName = (host) => host.replace(/^.*@/, "");

// The background colour chosen for a server, or for "local", this computer. Read
// each time, so an edited registry shows on reloading the page. The page checks
// that it is a colour. Null if there is none.
export function colourOf(server, cwd = process.cwd()) {
  const colour = readRegistry(cwd).colours?.[server];
  return typeof colour === "string" ? colour : null;
}

// The full raw project entry (host, remoteDb, stop, start, port) or null.
// Used to build the ops scripts - which need the stop/start commands loadProjects
// deliberately omits from its lighter listing.
export function getProject(name, cwd = process.cwd()) {
  const p = readRegistry(cwd).projects?.[name];
  if (!p || typeof p !== "object") return null;
  return { name, ...p };
}

export function loadProjects(cwd = process.cwd()) {
  const out = [];
  for (const [name, p] of Object.entries(readRegistry(cwd).projects ?? {})) {
    if (name.startsWith("//") || typeof p !== "object" || p === null) continue;
    out.push({
      name,
      host: p.host ?? null,
      remoteDb: p.remoteDb ?? null,
      port: p.port ?? null,
    });
  }
  return out;
}
