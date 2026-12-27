// Installs dist/sqlite-workbench for the current user: the app, its menu entry and icon.
//   bun run install:app      build, then install or update
//   bun run uninstall:app    remove it; databases, snapshots and settings are kept
import { existsSync, lstatSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findBrowser, windowId } from "../src/app/window.js";
import { linuxFiles, placeLinuxFiles } from "./linux-files.js";

if (process.platform !== "linux") {
  console.error("The compiled app is for Linux only.");
  process.exit(1);
}

const BIN = join(homedir(), ".local/bin");
const DATA = process.env.XDG_DATA_HOME || join(homedir(), ".local/share");
const app = join(BIN, "sqlite-workbench");

// "bun link" puts a link of the same name elsewhere, but someone may have made one here.
if (lstatSync(app, { throwIfNoEntry: false })?.isSymbolicLink()) {
  console.error(`${app} is a link that this installer didn't make. Remove it first if you don't need it.`);
  process.exit(1);
}

const removing = process.argv.includes("--uninstall");
if (removing) {
  for (const path in linuxFiles(BIN, DATA)) rmSync(path, { force: true });
} else {
  const browser = findBrowser();
  if (!browser) console.warn("No Brave, Chrome, Chromium or Edge found. The app window needs one of them.");
  placeLinuxFiles(BIN, DATA, windowId(browser ?? ""));
}

// Tell the desktop. Each tool may be missing, depending on the desktop.
for (const [tool, ...args] of [["update-desktop-database", join(DATA, "applications")], ["kbuildsycoca6"]]) {
  if (Bun.which(tool)) Bun.spawnSync([tool, ...args], { stdout: "ignore", stderr: "ignore" });
}

if (removing) console.log("Removed SQLite Workbench. Databases, snapshots and settings are kept.");
else {
  console.log(`Installed ${app}. SQLite Workbench is in the application menu, under Development.`);
  if (!existsSync(Bun.which("sqlite-workbench") ?? "")) console.log(`To use it in a terminal by name, add ${BIN} to your PATH.`);
}
