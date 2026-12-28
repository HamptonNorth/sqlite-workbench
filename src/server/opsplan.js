// Generate the exact, runnable shell script for a project's investigate / edit
// flow. This is the transparency facility: don't trust the dispatcher - read the
// script it would run, and run it by hand if you'd rather.
//
// The scripts here mirror scripts/remote.js step for step. They're plain bash
// with `set -euo pipefail`, the project's real values substituted, a comment per
// step, and the guard rails (integrity_check, checksum guard, WAL handling)
// spelled out - nothing hidden.

// Single-quote a value for safe embedding in bash.
function bq(s) {
  return `'${String(s ?? "").replace(/'/g, `'\\''`)}'`;
}

// Filesystem-friendly slug for the working-copy filename.
function slug(name) {
  return String(name).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}

export function investigateScript(name, p) {
  return `#!/usr/bin/env bash
# Investigate "${name}" (READ-ONLY). Review every line before running.
# This is exactly what 'bun run scripts/remote.js investigate' automates.
set -euo pipefail

HOST=${bq(p.host)}
DB=${bq(p.remoteDb)}
TS="$(date +%Y%m%dT%H%M%S)"
COPY="./data/${slug(name)}-investigate-$TS.sqlite"

# Download a copy (live; may lag the last few writes - for reading only).
scp "$HOST:$DB" "$COPY"

# Open the workbench read-only on the copy (Ctrl+C to stop).
bun run bin/cli.js "$COPY"

echo "Copy at $COPY - delete it when you're done."
`;
}

export function editScript(name, p) {
  const sudo = p.sudo === true;

  // The database owner can't be your ssh user (e.g. it's under /opt, owned by a
  // service account). sudo:true swaps it in place with `sudo cp`, which keeps
  // the file's owner/permissions because it overwrites contents rather than
  // creating a new file.
  const asRoot = sudo ? "sudo " : "";

  return `#!/usr/bin/env bash
# Edit "${name}". REVIEW EVERY LINE before running. This is exactly what
# 'bun run scripts/remote.js edit' automates; run it by hand if you'd rather.
set -euo pipefail

HOST=${bq(p.host)}
DB=${bq(p.remoteDb)}
TS="$(date +%Y%m%dT%H%M%S)"
COPY="./data/${slug(name)}-edit-$TS.sqlite"
BAK="$DB.bak-$TS"

# Checksums of the remote DB and, when it holds data, its -wal: a service that
# was killed leaves committed rows there that the main file doesn't have.
# (A symlink is refused: SQLite keeps the -wal beside the file it points to.)
# No -t here: this output is captured, and a TTY would corrupt it.
fingerprint() {
  ssh "$HOST" "if [ -L \\"$DB\\" ]; then echo 'remoteDb is a symlink; use the path of the real file' >&2; exit 1; fi; sha256sum \\"$DB\\" && if [ -s \\"$DB-wal\\" ]; then sha256sum \\"$DB-wal\\"; fi"
}

# Move everything in the local copy's -wal into the main file (the only file
# uploaded), and stop if anything is left behind.
fold_wal() {
  bun -e 'import{Database}from"bun:sqlite";const d=new Database(process.argv[1],{readwrite:true,create:false});const r=d.query("PRAGMA wal_checkpoint(TRUNCATE)").get();d.close();if(r.busy!==0){console.error("checkpoint blocked: is the copy open elsewhere?");process.exit(1)}' "$COPY"
  [ ! -s "$COPY-wal" ] || { echo "Commits are still in $COPY-wal - aborting."; exit 1; }
}

# 1) Stop the live service. (-t: allocate a TTY so a remote sudo can prompt for
#    a password. Add -t to any ssh below whose command also needs sudo.)
ssh -t "$HOST" ${bq(p.stop)}

# 2) Fingerprint the remote DB (guards against a service that didn't stop).
BEFORE="$(fingerprint)"

# 3) Back up the remote original, with its -wal if that holds data.
ssh -t "$HOST" "${asRoot}cp -p \\"$DB\\" \\"$BAK\\" && if [ -s \\"$DB-wal\\" ]; then ${asRoot}cp -p \\"$DB-wal\\" \\"$BAK-wal\\"; fi"

# 4) Download a working copy. If the -wal holds data, download it too and merge
#    it in, so commits that only live there are kept.
scp "$HOST:$DB" "$COPY"
case "$BEFORE" in
  *-wal) scp "$HOST:$DB-wal" "$COPY-wal"; fold_wal ;;
esac

# 5) Edit it: opens the workbench (read/write). Edit in the browser, then Ctrl+C.
bun run bin/cli.js "$COPY" --write

# 6) Make sure every edit is in the main file, and that it opens cleanly.
fold_wal
bun -e 'import{Database}from"bun:sqlite";const d=new Database(process.argv[1],{readonly:true});const r=d.query("PRAGMA integrity_check").get();if(r.integrity_check!=="ok"){console.error("integrity FAILED",r);process.exit(1)}console.log("integrity ok")' "$COPY"

# 7) Guard: the remote must not have changed since download.
AFTER="$(fingerprint)"
[ "$BEFORE" = "$AFTER" ] || { echo "Remote changed since download - aborting."; exit 1; }

# 8) Upload. Stage into your home dir first, so a failed transfer leaves the live
#    DB and its -wal alone. Then drop the -wal (its commits are in the copy) and
#    cp over the original, which keeps the file's owner/permissions.
STAGE="sqlite-workbench-upload-$TS.sqlite"
scp "$COPY" "$HOST:$STAGE"
ssh -t "$HOST" "${asRoot}rm -f \\"$DB-wal\\" \\"$DB-shm\\" && ${asRoot}cp \\"$STAGE\\" \\"$DB\\" && rm -f \\"$STAGE\\""

# 9) Restart the service.
ssh -t "$HOST" ${bq(p.start)}

echo "Done. Backup on the server: $BAK"
`;
}

export function projectScript(action, name, project) {
  return action === "investigate" ? investigateScript(name, project) : editScript(name, project);
}
