/* global WORKBENCH_COMPILED */
// The files the browser loads. From source they are bundled at startup, so "just
// run the CLI" needs no build step. The compiled app has no bundler in it:
// scripts/build.js did that beforehand and embedded the result.

import { readdirSync } from "node:fs";
import { join } from "node:path";

/** @returns {Promise<Map<string, string>>} file name -> contents, with index.html */
export async function clientFiles() {
  // Spelled out here, not imported, so the build can see the bundler is never used.
  if (typeof WORKBENCH_COMPILED === "undefined") return (await import("./client-bundle.js")).bundleClient();
  const dir = join(import.meta.dir, "../../dist/client"); // embedded by --asset, at its place in the repo
  const files = new Map();
  for (const name of readdirSync(dir)) files.set(name, await Bun.file(join(dir, name)).text());
  return files;
}
