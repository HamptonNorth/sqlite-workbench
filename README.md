# sqlite-workbench

A standalone, single-purpose web tool for **querying and safely editing a SQLite
database**, run alongside (not inside) whatever app owns that database.

Point it at a `.sqlite` file and get a browser SQL workbench — browse tables, run
queries, edit data with guard rails, save snippets, export results, document the
schema. It works next to an app in **any** language, because the only thing it
needs is the SQLite file.

```bash
sqlite-workbench ./app.db                 # → http://127.0.0.1:9999, read-only
sqlite-workbench ./app.db --write         # opt in to editing
sqlite-workbench ./app.db --port 8080 --host 127.0.0.1
sqlite-workbench myserver:/srv/app.db     # on a machine you reach with ssh
```

> **Scope: SQLite only.** No Postgres/MySQL — the core safety guarantee below is
> SQLite-specific.

---

## Why

Small internal apps often have a lookup table or a bit of data with no admin UI.
A year later you need to change one row and there's nowhere to do it safely. This
gives you that place — with the guard rails to not shoot yourself in the foot,
and an [operations workflow](docs/OPERATIONS.md) for doing it on a remote server.

## The safety model (the crown jewel)

The single most important idea: **a read-only user runs on a SQLite connection
opened `{ readonly: true }`.** SQLite itself then refuses any write, no matter
what SQL is typed — even a disguised one like `WITH x AS (SELECT 1) DELETE …`.
The connection is the boundary, **not** classifying the SQL. (Asking SQLite
whether a statement only reads exists to give a friendly error and pick the
read-vs-write path; it is never the security control.) The test that proves this lives in
[`test/safety.test.js`](test/safety.test.js) and is the definition of done.

Layered on top:

