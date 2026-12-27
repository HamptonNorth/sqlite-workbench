// Bundles the browser half of the workbench: one web component and its libraries.
import { join } from "node:path";

/** @returns {Promise<Map<string, string>>} file name -> contents, with index.html */
export async function bundleClient() {
  const dir = join(import.meta.dir, "../client");
  const res = await Bun.build({
    entrypoints: [join(dir, "workbench.js")],
    target: "browser",
    format: "esm",
    splitting: true,
    minify: true,
  });
  if (!res.success) throw new AggregateError(res.logs, "client bundle failed");
  const files = new Map([["index.html", await Bun.file(join(dir, "index.html")).text()]]);
  for (const out of res.outputs) files.set(out.path.replace(/^\.?\//, ""), await out.text());
  return files;
}
