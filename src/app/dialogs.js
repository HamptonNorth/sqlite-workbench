// Native dialogs for the app, which may have no terminal: kdialog on KDE, zenity elsewhere.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { configDir } from "./paths.js";

const TITLE = "SQLite Workbench";
const PATTERNS = "*.db *.db3 *.sqlite *.sqlite3";

const TOOLS = {
  kdialog: {
    open: (folder) => ["--title", `${TITLE}: open a database`, "--getopenfilename", folder, `SQLite databases (${PATTERNS})\nAll files (*)`],
    error: (text) => ["--title", TITLE, "--error", text],
  },
  zenity: {
    open: (folder) => ["--file-selection", `--title=${TITLE}: open a database`, `--filename=${folder}/`,
      `--file-filter=SQLite databases | ${PATTERNS}`, "--file-filter=All files | *"],
    error: (text) => ["--error", "--no-markup", `--title=${TITLE}`, `--text=${text}`],
  },
};

function findTool() {
  const names = /KDE/.test(process.env.XDG_CURRENT_DESKTOP) ? ["kdialog", "zenity"] : ["zenity", "kdialog"];
  return names.map((name) => [name, Bun.which(name, { PATH: process.env.PATH })]).find(([, p]) => p);
}

/** Whether a dialog would appear in front of anyone: not on a server, or over SSH. */
export const canShowDialogs = () =>
  process.platform === "linux" && Boolean(process.env.WAYLAND_DISPLAY || process.env.DISPLAY) && !process.env.SSH_CONNECTION && Boolean(findTool());

async function show(kind, arg, signal) {
  const path = findTool();
  if (!path) throw new Error("Install kdialog or zenity to choose a file, or give the database on the command line.");
  const dialog = Bun.spawn([path[1], ...TOOLS[path[0]][kind](arg)], { stdin: "ignore", stdout: "pipe", stderr: "ignore", signal });
  const out = (await new Response(dialog.stdout).text()).replace(/\n$/, "");
  return (await dialog.exited) === 0 ? out : null;
}

const lastFolder = () => join(configDir(), "last-folder");

/**
 * @param {string} [folder]       where to start; by default, where the last one was
 * @param {AbortSignal} [signal]  closes the dialog
 * @returns {Promise<string|null>} a path, or null if cancelled
 */
export async function chooseDatabase(folder, signal) {
  if (!folder) {
    folder = homedir();
    try {
      const last = readFileSync(lastFolder(), "utf8");
      if (existsSync(last)) folder = last;
    } catch { /* first time */ }
  }
  const file = await show("open", folder, signal);
  if (!file) return null;
  try {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(lastFolder(), dirname(file));
  } catch { /* only a convenience */ }
  return file;
}

export const showError = (text) => show("error", text);