| Layer | What it does |
|---|---|
| Read-only connection | SQLite refuses writes on it — the hard boundary for read users |
| Read-only until you say so | No write connection is even opened without `--write` or **Allow editing**. The page can only switch on your own computer: not with `--host` or `--allow-host` |
| Two-step writes | A write runs in a transaction that **rolls back** unless you explicitly commit — a mistyped `UPDATE` reports "N rows would change" (and how many more via triggers and cascades) and changes nothing. Only the exact SQL you previewed can be committed |
| Pre-commit snapshot | `VACUUM INTO` a timestamped restore point before every committed write; **fails closed** (no snapshot → the write doesn't run). The last 10 per database are kept, in `sql-snapshots/` beside it, and can be restored from the UI |
| Audit trail | Every write recorded, previews included (time / sql / rows / committed / snapshot). Not reads, and not who ran it, as there are no logins; [inside another app](#inside-another-app) it says who |
| Row cap + `busy_timeout` | A runaway query can't flood the browser or wedge the host app |
| One process per statement | A slow query can't freeze the workbench; reads are stopped after `--query-timeout`, or by **Cancel**. Writes are never stopped part-way |
| One database | `ATTACH` is refused: another database would be out of reach of the snapshot and the audit trail |
| Same-site requests only | Other websites open in your browser can't call the API: foreign `Origin` and unexpected `Host` headers are refused |

Snippets, the audit trail and (with `--history`) query history live in a **sidecar file** (`.workbench/<db>.sqlite`)
beside your database — the tool never creates tables in the target schema
uninvited.

## Requirements

- [Bun](https://bun.sh) ≥ 1.5 (uses `bun:sqlite`; the UI is bundled in-process,
  no separate build step, no CDN).

## Quick start

```bash
git clone git@github.com:HamptonNorth/sqlite-workbench.git
cd sqlite-workbench
bun install

# make a small sample shop database, data/sample.db, to try it on
bun run sample

# read-only
bun run dev ./data/sample.db

# enable editing
bun run dev ./data/sample.db --write
```

Open the printed `http://127.0.0.1:9999` in your browser (desktop only). For your own
data, give the path of any SQLite file instead.

![The workbench with the sample database open: tables on the left, a query joining products to categories, and its results below](docs/screenshot.png)

## Linux app

The workbench also compiles into a single program that needs no Bun, with a menu
entry and a window of its own. Linux only; building it needs Bun.

```bash
bun run install:app      # build, then install for this user, in ~/.local
bun run uninstall:app    # databases, snapshots and settings are kept
bun run build            # only make dist/sqlite-workbench
bun run package          # a .deb in dist/, and a .rpm if rpmbuild is installed
```

Start **SQLite Workbench** from the menu. It opens the database you had open last, or
asks for one the first time; **Open…** switches to another. You can also open a
database from the file manager. It starts read-only; click **Allow editing** at the top to change that,
or right-click the menu entry for **Open for Editing**.
The window uses an installed Brave, Chrome, Chromium or Edge, with a profile of its
own in `~/.config/sqlite-workbench`. Each database gets its own window, and the
program stops when that closes.

The program takes the same options as the CLI below. Without `--app` it works as
usual, so it can be copied to a Linux server with the same type of CPU and no Bun.

## CLI

```
sqlite-workbench <db.sqlite> [options]
sqlite-workbench <host>:<path> [options]     a database on a machine you can reach with
                                             "ssh <host>", with the workbench installed
sqlite-workbench --project <name> [options]  a project on this computer, from projects.json

Options:
  --app                open in a window of its own, and stop when it closes (Linux)
  --write              start with editing on (default: read-only). You can also switch
                       in the page, unless --host or --allow-host lets others in
  --port <n>           port to listen on (default: 9999; any free one with --app)
  --host <addr>        address to bind (default: 127.0.0.1; use 0.0.0.0 to expose)
  --base <path>        API base path (default: /api)
  --data-dir <path>    databases the UI may switch to (default: the DB's folder)
  --set-wal            switch the DB to WAL journal mode (persistent; explicit opt-in)
  --snippets-in-db     store snippets in the target DB instead of the sidecar
  --persist-tabs       keep open tabs and their SQL across browser restarts
  --history            keep a searchable history of every query run, in the sidecar
                       (default: it lasts until the browser tab closes)
  --query-timeout <s>  stop a read query after this long (default: 30; 0 = never)
  --allow-host <name>  also accept requests addressed to this hostname, e.g.
                       behind a reverse proxy (repeatable; localhost and IP
                       addresses always work)
  --token              refuse anyone without the secret in the printed address, for a
                       server that other people can log in to. On by itself when
                       started over SSH; --no-token turns that off
  --remote-bin <path>  with <host>:<path>, where the workbench is on that machine,
                       if it isn't on the PATH
  --no-open            with <host>:<path>, only print the address
  -v, --version        show version
  -h, --help           show help
```

### Opening it from another app

Give a database on this computer a name in
[`projects.json`](docs/OPERATIONS.md#projects-on-this-computer), and any page or
program can open it in the Linux app with a link to `sqlite-workbench://<name>`. A link
can only name a project: it can't give a path, a server, SQL or an option, and it always
opens read-only. With `"readOnly": true` the database stays that way, however it is opened.

### Inside another app

A Bun app can have the workbench as one of its own pages, behind its own login, for
its own database. It decides who may do what, one request at a time:

```js
import { createWorkbench } from "sqlite-workbench/server";

const workbench = createWorkbench({
  dbPath: "db/app.sqlite",
  base: "/api/workbench",
  hidden: ["sessions"],                     // left out of the lists, to tidy them
  onWrite: (w) => saveToMyAuditLog(w),      // { who, sql, rowsAffected, committed, snapshot }
});

// Hono, for example. `user` is null for anyone who may not use it.
app.all("/api/workbench/*", (c) => workbench.fetch(c.req.raw, {
  user: { name: "ann", canWrite: true, isAdmin: false },
  server: c.env,                            // Bun's server, so slow queries aren't cut off
}));
```

```html
<!-- and `import "sqlite-workbench/client"` in the app's own bundle -->
<sqlite-workbench embedded base="/api/workbench"></sqlite-workbench>
```

- **Whoever gets a `user` can read the whole database**, hidden tables included. So
  give one only to people who may see everything in it. Likewise, someone with `canWrite`
  can change any table, including one that says who has which permissions.
- The page always opens read-only. With `canWrite`, **Allow editing** turns editing on
  for that page alone, not for anyone else.
- `isAdmin` is for snapshots, which put everyone's work back, and for changing other
  people's snippets. Restoring needs `canWrite` as well.
- There is no opening of files, other databases, other servers or `projects.json`.
- `onWrite` also hears of previews, with `committed: false`. The workbench keeps its
  own audit trail as well, beside the database.
- The database should be in WAL mode. If it isn't, the app can't save while a query is
  running, and the workbench says so in the log when it starts.
- The app must be run by `bun`, not compiled, as each statement runs in a `bun`
  process of its own.

### On a server other people can log in to

The workbench has no login, and `127.0.0.1` on a server is open to every account on it.
So when it is started over SSH, or with `--token`, it makes up a secret for that run and
prints it in the address: `http://127.0.0.1:9999/#token=…`. Without the secret, every
request for data is refused. Through a tunnel to another local port, change only the port.

Each browser tab needs the full address once; reloading is fine. Scripts send the secret
in an `x-workbench-token` header. It stops with the workbench, so a restart needs the new
address. `--app` can't use it, because the browser's arguments aren't private.

## What the UI gives you

- Full-viewport, desktop-only layout: tables/snippets sidebar, tabbed editor,
  drag-to-resize splitter, results grid.
- **Format** (via `sql-formatter`), **Check** (parse-only), **Run**, and — for a
  write — **Run and Commit Change** (the two-step commit). `Ctrl+Enter` runs; it never
  commits.
- **Values for `:id`**: a query with `:id`, `@id`, `$id` or `?` in it asks for the value
  before it runs, and remembers it for next time. Handy in snippets. The box shows whether
  each is a number, text or `NULL`, which you can change. The audit trail records a change
  with its values filled in; the query history keeps the SQL as you wrote it.
- **SQL editor** (CodeMirror): highlighting, bracket matching, find/replace
  (`Ctrl+F`), multiple cursors, and undo history per tab.
- **Schema-aware autocomplete** that follows the statement you're in: tables
  after `FROM`, the target's columns in `INSERT (…)` and `UPDATE … SET`, and the
  columns of aliases, CTEs, subqueries, `NEW`/`OLD` and `excluded`. Loose matching
  finds `product_group_id` from `pgid`; ambiguous columns are qualified and awkward
  names quoted for you. Functions and pragmas come from the running SQLite.
  `Ctrl+Space` asks explicitly, `Enter`/`Tab` accept, `Esc` dismisses.
- **Joins from foreign keys**: after `JOIN`, autocomplete offers the related tables
  with the `ON` condition written; after `ON`, just the condition.
- **Unknown tables are underlined** as you type; hover for the likely name and a
  one-click fix, including an alias written the wrong way round.
- **Several columns at once**: where a column list can go, tick columns in the
  popup with `Space` (`Ctrl+Space` if you've typed a filter, `Ctrl+A` for all) and
  `Enter` inserts them in that order. `Tab` straight after `*` or `p.*` writes out
  its columns. Or expand a table in the sidebar and tick columns there, to insert
  them or to generate a `SELECT` (related tables joined), `INSERT` or `UPDATE`.
- **Syntax reminder**: highlight a keyword, such as `SELECT` or `GROUP BY` (a
  double-click will do), for examples of it, from the simplest to the full form.
  `Esc` closes it.
- **Descriptions for foreign keys**: in the sidebar, open a foreign key such as
  `category_id` and tick `description` in the table it points to, then **SELECT**. The
  join is written for you and the column headed `category_description`. Rows with an
  empty key are kept, and two keys to the same table each get their own join. It needs
  the key to be declared (`REFERENCES`).
- **Results grid**, up to 10,000 rows: click a column name to sort, drag its edge to
  resize (double-click to fit), **Find in results** to search every column, and
  **Filters** for a box per column (`abc`, `=abc`, `!abc`, `>5`, `null`, `!null`).
  Double-click a cell, or press `Enter`, to see all of a long value.
- **Editing cells** (with `--write`): double-click a cell, or just type over it. Edits
  wait, highlighted, until you **Preview changes** and commit them, all or nothing.
  Each row must still hold the values you were looking at, so a change your app made
  meanwhile is never overwritten. `Delete` sets NULL, `Ctrl+Z` takes back the last
  edit. It works on a query of one table that includes its primary key (or `rowid`).
- **Adding and deleting rows**, in the same results: **Add row** starts a blank one,
  **Duplicate** copies the selected rows without their key, **Delete row** crosses
  them out. All of it waits for the same preview and commit as edited cells, and
  `Ctrl+Z` takes back one step at a time. What you leave blank gets its default.
- **Snapshots** (with `--write`): see what each committed change was preceded by, compare
  that snapshot with the database now, and restore it. The current state is
  snapshotted first, so a restore can be undone too. It's safe while your app is
  connected, but its changes since then are undone along with yours.
- **Explain**: how SQLite would run a statement, in plain words, with the steps likely
  to be slow highlighted.
- **Copying**: select cells by dragging, `Shift`+click, the arrow keys, a row number
  or `Ctrl`+clicking a column name. `Ctrl+C` pastes into a spreadsheet; **Copy as**
  gives CSV, JSON, Markdown or `INSERT` statements for the selection, or for every
  row shown.
- **Export CSV / text** covers the whole result, past the grid's cap and regardless
  of its filters.
- **Cancel** stops a query that's taking too long. Statements that change data are
  left to finish, so the outcome is never in doubt.
- **History**: search every statement you've run and reopen one in a new tab. It
  lasts until the browser tab closes; `--history` keeps the last 1,000 in the
  sidecar instead. SQL can contain personal data, which is why that's opt-in.
- **Which computer you're on**: the header names it, and each server can have its own
  background colour. See [A colour for each server](docs/OPERATIONS.md#a-colour-for-each-server).
- Read-only **schema tabs** (columns, indexes, FKs, `CREATE` statement).
- **Document schema**: tick tables → download a Markdown file of their `CREATE`
  statements, named after the database and headed with its full path.
- **About** (or click the version number): version, build date, commit, SQLite version,
  file locations and more, to copy when looking into a problem.
- **Snippets**: saved queries, **per database**. There are no logins, so everyone who
  can open the workbench shares them, and can change or delete any of them.
- **Connect to** selector: switch between local databases in the data dir, or
  open a remote project's database over SSH
  ([how](docs/OPERATIONS.md#open-a-project-from-the-menu)). **Open…** beside it opens any SQLite
  file on your computer (Linux desktop only, with kdialog or zenity).
- **Allow editing** switches to read/write, and **Make read-only** back. A
  double-clicked cell offers it too.
- Tab state persists across refresh via `sessionStorage`; `--persist-tabs` keeps
  it across browser restarts too, in the sidecar.

## Supporting a remote database

To work directly on the live file, name the machine as you would for `scp`:

```bash
sqlite-workbench myserver:/srv/myapp/app.db      # read-only, until you allow editing
```

It runs the workbench over there, tunnels its page here through your own `ssh`, and
stops both ends on `Ctrl+C`. The workbench must be installed on that machine:
[Working directly on the server](docs/OPERATIONS.md#working-directly-on-the-server).

For the "stop the service, edit the live DB, put it back" case there's a thin,
reviewable ops layer driven by a project registry — see
**[docs/OPERATIONS.md](docs/OPERATIONS.md)**. In short:

```bash
cp projects.example.json projects.json          # add your hosts/paths (git-ignored)

bun run scripts/remote.js investigate <project>  # read-only, on a downloaded copy
bun run scripts/remote.js edit        <project>  # stop → download → edit → verify → upload → restart
```

The scripts print every `ssh`/`scp` command, support `--dry-run`, and can emit a
runnable bash script (`--script`) so you can read and run it by hand — trust
nothing you haven't read. Guard rails: back up the remote original, recover
what a killed service left in its `-wal` or `-journal`, verify with
`PRAGMA integrity_check`, refuse to upload if the remote changed under you, and
support service-owned databases via a per-project `"sudo": true`.

## The one caveat: two processes, one SQLite file

This tool is a **second process** writing a file the host app also writes, and
SQLite is single-writer. So:

- **WAL is recommended.** The tool detects the journal mode on startup and warns
  (loudly, once) if it isn't WAL; it never flips someone else's journal mode
  silently. `--set-wal` opts in.
- A `busy_timeout` makes a write wait for the app's write instead of erroring.
- A long workbench write can briefly block the host app's writes and vice-versa.
  Fine for small/internal apps; state it plainly for high-write ones.
- Bind to `127.0.0.1` (the default) and reach it over an SSH tunnel; a tool that
  can `DELETE FROM` should not be internet-reachable. `--host 0.0.0.0` is an
  explicit opt-in.

## Development

```bash
bun test            # test/safety.test.js holds the safety guarantees
```

Layout:

```
bin/cli.js            # arg parsing → starts the server + friendly banner
bin/compiled.js       # the same, as the entry point of the compiled app
src/app/              # the app window and file dialogs (--app)
src/remote/
  connect.js          # starts the workbench on another machine and tunnels to it
  cli.js              # sqlite-workbench host:/path, in the terminal
src/server/
  core.js             # framework-agnostic request handlers (the safety core)
  sqlite.js           # bun:sqlite: ro/rw connections, snapshots, WAL check
  server.js           # Bun.serve wrapper; switchable connection; serves the UI
  embed.js            # the workbench inside another app, for one database
  routes.js           # the API routes both of those have
  exec.js             # runs each statement in its own process (exec-child.js)
  client-bundle.js    # bundles src/client; client-assets.js picks that or the embedded copy
  guard.js            # refuses requests from other websites
  sidecar.js          # .workbench/<db>.sqlite: audit trail, snippets, history
  registry.js         # project registry loader
  remote-session.js   # passes the page's requests on to a workbench on a server
  opsplan.js          # generates the runnable ops scripts
src/shared/
  values.js           # how values travel, display and export
  sql.js              # tokenizer + statement splitter
  names.js            # quoting names, making up aliases
  history.js          # what one line of query history says
  params.js           # finds :id and the like, which need values
src/client/
  workbench.js        # the Shadow-DOM <sqlite-workbench> web component
  editor.js           # the CodeMirror SQL editor
  complete.js         # what autocomplete offers, and in what order
  scope.js            # which tables and aliases the caret can see
  problems.js         # finds table names that don't exist
  syntax.js           # the syntax reminder: its examples, and which keyword is highlighted
  syntax-tip.js       # showing it in the editor
  picker.js           # ticking several columns in the autocomplete popup
  relations.js        # joins, from the catalog's foreign keys
  expand.js           # `*` written out as its columns
  generate.js         # SQL from columns ticked in the sidebar
  schema-doc.js       # the Markdown file from "Document schema"
  grid.js             # the results table
  rows.js             # sorting and filtering its rows
  copy.js             # its rows as CSV, JSON, Markdown or INSERT
  clipboard.js        # copying, also where the clipboard API is missing
  history.js          # query history kept by the browser
  params.js           # what's typed for :id and the like, as values
  edits.js            # which cells can be edited, and the edits waiting
  plan.js             # query plans in plain words
  index.html          # minimal shell that mounts it
scripts/sample.js     # makes data/sample.db, to try the workbench on
scripts/remote.js     # investigate / edit dispatcher for remote projects
test/projects.test.js # projects on this computer, links to them, and the read-only lock
test/embed.test.js    # inside another app: who may do what, and one database only
test/connect.test.js  # opening a remote database, with fake-ssh.js as the network
test/edit.test.js     # editing the right row, and restoring the right snapshot
test/remote.test.js   # the remote edit flow, against a stand-in ssh and scp
test/safety.test.js   # the read-only boundary, rollback, and snapshot tests
docs/OPERATIONS.md    # the remote-support runbook
```

Runtime is Bun-only for now (single `src/server/sqlite.js` adapter keeps a future
Node port isolated).

## License

[MIT](LICENSE).
