// The project registry - the same file scripts/remote.js uses. The server reads
// it so the UI can list projects alongside local databases. One with a "db" is a
// file on this computer. One with a "host" is opened over SSH (see remote-session.js),
// or the operator is shown the ops commands.
//
// Resolution order: $SWB_PROJECTS, then ./projects.json, then
// ~/.config/sqlite-workbench/projects.json.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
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

// A local project's database, in full. Relative to the registry, and ~/ is home.
function localDb(project, cwd) {
  const { db } = project ?? {};
  if (typeof db !== "string" || !db) return null;
  return db.startsWith("~/") ? join(homedir(), db.slice(2)) : resolve(dirname(resolveRegistryPath(cwd)), db);
}

/** The path of a local project's database. Null for a remote project, or none of that name. */
export const projectDb = (name, cwd = process.cwd()) => localDb(getProject(name, cwd), cwd);

// The same file can be reached by a link, or another spelling of its path.
const realPath = (path) => { try { return realpathSync(path); } catch { return resolve(path); } };

/** The local project whose database this is. Null if it isn't one's. */
export function projectAt(path, cwd = process.cwd()) {
  const real = realPath(path);
  const found = Object.entries(readRegistry(cwd).projects ?? {}).find(([, p]) => {
    const db = localDb(p, cwd);
    return db && realPath(db) === real;
  });
  return found ? found[0] : null;
}

/** Whether a project is marked to be looked at only. Anything but false counts, such as "yes". */
export const isLocked = (project) => project?.readOnly !== undefined && project.readOnly !== false;

/**
 * Why a database here may not be changed, as a sentence to show. Null if it may.
 * It goes by the file, so the lock holds however that was opened. And a registry
 * with a mistake in it might hold a lock, so then nothing may be changed.
 */
export function whyLocked(path, cwd = process.cwd()) {
  const { registry, problem } = load(cwd);
  if (problem) return `Editing is off until this is fixed. ${problem}`;
  const real = realPath(path);
  for (const [name, p] of Object.entries(registry.projects ?? {})) {
    const db = localDb(p, cwd);
    if (db && isLocked(p) && realPath(db) === real) return lockNote(name);
  }
  return null;
}
export const lockNote = (name) => `"${name}" is set to read-only in projects.json.`;

const SCHEME = "sqlite-workbench:";
/**
 * The project a link names: sqlite-workbench://<name>. Any web page can hold such a
 * link, so a name is all it may give: never a path, a server, SQL or an option.
 * @returns {string|null} null if it isn't a link
 */
export function projectInLink(text) {
  if (!text.toLowerCase().startsWith(SCHEME)) return null;
  const name = text.slice(SCHEME.length).replace(/^\/\//, "").replace(/\/$/, "");
  try { return decodeURIComponent(name); } catch { return name; }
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
      local: localDb(p, cwd) !== null,
    });
  }
  return out;
}
