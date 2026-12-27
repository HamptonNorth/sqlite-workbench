// The app window: an installed Chromium browser, without tabs or an address bar.
// All workbench windows share one browser profile, used for nothing else.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { NAME } from "../server/version.js";
import { configDir } from "./paths.js";

// In order of preference, with the prefix each gives its window IDs.
const BROWSERS = {
  "brave-origin": "brave",
  "brave-browser": "brave",
  brave: "brave",
  "google-chrome": "chrome",
  "google-chrome-stable": "chrome",
  chromium: "chrome",
  "chromium-browser": "chrome",
  "microsoft-edge": "msedge",
  "microsoft-edge-stable": "msedge",
};

/** Path of the page in the window. Browsers build the window's ID from it. */
export const APP_PATH = `/${NAME}`;

/** @returns {string|undefined} SWB_BROWSER, or the first browser installed */
export const findBrowser = () =>
  process.env.SWB_BROWSER || Object.keys(BROWSERS).map((name) => Bun.which(name, { PATH: process.env.PATH })).find(Boolean);

/** The ID the desktop sees, which ties the window to its .desktop file and icon */
export const windowId = (browser) => `${BROWSERS[basename(browser)] ?? "chrome"}-127.0.0.1__${NAME}-Default`;

/**
 * Put the window's ID in the menu entry in use, so the window gets its name and
 * icon. A package can't know which browser each user has. The corrected copy goes
 * in the user's own folder, which takes priority over the package's.
 */
export function matchMenuEntry(id) {
  const file = `applications/${NAME}.desktop`;
  const own = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), file);
  const shared = (process.env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":").map((dir) => join(dir, file));
  const entry = [own, ...shared].find(existsSync);
  if (!entry) return; // not installed
  const text = readFileSync(entry, "utf8");
  const corrected = text.replace(/^StartupWMClass=.*$/m, `StartupWMClass=${id}`);
  if (corrected === text) return;
  mkdirSync(dirname(own), { recursive: true });
  writeFileSync(own, corrected);
}

// A browser installed as a snap can't use hidden folders, only its own.
function profileDir(browser) {
  let snap = browser.match(/^\/snap\/bin\/([^/.]+)$/)?.[1];
  if (basename(browser) === "chromium-browser" && existsSync("/snap/bin/chromium")) snap = "chromium"; // Ubuntu's stand-in
  return snap ? join(homedir(), "snap", snap, "common", NAME) : join(configDir(), "browser");
}

// The browser saves the window's size but doesn't restore it: the dots in the
// address split up the name it is saved under. So read it, and ask for that size.
function sizeArgs(profile) {
  try {
    const saved = JSON.parse(readFileSync(join(profile, "Default/Preferences"), "utf8")).browser.app_window_placement;
    const { left, right, top, bottom, maximized } = `127.0.0.1_${APP_PATH}`.split(".").reduce((part, key) => part[key], saved);
    if (maximized) return ["--start-maximized"];
    if (right - left > 300 && bottom - top > 300) return [`--window-size=${right - left},${bottom - top}`];
  } catch { /* not saved yet */ }
  return ["--window-size=1400,900"];
}

/** Open the window. The process returned ends at once if the browser was already running. */
export function openWindow(url) {
  const browser = findBrowser();
  if (!browser) throw new Error("The app window needs Brave, Chrome, Chromium or Edge. Install one of them, or run without --app and open the address in any browser.");
  const profile = profileDir(browser);
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  try { matchMenuEntry(windowId(browser)); }
  catch (e) { console.error(`Could not update the menu entry: ${e.message}`); } // the window still works

  const args = [`--app=${url}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-background-mode", ...sizeArgs(profile)];
  if (process.env.SWB_BROWSER_ARGS) args.push(...process.env.SWB_BROWSER_ARGS.split(" ")); // for testing
  // Detached, so Ctrl+C in the terminal can't take other workbench windows with it.
  return Bun.spawn([browser, ...args], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

/**
 * Wait until the window has closed. The browser process can't tell us: it is
 * shared by every workbench window. So watch the page's own connection.
 * @param {() => number} pages  how many pages are connected now
 * @returns {Promise<boolean>}  false if the page never appeared
 */
export async function windowClosed(browser, pages, { grace = 5000, step = 200 } = {}) {
  let seen = false, last = Date.now();
  while (true) {
    if (pages() > 0) { seen = true; last = Date.now(); }
    // Not loaded yet: a new profile may be showing a welcome screen first.
    else if (!seen && browser.exitCode === null && browser.signalCode === null) last = Date.now();
    // A reload disconnects for a moment.
    else if (Date.now() - last > (seen ? grace : grace * 2)) return seen;
    await Bun.sleep(step);
  }
}
