# Operations runbook — supporting a remote SQLite project

The "I haven't touched this DB in a year, I need to edit a lookup table that has
no client UI" guide. Two jobs:

1. **Investigate** a live issue — read-only, safe.
2. **Edit** the database when a fix needs it — stop the service, work on a copy
   locally with guard rails, put it back, restart.

Both are driven by a small **project registry** so you don't have to remember
hosts, paths, or service names. The scripts are deliberately thin: they only
shell out to `ssh` / `scp` and your own stop/start commands, and they print
every command before running it. Nothing is hidden.

> The genuinely risky step — editing a SQLite file without corrupting it — is
> the workbench itself: local `--write`, one statement at a time, a dry-run that
> rolls back until you commit, and a `VACUUM INTO` snapshot before every commit.
> The scripts just automate the boring glue around it.

---

## One-time setup per project

Copy the example registry and fill it in:

```bash
cp projects.example.json projects.json      # projects.json is git-ignored
```

```json
{
  "projects": {
    "myapp": {
      "host":     "user@server.example.com",
      "remoteDb": "/srv/myapp/db/app.sqlite",
      "stop":     "sudo systemctl stop myapp",
      "start":    "sudo systemctl start myapp",
      "port":     9999
    }
  }
}
```

`host` is anything `ssh` accepts, `remoteDb` is the path on the server, and `port` is the
local workbench port (optional).

The file must be plain JSON: no `//` comments, and no comma after the last item. If it
has a mistake, none of it is used, and the page says why.

Point `remoteDb` at the file the **service actually opens** (check the systemd
unit / app config) — there may be stale copies elsewhere on the box, and editing
the wrong one looks like "my change didn't take".

Add `"sudo": true` when the database is owned by a **service account** (typically
under `/opt` or `/var/lib`) so your ssh user can read but not overwrite it. The
file operations (backup and replace) then run via `sudo`: the new file is staged
into your home dir and `sudo cp`'d over the original, which keeps the original's
owner and permissions. Without `"sudo": true` you'll get `cp: … Permission denied` on upload.

`remoteDb` must be the real file, not a symlink: SQLite keeps the `-wal` and
`-journal` beside the real file, so the edit flow refuses a symlink rather than miss them.

Registry resolution order: `$SWB_PROJECTS`, then `./projects.json`, then
`~/.config/sqlite-workbench/projects.json`.

### Projects on this computer

A project can also be a database here. Give it a `db` instead of a `host`:

```json
{
  "projects": {
    "portfolio": { "db": "~/code/portfolio/data/portfolio.db", "readOnly": true }
  }
}
```

It is then under **Connect to → Projects**, and opens with
`sqlite-workbench --project portfolio` or, once the Linux app is installed, a link to
`sqlite-workbench://portfolio`. A `db` without a leading `/` or `~/` is relative to
`projects.json`. Links use the `projects.json` in `~/.config/sqlite-workbench`.

**`"readOnly": true`** takes **Allow editing** away. It goes by the file, so it holds
however the database is opened, with `--write` too. While `projects.json` has a mistake in
it, nothing on this computer can be switched to editing, as a lock might be hidden. On a
remote project it holds when that is opened from the menu, but not for
`sqlite-workbench host:/path`. It prevents accidents, and isn't protection from someone
who can edit `projects.json`.

### A colour for each server

The page always names the computer its database is on, next to the title. Give each one
a background colour too, with `colours` beside `projects` in the same file:

```json
{
  "colours": {
    "local":   "seagreen",
    "nuc2023": "orange",
    "aph-vps": "red"
  },
  "projects": { }
}
```

`local` is this computer. The others are what you type after `ssh`, without any `user@`.

Any CSS colour works, such as `"red"` or `"#c00"`. The strip along the top is that colour and
the background a light tint of it. Reload the page to see a change. The colours also
apply to `sqlite-workbench aph-vps:/path/app.db`; restart that to see a change.

A server with no colour, or one that isn't valid, is amber, so it never looks like this
computer. This computer stays white unless `local` is set.

Requirements: `ssh`/`scp` set up for the host (key-based auth recommended), and
whatever `stop`/`start` need. If those use `sudo`, the scripts allocate a
terminal (`ssh -t`) so you'll be **prompted for your sudo password** — once for
stop and once for restart. To avoid the prompts, configure passwordless `sudo`
for those units, or run as a user that can manage the service.

**Trust nothing you haven't read.** Two ways to see exactly what will run:

```bash
bun run scripts/remote.js edit myapp --dry-run    # prints the plan, runs nothing
bun run scripts/remote.js edit myapp --script     # prints a runnable bash script
```

`--script` emits a self-contained, commented script with your project's real
values — review it, or save and run it yourself instead of trusting the tool:

```bash
bun run scripts/remote.js edit myapp --script > edit-myapp.sh
less edit-myapp.sh        # read every line
bash edit-myapp.sh        # ...then run it by hand
```

