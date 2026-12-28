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

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// Never throws. No registry is an empty one, and so is one that can't be used - but
// then `problem` says why, because the person who wrote it needs to know.
function load(cwd) {
  const path = resolveRegistryPath(cwd);
  const unusable = (why) => ({ registry: {}, problem: `None of the projects or colours in ${path} are used, because ${why}` });
  if (!existsSync(path)) return process.env.SWB_PROJECTS ? unusable("there is no such file. $SWB_PROJECTS names it.") : { registry: {}, problem: null };
  let text, registry;
  try { text = readFileSync(path, "utf8"); }
  catch (e) { return unusable(`it can't be read: ${e.message}`); }
  try { registry = JSON.parse(text); }
  catch (e) { return unusable(`it isn't valid JSON: ${e.message.replace(/^JSON Parse error: /, "")}. JSON allows no // comments, and no comma after the last item.`); }
  if (!isObject(registry)) return unusable("it isn't a JSON object, { … }.");
  for (const key of ["projects", "colours"]) {
    if (registry[key] !== undefined && !isObject(registry[key])) return unusable(`"${key}" in it isn't a JSON object, { … }.`);
  }
  return { registry, problem: null };
}
const readRegistry = (cwd) => load(cwd).registry;

/** Why the registry can't be used, as a sentence to show. Null if it can, or there is none. */
export const registryProblem = (cwd = process.cwd()) => load(cwd).problem;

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
