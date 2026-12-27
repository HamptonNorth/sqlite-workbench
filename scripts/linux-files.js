// The files that make up the app on Linux, for the installer and the packages.
import { chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "..");

/**
 * Where each file goes, and its source
 * @param {string} bin   folder for programs
 * @param {string} data  folder for shared data, such as /usr/share
 */
export const linuxFiles = (bin, data) => ({
  [join(bin, "sqlite-workbench")]: "dist/sqlite-workbench",
  [join(data, "applications/sqlite-workbench.desktop")]: "desktop/sqlite-workbench.desktop",
  [join(data, "icons/hicolor/scalable/apps/sqlite-workbench.svg")]: "icons/sqlite-workbench.svg",
});

/**
 * Copy the files into place
 * @param {string} window  ID of the app window, for the menu entry
 * @param {string} [root]  put everything under this folder, to make a package
 */
export function placeLinuxFiles(bin, data, window, root = "/") {
  for (const [target, source] of Object.entries(linuxFiles(bin, data))) {
    const path = join(root, target);
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.new`; // then renamed, because a running program can't be overwritten
    copyFileSync(join(ROOT, source), temporary);
    if (path.endsWith(".desktop")) {
      writeFileSync(temporary, readFileSync(temporary, "utf8").replaceAll("@BIN@", bin).replace("@WINDOW@", window));
    }
    chmodSync(temporary, target.startsWith(bin) ? 0o755 : 0o644);
    renameSync(temporary, path);
  }
}