The same script is viewable in the app: the project modal's **"View the exact
script this runs"** expander shows it with a copy button.

---

> **In the app:** the workbench header has a **"Connect to:"** dropdown listing
> the databases in the data dir (switch to any with one click) followed by your
> registry **projects**. Picking a project opens its live database over SSH. If that
> isn't possible, it says why and shows the exact `investigate` / `edit` commands below.

## Open a project from the menu

Pick a project under **Connect to → Projects (remote)**. The workbench connects to
its `host` and opens its `remoteDb`, exactly as `sqlite-workbench host:/path/app.db`
does, but in the page you already have open.

- It opens **read-only**, even if you were editing a local database. **Allow editing**
  works as usual, on the **live** database: the service keeps running.
- The menu and window title name the server, such as `nuc: app.db`.
- **SSH must work without asking anything**, because there is no terminal to ask in.
  Load your key into the SSH agent, and connect once with `ssh <host>` first so the
  server's key is known.
- The server needs the **same version** of the workbench. If it isn't on the PATH there,
  give its location as `"remoteBin"` in the project's entry.
- It runs as your SSH login and never uses `sudo`. If that login can't read the file,
  use the commands below.
- **Disconnect** goes back to your local database. Opening another database, closing the
  app window or stopping the workbench also disconnects. A change being saved is left
  to finish first.
- If the connection drops, your SQL and results stay on the page and nothing is sent
  again by itself. **Reconnect** picks up where you were.

Started with `--host` or `--allow-host`, the workbench only shows the commands: anyone
who could reach it would otherwise be using your SSH login.

## Investigate (read-only)

```bash
bun run scripts/remote.js investigate myapp
```

What it does:
1. `scp` the database down to `data/myapp-investigate-<timestamp>.sqlite`.
2. Opens the workbench **read-only** on that copy.

The copy is a point-in-time snapshot and may lag the last few writes — fine for
looking; **don't edit and upload it** (use `edit` for that). Delete the copy
when you're done.

To look at live data instead, see "Working directly on the server" below. The
download-a-copy flow above needs nothing installed remotely and is usually enough.

---

## Working directly on the server

```bash
sqlite-workbench myserver:/srv/myapp/db/app.sqlite            # read-only
sqlite-workbench myserver:/srv/myapp/db/app.sqlite --write    # editing on
```

This opens the **live file**, not a copy, and doesn't stop the service. It runs the
workbench on the server, next to the database, tunnels its port here over SSH and
opens the page in your browser. `Ctrl+C` stops both ends. If the connection drops,
the workbench on the server stops by itself: at once when the server notices, and
after ten minutes of silence at the latest.

`myserver` is anything `ssh` accepts, including a name from `~/.ssh/config`. A path
without a leading `/` starts at your home folder there.

**What the server needs.** The same version of the workbench, on the `PATH` or in
`~/.local/bin`. The compiled program needs no Bun, but does need Linux and the same
type of CPU as the computer that built it:

```bash
bun run build
ssh myserver mkdir -p .local/bin && scp dist/sqlite-workbench myserver:.local/bin/
```

If it is somewhere else, say where with `--remote-bin`.

**Signing in.** It uses your own `ssh`, with your config, keys and agent, and never
asks for a password or passphrase. If `ssh myserver` works without typing one, so does
this. Load a key that has a passphrase with `ssh-add` first.

**Who owns the file.** The workbench runs as your SSH login. If a service account owns
the database, your login can usually only read it, and in WAL mode only while the app
is running. To edit, sign in as an account that may write to both the file and its
folder, or use the guarded flow below with `"sudo": true`.

**Who can reach it.** The port is only open on `127.0.0.1` at both ends, and needs the
secret in the printed address (see the README), so other accounts can't use it.

By hand, it is `sqlite-workbench app.sqlite --token` on the server, and
`ssh -L 9999:127.0.0.1:9999 myserver` here. Then open the full address it printed.

---

## Edit (the guarded flow)

```bash
bun run scripts/remote.js edit myapp
```

Steps (each printed; destructive ones ask to confirm — `--yes` skips prompts):

1. **Stop the service** (`stop` from the registry).
2. **Fingerprint** the remote DB (`sha256sum`) — the guard for step 8 — and its
   `-wal` and `-journal`, if they hold data. After a service is killed, the `-wal`
   can have committed rows that the main file lacks, and the `-journal` the
   original pages of a transaction that was only half written.
3. **Back up the remote original** → `…/app.sqlite.bak-<timestamp>` on the server,
   plus `…bak-<timestamp>-wal` or `-journal` if those held data. Keep them together.
4. **Download** → `data/myapp-edit-<timestamp>.sqlite`. A `-wal` or
   `-journal` with data is downloaded too, and SQLite recovers the copy with it as
   the service would have: commits are kept, a half-written transaction is rolled
   back. If that fails, the script stops. It also stops at a `-journal` shared by
   several attached databases, which only the server can recover: restart the
   service, stop it cleanly, and try again.
