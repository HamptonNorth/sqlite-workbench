// Makes Linux packages from the program that "bun run build" compiled:
// dist/*.deb (needs dpkg-deb) and dist/*.rpm (needs rpmbuild; skipped without it).
//   bun run package
import { $ } from "bun";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import pkg from "../package.json";
import { placeLinuxFiles } from "./linux-files.js";

if (process.platform !== "linux") {
  console.error("Packages are for Linux only.");
  process.exit(1);
}

const ROOT = join(import.meta.dir, "..");
const DIST = join(ROOT, "dist");
const WORK = join(DIST, "package");
const FILES = join(WORK, "files");
const HOMEPAGE = "https://github.com/HamptonNorth/sqlite-workbench";
const PUBLISHER = "HamptonNorth <1650551+HamptonNorth@users.noreply.github.com>";
const name = (extension) => `sqlite-workbench-${pkg.version}-linux-${process.arch}${extension}`;
const linuxVersion = pkg.version.replace("-", "~"); // "~" sorts before the release: 2.0.0~beta.1 < 2.0.0

/** The licence of every library that ends up in the client, including indirect ones */
function licences() {
  const texts = new Map();
  const add = (library, from) => {
    if (texts.has(library)) return;
    const dir = dirname(Bun.resolveSync(`${library}/package.json`, from));
    const { version, license, dependencies = {} } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    // One of Lit's packages comes without its licence file; Lit's own covers it.
    const file = [dir, library.startsWith("@lit-labs/") && join(ROOT, "node_modules/lit")].filter(Boolean)
      .flatMap((d) => readdirSync(d).filter((f) => /^licen[cs]e/i.test(f)).map((f) => join(d, f)))[0];
    if (!file && license !== "CC0-1.0") throw new Error(`No licence file in ${library} (${license})`); // CC0 needs none
    texts.set(library, `${library} ${version}\n\n${file ? readFileSync(file, "utf8").trim() : license}`);
    for (const next in dependencies) add(next, dir);
  };
  for (const library in pkg.dependencies) add(library, ROOT);
  return [...texts.values()].join("\n\n----\n\n");
}

process.umask(0o022); // so packages don't depend on the settings of whoever builds them
rmSync(WORK, { recursive: true, force: true });
for (const file of readdirSync(DIST)) if (/^sqlite-workbench-.*\.(deb|rpm)$/.test(file)) rmSync(join(DIST, file)); // earlier versions

// The menu entry names Chrome's window. The app corrects it for users with another browser.
placeLinuxFiles("/usr/bin", "/usr/share", "chrome-127.0.0.1__sqlite-workbench-Default", FILES);
const docs = join(FILES, "usr/share/doc/sqlite-workbench");
mkdirSync(docs, { recursive: true });
writeFileSync(join(docs, "copyright"), `sqlite-workbench is released under the MIT licence.\nSource: ${HOMEPAGE}\n
${readFileSync(join(ROOT, "LICENSE"), "utf8").trim()}\n
It includes Bun (https://bun.com/docs/project/license) and the libraries below.\n\n${licences()}\n`);

const list = readdirSync(FILES, { recursive: true, withFileTypes: true })
  .filter((entry) => !entry.isDirectory())
  .map((entry) => join(entry.parentPath, entry.name).slice(FILES.length))
  .sort();

if (Bun.which("rpmbuild")) {
  const spec = readFileSync(join(ROOT, "packaging/sqlite-workbench.spec"), "utf8");
  const specFile = join(WORK, "sqlite-workbench.spec");
  writeFileSync(specFile, spec.replace("@VERSION@", linuxVersion).replace("@FILES@", FILES).replace("@LIST@", list.join("\n")));
  const arch = { x64: "x86_64", arm64: "aarch64" }[process.arch];
  await $`rpmbuild -bb --quiet --target ${arch} --define ${`_topdir ${WORK}/rpm`} --define ${"_buildhost localhost"} ${specFile}`;
  const [rpm] = [...new Bun.Glob("RPMS/**/*.rpm").scanSync(join(WORK, "rpm"))];
  copyFileSync(join(WORK, "rpm", rpm), join(DIST, name(".rpm")));
} else console.warn("Skipped the .rpm, because rpmbuild is not installed.");

const size = Math.ceil(list.reduce((total, file) => total + statSync(join(FILES, file)).size, 0) / 1024);
mkdirSync(join(FILES, "DEBIAN"));
writeFileSync(join(FILES, "DEBIAN/control"), `Package: sqlite-workbench
Version: ${linuxVersion}
Architecture: ${{ x64: "amd64", arm64: "arm64" }[process.arch]}
Maintainer: ${PUBLISHER}
Installed-Size: ${size}
Section: database
Priority: optional
Homepage: ${HOMEPAGE}
Depends: libc6
Recommends: kdialog | zenity, brave-origin | brave-browser | google-chrome-stable | chromium | microsoft-edge-stable
Description: Query and safely edit SQLite databases
 A SQL workbench for SQLite files. Read-only unless you ask to edit, and every
 change is previewed first and can be undone from a snapshot.
 .
 The app window uses Brave, Chrome, Chromium or Edge, so install one of them too.
`);
// xz rather than the default, which older versions of Debian can't read
await $`dpkg-deb --root-owner-group -Zxz --build ${FILES} ${join(DIST, name(".deb"))}`.quiet();

rmSync(WORK, { recursive: true, force: true });
for (const file of readdirSync(DIST)) if (/\.(deb|rpm)$/.test(file)) console.log(`dist/${file}  ${(statSync(join(DIST, file)).size / 1e6).toFixed(1)} MB`);