5. **Open the workbench `--write`** on the copy. Edit in the browser — dry-run to
   see the row count, then Commit (a snapshot is taken before each commit). When
   finished, come back to the terminal and **press Enter** to continue.
6. **`PRAGMA integrity_check`** the edited copy, after checkpointing your edits
   into its main file. If either fails, the script **stops and does not upload** —
   the remote is untouched.
7. **Re-fingerprint** the remote DB and those files. If it changed since step 2 (a service that
   didn't actually stop, or someone else editing), the script **refuses to
   upload** rather than clobber those changes.
8. **Upload**: `scp` the edited file to your home dir on the server, then remove the
   old `-wal`/`-journal`/`-shm` (safe: the copy was recovered from them) and `cp` it into
   place. A transfer that fails part-way leaves the live database alone.
9. **Restart the service** (`start`).

At the end you get: the remote backup path, the local copy path, and the
per-commit snapshots under `data/sql-snapshots/`.

### If something goes wrong
- **Before upload** (steps 1–7): the remote is untouched. Restart the service
  manually if needed (`ssh host '<start>'`); the pre-edit backup from step 3 is
  there too.
- **After a bad upload**: stop the service, restore the backup and restart. Remove
  the current sidecars first, and restore the backup's `-wal` or `-journal` if it has one:

  ```bash
  cd /srv/myapp/db
  rm -f app.sqlite-wal app.sqlite-journal app.sqlite-shm
  cp -p app.sqlite.bak-<ts> app.sqlite
  [ ! -f app.sqlite.bak-<ts>-wal ] || cp -p app.sqlite.bak-<ts>-wal app.sqlite-wal
  [ ! -f app.sqlite.bak-<ts>-journal ] || cp -p app.sqlite.bak-<ts>-journal app.sqlite-journal
  ```
- Prune old `.bak-*` files on the server periodically.

---

## Doing it by hand (no scripts)

The scripts encode exactly this; run it yourself if you prefer.

```bash
DB=/srv/myapp/db/app.sqlite ; H=user@server.example.com ; TS=$(date +%Y%m%dT%H%M%S)
ssh $H "sudo systemctl stop myapp"
ssh $H "ls -l $DB*; sha256sum $DB $DB-wal $DB-journal"   # note these (only $DB must exist)
ssh $H "cp -p $DB $DB.bak-$TS"               # backup
scp $H:$DB ./data/myapp-$TS.sqlite            # download
# Only if $DB-wal (or $DB-journal) exists and isn't empty - the main file is
# incomplete without it. Same again with -journal in place of -wal:
ssh $H "cp -p $DB-wal $DB.bak-$TS-wal"
scp $H:$DB-wal ./data/myapp-$TS.sqlite-wal
bun run bin/cli.js ./data/myapp-$TS.sqlite --write   # edit, then Ctrl+C
# Put everything in the main file; must print busy: 0
bun -e 'import{Database}from"bun:sqlite";const d=new Database(process.argv[1]);console.log(d.query("PRAGMA wal_checkpoint(TRUNCATE)").get())' ./data/myapp-$TS.sqlite
bun -e 'import{Database}from"bun:sqlite";const d=new Database(process.argv[1],{readonly:true});console.log(d.query("PRAGMA integrity_check").get())' ./data/myapp-$TS.sqlite
ssh $H "sha256sum $DB $DB-wal $DB-journal"   # must match the earlier ones
scp ./data/myapp-$TS.sqlite $H:upload-$TS.sqlite   # upload, then swap in
ssh $H "rm -f $DB-wal $DB-journal $DB-shm && cp upload-$TS.sqlite $DB && rm upload-$TS.sqlite"
ssh $H "sudo systemctl start myapp"
```

---

## Why it's shaped this way

- **The service is stopped for edits.** SQLite is single-writer; editing a file
  a running app also writes is how you lose data. Stop first, always.
- **Back up before overwrite**, and **integrity-check before upload** — never
  push a file you haven't proven opens cleanly.
- **The checksum guard** catches the classic failure: the service didn't really
  stop, wrote while you were editing, and your upload would erase those writes.
- **The `-wal` and `-journal` are part of the database.** Unless the service
  closed its last connection cleanly, the main file can be missing commits or be
  half written without them. They are fingerprinted, backed up and downloaded
  with it.
- **`-wal`/`-journal`/`-shm` removal on upload** stops an old log or journal being
  replayed on top of your new file (a corruption trap).
- **Orchestration stays out of the tool.** The workbench never touches your
  services, and uses the network only when you give it a `host:/path`. Then it runs
  your own `ssh`, and nothing else. That keeps its security story simple and lets
  you read/adapt the ops glue here.
