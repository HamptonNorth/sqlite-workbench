// <sqlite-workbench> — the whole UI. Ported from a reference implementation with
// three deliberate changes for the standalone tool:
//
//   1. SHADOW DOM + self-contained styles (below). The reference rendered into
//      the light DOM so the host app's Tailwind cascaded in; a standalone tool
//      wants the opposite - it can't depend on, or leak into, any host page.
//   2. A tiny in-component fetch wrapper on a configurable API base (the `base`
//      attribute, default "/api") instead of the app's shared api.js helpers.
//   3. Write capability comes from GET {base}/capabilities, not the host app's
//      admin session.
//
// DESKTOP-ONLY BY DESIGN: full-viewport layout with a drag-to-resize splitter.
//
// Two safety behaviours the UI makes obvious, both enforced server-side:
//   * read-only users run on a READONLY connection - SQLite rejects any write.
//   * a write runs in a transaction ROLLED BACK unless the user commits, so the
//     default outcome of a mistake is "nothing happened, here's what it would
//     have changed".

import { LitElement, html, css } from "lit";
import { guard } from "lit/directives/guard.js";
import { createEditor } from "./editor.js";
import { schemaDoc } from "./schema-doc.js";
import { findTable, keyId, resolvePick } from "./relations.js";
import { generateSelect, generateInsert, generateUpdate, canWriteTo, columnList } from "./generate.js";
import { displayValue, formatTable, sqlLiteral } from "../shared/values.js";
import { splitStatements } from "../shared/sql.js";
import { historyEntry } from "../shared/history.js";
import { loadHistory, addHistory, clearHistory, searchHistory } from "./history.js";
import { copyText } from "./clipboard.js";
import { clearPending, collectEdits, editPlan, pendingCount } from "./edits.js";
import { parameters } from "../shared/params.js";
import { kindOf, valueOf } from "./params.js";
import { readPlan } from "./plan.js";
import { newView } from "./grid.js";   // also registers <wb-grid>

// LIMIT put into the SELECT when you browse a table from the ↳ link. Well under
// the server's row cap, so a browse shows a complete result.
const BROWSE_LIMIT = 500;

// Cancel appears once a statement has run this long; most are done sooner.
const CANCEL_AFTER_MS = 300;

// How often to ask whether the connection to a server is still up.
const REMOTE_CHECK_MS = 5000;

// Matches listed at once in the history window.
const HISTORY_SHOWN = 200;

// Shell-quote an argument so a copied command works even when a project name has
// spaces or parens (e.g. "prod db (eu-west)"). Mirrors scripts/remote.js.
function shQuote(a) {
  const s = String(a);
  return /[^A-Za-z0-9_@%+=:,./-]/.test(s) ? `'${s.replace(/'/g, "'\\''")}'` : s;
}

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

// ---- lightweight SQL colouring (STATIC text only) --------------------------
// Used for the CREATE statement on a schema tab. The editor does its own.
const SQL_KEYWORDS = new Set([
  "ADD","ALL","ALTER","AND","AS","ASC","AUTOINCREMENT","BEGIN","BETWEEN","BLOB","BOOLEAN","BY",
  "CASE","CAST","CHECK","COLLATE","COLUMN","COMMIT","CONSTRAINT","CREATE","CROSS","CURRENT_TIMESTAMP",
  "DATE","DATETIME","DEFAULT","DELETE","DESC","DISTINCT","DROP","ELSE","END","EXISTS","FOREIGN","FROM",
  "FULL","GROUP","HAVING","IF","IN","INDEX","INNER","INSERT","INT","INTEGER","INTO","IS","JOIN","KEY",
  "LEFT","LIKE","LIMIT","NOT","NULL","NUMERIC","OFFSET","ON","OR","ORDER","OUTER","PRIMARY","REAL",
  "REFERENCES","RIGHT","ROLLBACK","SELECT","SET","TABLE","TEXT","THEN","TRANSACTION","UNION","UNIQUE",
  "UPDATE","VALUES","VARCHAR","VIEW","WHEN","WHERE","WITH",
]);
const SQL_TOKEN = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^']|'')*')|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*)|(\s+)|([\s\S])/g;

function sqlTokens(src) {
  const out = [];
  SQL_TOKEN.lastIndex = 0;
  let m;
  while ((m = SQL_TOKEN.exec(String(src ?? ""))) !== null) {
    if (m[1])      out.push({ t: "comment", v: m[1] });
    else if (m[2]) out.push({ t: "string",  v: m[2] });
    else if (m[3]) out.push({ t: "number",  v: m[3] });
    else if (m[4]) out.push({ t: SQL_KEYWORDS.has(m[4].toUpperCase()) ? "kw" : "plain", v: m[4] });
    else           out.push({ t: "plain",   v: m[5] ?? m[6] });
  }
  return out;
}
const highlightSql = (src) =>
  sqlTokens(src).map((tok) => (tok.t === "plain" ? tok.v : html`<span class="tok-${tok.t}">${tok.v}</span>`));

let tabSeq = 0;
const sqlTab    = (sql = "") => ({ id: ++tabSeq, name: `Query ${tabSeq}`, kind: "sql", sql, snippetId: null });
const schemaTab = (schema)   => ({ id: ++tabSeq, name: schema.name, kind: "schema", schema });

// Open tabs survive navigation and refresh. sessionStorage NOT localStorage: a
// query can hold personal data, and sessionStorage is wiped when the tab closes,
// so working SQL doesn't outlive the session on a shared machine. Results are
// deliberately not persisted (re-runnable, can be thousands of rows).
//
// The server can opt out of that default with --persist-tabs, which mirrors the
// same state into the database's sidecar so it survives a browser restart. Note
// localStorage would NOT do here: it is keyed by origin, i.e. including the
// port, and the workbench takes whatever port is free - open on 10000 instead of
// 9999 and the tabs are gone. The sidecar follows the database instead.
const STORE_KEY = "sqlite-workbench.tabs";
const SAVE_DEBOUNCE_MS = 750;

function validTabState(s) {
  return s && Array.isArray(s.tabs) && s.tabs.length > 0 ? s : null;
}

function loadTabState(key) {
  try {
    return validTabState(JSON.parse(sessionStorage.getItem(key) || "null"));
  } catch { return null; }
}

// The secret this workbench may want (--token). It arrives after the # of the address,
// which browsers don't send, and is taken out of sight at once. sessionStorage, so a
// reload keeps it, and each port has its own.
const TOKEN_KEY = "sqlite-workbench.token";
const PLACE_KEY = "sqlite-workbench.place";
let token = null;
// With it, from "sqlite-workbench host:/path", may come what that computer calls the
// server and its colour there: { name, remote, colour }.
let linkPlace = null;

function takeToken() {
  const link = new URLSearchParams(window.location.hash.slice(1)), given = link.get("token");
  if (given) {
    token = given;
    linkPlace = link.get("server") ? { name: link.get("server"), remote: true, colour: link.get("colour") } : null;
    try {
      sessionStorage.setItem(TOKEN_KEY, given);
      sessionStorage.setItem(PLACE_KEY, JSON.stringify(linkPlace));
    } catch { /* lasts until a reload */ }
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    return true;
  }
  try {
    token ??= sessionStorage.getItem(TOKEN_KEY);
    linkPlace ??= JSON.parse(sessionStorage.getItem(PLACE_KEY));
  } catch { /* none */ }
  return false;
}

const withToken = (headers = {}) => (token ? { ...headers, "x-workbench-token": token } : headers);

// A server always has a colour, so that it can't pass for this computer.
const SERVER_COLOUR = "#d97706";
const placeColour = (place) =>
  (place?.colour && CSS.supports("color", place.colour) ? place.colour : place?.remote ? SERVER_COLOUR : null);

class SqlWorkbench extends LitElement {
  static properties = {
    _tables:   { state: true },
    _snippets: { state: true },
    _tabs:     { state: true },
    _active:   { state: true },
    _result:   { state: true },
    _cellView: { state: true },
    _wrapCells: { state: true },
    _docTables:{ state: true },
    _docBusy:  { state: true },
    _topH:     { state: true },
    _availH:   { state: true },
    _error:    { state: true },
    _notice:   { state: true },
    _busy:     { state: true },
    _canWrite: { state: true },
    _canSwitch: { state: true },  // between read-only and read/write
    _locked:   { state: true },   // why this database may only be looked at | null
    _canOpen:  { state: true },   // any database, through a file dialog
    _databases:{ state: true },   // { current, local[], projects[] } | null
    _projectInfo: { state: true },// a remote project shown in the "how to" modal | null
    _projectError: { state: true }, // why it could not be opened, in that modal | null
    _remote:   { state: true },   // { project, server, lost } when the open database is on a server | null
    _place:    { state: true },   // { name, remote, colour } the computer the open database is on | null
    _connecting: { state: true }, // { name, cancelling } the project being opened | null
    _scripts:  { state: true },   // { investigate?, edit? } cached full scripts
    _scriptOpen:{ state: true },  // { investigate?:bool, edit?:bool }
    _catalog:  { state: true },   // tables, columns, keys, functions - see GET /catalog
    _openTables:{ state: true },  // Set of tables whose columns are listed in the sidebar
    _openKeys: { state: true },   // Set of "table\0column" whose lookup columns are listed
    _picked:   { state: true },   // [{ table, column, via }] ticked there, in order
    _version:  { state: true },   // server version string, for the header
    _job:      { state: true },   // { id, slow, cancelling } the run or export under way | null
    _review:   { state: true },   // { body, changes, r } edits previewed, about to be committed | null
    _ask:      { state: true },   // { sql, fields: [{ name, text, kind }] } the values being asked for | null
    _about:    { state: true },   // what the About box shows | null
    _plan:     { state: true },   // { steps, sql } the query plan on show | null
    _snaps:    { state: true },   // { list, open, diff, error } the snapshots window | null
    _history:  { state: true },   // { entries, search } while its window is open | null
  };

  constructor() {
    super();
    this.base = "/api";
    this._tables = [];
    this._snippets = [];

    this._persistTabs = false;   // set from /capabilities
    this._saveTimer = null;
    this._tabs = [sqlTab()];
    this._active = this._tabs[0].id;
    this._topH = 260;
    this._wrapCells = false;

    this._result = null;
    this._cellView = null;
    this._docTables = null;
    this._docBusy = false;
    this._availH = 0;
    this._error = "";
    this._notice = "";
    this._busy = false;
    this._canWrite = this._canSwitch = this._canOpen = false;
    this._databases = null;
    this._projectInfo = this._projectError = null;
    this._remote = this._connecting = this._place = null;
    this._scripts = {};
    this._scriptOpen = {};
    this._version = "";
    this._catalog = {};
    this._openTables = new Set();
    this._openKeys = new Set();
    this._picked = [];
    this._editor = null;        // created on first render, once there's a shadow root
    this._job = null;
    this._history = null;
    this._review = this._ask = null;
    this._plan = this._about = null;
    this._snaps = null;
    this._serverHistory = false;  // set from /capabilities: --history
    this._gridViews = new Map(); // tab id -> how its grid is sorted, filtered and sized
    this._dbPath = undefined;   // the database this page is showing
    // Part of another app's page (the `embedded` attribute; see src/server/embed.js).
    // Then the address, the title and who is signed in are that app's business.
    this._embedded = false;
    this._storeKey = null;      // where open tabs are kept, once that's known
  }

  async connectedCallback() {
    super.connectedCallback();
    this.base = this.getAttribute("base") || "/api";
    this._embedded = this.hasAttribute("embedded");
    if (!this._embedded) {
      takeToken();
      // The address of a restarted workbench, pasted over this page, doesn't load it again.
      this._onHash = () => { if (takeToken()) window.location.reload(); };
      window.addEventListener("hashchange", this._onHash);
      this._useStore(STORE_KEY);
    }
    await this._loadAll();
  }

  // Open tabs from earlier in this browser tab, and where to keep them from now on.
  _useStore(key) {
    if (this._storeKey === key) return;
    this._storeKey = key;
    const saved = loadTabState(key);
    this._hadSessionTabs = !!saved;
    if (saved) this._showTabs(saved);
  }
  _showTabs(saved) {
    this._tabs = saved.tabs;
    tabSeq = Math.max(tabSeq, ...saved.tabs.map((t) => Number(t.id) || 0));
    this._active = saved.tabs.some((t) => t.id === saved.active) ? saved.active : saved.tabs[0].id;
    this._topH = Number(saved.topH) || this._topH;
    this._wrapCells = !!saved.wrapCells;
  }

  firstUpdated() {
    this._measure();
    this._onResize = () => this._measure();
    window.addEventListener("resize", this._onResize);
    this._onEscape = (e) => {
      if (e.key !== "Escape") return;
      if (this._cellView) this._cellView = null;
      else if (this._ask) this._closeAsk();
      else if (this._busy) return;                 // a commit or restore is under way
      else this._review = this._about = this._plan = this._snaps = this._history = null;
    };
    window.addEventListener("keydown", this._onEscape);
    // Closing the browser tab doesn't reliably run disconnectedCallback, and a
    // debounced save in flight would be lost. pagehide is the one that fires.
    this._onHide = () => this._flushTabState();
    window.addEventListener("pagehide", this._onHide);
    this._onLeave = (e) => { if (this._unsaved) e.preventDefault(); };
    window.addEventListener("beforeunload", this._onLeave);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    clearInterval(this._remoteTimer);
    if (this._onHash) window.removeEventListener("hashchange", this._onHash);
    if (this._onResize) window.removeEventListener("resize", this._onResize);
    if (this._onHide) window.removeEventListener("pagehide", this._onHide);
    if (this._onLeave) window.removeEventListener("beforeunload", this._onLeave);
    if (this._onEscape) window.removeEventListener("keydown", this._onEscape);
    this._persist();
    this._flushTabState();
  }

  // Write pending tab state now, past the debounce. keepalive so the request
  // outlives the page; sessionStorage has already been written synchronously.
  _flushTabState() {
    if (!this._persistTabs) return;
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    try {
      fetch(`${this.base}/tab-state`, {
        method: "PUT",
        headers: withToken({ "content-type": "application/json" }),
        body: JSON.stringify({ state: this._tabState() }),
        keepalive: true,
      });
    } catch { /* nothing more we can do at unload */ }
  }

  updated() {
    this._persist();
    const colour = placeColour(this._place);
    if (colour) this.style.setProperty("--place", colour); else this.style.removeProperty("--place");
    // Picking an entry isn't yet being connected to it: always show what is open.
    const menu = this.renderRoot.querySelector(".connect select");
    if (menu) menu.value = this._connectValue();
  }

  _tabState() {
    return { tabs: this._tabs, active: this._active, topH: this._topH, wrapCells: this._wrapCells };
  }

  _persist() {
    if (!this._storeKey) return;
    const state = this._tabState();
    try {
      sessionStorage.setItem(this._storeKey, JSON.stringify(state));
    } catch { /* quota / private mode - losing scratch state isn't fatal */ }

    // Mirror to the sidecar when the server allows it. Debounced: _persist runs
    // on every Lit update, i.e. on every keystroke in the editor.
    if (!this._persistTabs) return;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this._saveTabState(state), SAVE_DEBOUNCE_MS);
  }

  async _saveTabState(state) {
    try {
      await fetch(`${this.base}/tab-state`, {
        method: "PUT",
        headers: withToken({ "content-type": "application/json" }),
        body: JSON.stringify({ state }),
      });
    } catch { /* the session still works from sessionStorage */ }
  }

  // Restore from the sidecar. Only when sessionStorage had nothing - a live
  // session's own tabs are newer than anything on disk, and must not be
  // clobbered by a slower fetch landing after the constructor.
  async _restoreTabs() {
    if (!this._persistTabs || this._hadSessionTabs) return;
    let saved = null;
    try { saved = validTabState((await this._get("/tab-state")).state); } catch { return; }
    if (saved) this._showTabs(saved);
  }

  _measure() {
    const top = this.getBoundingClientRect().top;
    this._availH = Math.max(360, Math.round(window.innerHeight - top - 12));
  }

  get _tab() { return this._tabs.find((t) => t.id === this._active) ?? this._tabs[0]; }
  get _isSql() { return this._tab?.kind === "sql"; }
  // The last result, only while its own tab is showing.
  get _shown() { return this._result?.tabId === this._active ? this._result : null; }
  // Cells edited, and rows added or deleted, but not committed. They belong to the one result we hold, so
  // anything about to replace that asks first.
  get _unsaved() { return pendingCount(this._result); }
  _mayDiscard() {
    const n = this._unsaved;
    if (n !== (this._result?.edits?.size ?? 0)) return confirm(`Discard ${n} change${n === 1 ? "" : "s"} that ${n === 1 ? "hasn't" : "haven't"} been saved?`);
    return !n || confirm(`Discard ${n} edited cell${n === 1 ? "" : "s"} that ${n === 1 ? "hasn't" : "haven't"} been saved?`);
  }
  // A previewed write that may be committed: only while the editor still holds
  // exactly the SQL that was previewed.
  get _pending() {
    const r = this._shown;
    return r?.mode === "write" && !r.committed && r.sql === this._tab.sql ? r : null;
  }

  // ---- API ------------------------------------------------------------------
  // Inside another app editing is on for this page only, so the page says so each time.
  _headers() {
    return this._embedded ? (this._canWrite ? { "x-workbench-editing": "1" } : {}) : withToken();
  }
  async _api(method, path, body) {
    const init = { method, headers: this._headers(), credentials: "same-origin", cache: "no-store" };
    if (body !== undefined) { init.headers["content-type"] = "application/json"; init.body = JSON.stringify(body); }
    const res = await fetch(this.base + path, init);
    const data = await res.json().catch(() => ({}));
    if (data.code === "remote_lost") this._lostRemote(data.error);
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { code: data.code });
    return data;
  }
  _get(p) { return this._api("GET", p); }
  _post(p, b) { return this._api("POST", p, b); }
  _put(p, b) { return this._api("PUT", p, b); }
  _del(p) { return this._api("DELETE", p); }

  // ---- data -----------------------------------------------------------------
  async _loadCaps() {
    try {
      const caps = await this._get("/capabilities");
      this._canWrite = !!caps.canWrite;
      this._canSwitch = !!caps.canSwitch;
      this._noSnapshots = caps.snapshots === false;   // not for this person
      this._locked = caps.locked ?? null;
      this._canOpen = !!caps.canOpen;
      this._version = caps.version ?? "";
      this._dbPath = caps.database?.path;
      // Someone else may sign in later in the same browser tab, so each has their own.
      this._user = caps.user ?? null;
      if (this._embedded) this._useStore(`${STORE_KEY}:${this.base}:${this._user}`);
      this._remote = caps.remote ?? null;
      this._place = linkPlace ?? caps.place ?? null;
      this._watchRemote();
      this._persistTabs = !!caps.persistTabs;
      this._serverHistory = !!caps.history;
      // A project's database is already named after its server.
      const on = this._place?.remote && !this._remote ? `${this._place.name}: ` : "";
      if (caps.database?.name && !this._embedded) document.title = `${on}${caps.database.name} - SQLite Workbench`;
      if (caps.app) this._holdWindow();
    } catch { this._canWrite = false; }
    await this._restoreTabs();
  }

  // Tells the app its window is still open; it quits when this drops. Reconnects
  // at once the first time, because timers are slow in a minimised window.
  _holdWindow() {
    if (this._window) return;
    const connect = () => {
      const ws = this._window = new WebSocket(`${location.origin.replace("http", "ws")}${this.base}/window`);
      let opened = false;
      ws.onopen = () => { opened = true; };
      ws.onmessage = (e) => { if (e.data === "close") window.close(); };
      ws.onclose = () => { if (opened) connect(); else setTimeout(connect, 1000); };
    };
    connect();
  }

  async _loadTables() {
    try { this._tables = (await this._get("/tables")).tables ?? []; }
    catch (e) { this._error = e.message; }
  }

  async _loadSnippets() {
    try { this._snippets = (await this._get("/snippets")).snippets ?? []; }
    catch { this._snippets = []; }
  }

  // What autocomplete can offer. Failing is not worth an error banner, you just
  // get no suggestions.
  async _loadCatalog() {
    try { this._catalog = await this._get("/catalog"); }
    catch { this._catalog = {}; }
    this._editor?.catalogChanged();
    // Forget ticks on columns that are gone, after a switch or a committed change.
    this._picked = this._picked.filter((p) => resolvePick(p, this._catalog));
  }

  async _loadDatabases() {
    if (this._embedded) return;                  // there's only the one
    try { this._databases = await this._get("/databases"); }
    catch { this._databases = null; }
  }

  // The <select> value for the currently-connected database.
  _connectValue() {
    const dbs = this._databases;
    if (dbs?.project) return dbs.projects?.some((p) => p.name === dbs.project) ? `project:${dbs.project}` : "current";
    const cur = dbs?.current?.name;
    return dbs?.local?.some((l) => l.name === cur) ? `local:${cur}` : "current";
  }

  _onConnectChange(e) {
    const val = e.target.value;
    e.target.value = this._connectValue();       // until it's really open
    if (val === "current") return;
    if (val.startsWith("project:")) {
      const p = this._databases?.projects?.find((p) => p.name === val.slice("project:".length));
      if (!p) return;
      if (!p.local && (!this._databases.canConnect || !p.host || !p.remoteDb)) this._showProject(p);
      else if (this._mayDiscard()) this._openProject(p);
      return;
    }
    if (!this._mayDiscard()) return;
    if (val.startsWith("local:")) this._connectTo(val.slice("local:".length));
  }

  // How to work on a project without connecting to it, and why connecting failed.
  _showProject(p, error = null) {
    this._projectInfo = p;
    this._projectError = error;
    this._scripts = {};        // fresh per project
    this._scriptOpen = {};
  }

  // Open a project's database, over SSH unless it's on this computer. What's open now
  // stays open until it answers.
  async _openProject(p) {
    if (this._connecting) return;
    this._projectInfo = null;
    if (p.local) return this._switchDb(() => this._post("/remote/connect", { name: p.name }));
    this._connecting = { name: p.name, cancelling: false };
    await this._switchDb(() => this._post("/remote/connect", { name: p.name }), (e) => this._showProject(p, e.message));
    this._connecting = null;
  }
  _cancelConnecting() {
    this._connecting = { ...this._connecting, cancelling: true };
    this._post("/remote/cancel", {}).catch(() => { /* its own outcome will show */ });
  }

  // Back to the local database that was open before.
  _disconnect() {
    if (this._busy || !this._mayDiscard()) return;
    return this._switchDb(() => this._post("/remote/disconnect", {}));
  }

  // The same database again, so everything on the page still belongs to it.
  async _reconnect() {
    if (this._busy) return;
    const name = this._remote.project;
    this._error = ""; this._notice = ""; this._busy = true;
    this._connecting = { name, cancelling: false };
    try {
      const { cancelled, database } = await this._post("/remote/connect", { name });
      if (cancelled) return;
      const same = database.path === this._dbPath;   // projects.json may have been edited
      if (!same) this._forgetDb();
      await this._loadAll();
      this._notice = `Connected to ${database.name} again, read-only.`;
    } catch (e) { this._error = e.message; }
    finally { this._busy = false; this._connecting = null; }
  }

  // Say so when the connection drops, rather than at the next thing you try.
  _watchRemote() {
    clearInterval(this._remoteTimer);
    if (!this._remote || this._remote.lost) return;
    this._remoteTimer = setInterval(async () => {
      const db = this._dbPath;
      const now = await this._get("/remote/status").catch(() => null);
      if (now?.lost && now.database.path === db && db === this._dbPath) this._lostRemote(now.lost);
    }, REMOTE_CHECK_MS);
  }
  _lostRemote(why) {
    if (!this._remote || this._remote.lost) return;
    this._remote = { ...this._remote, lost: why };
    this._canWrite = this._canSwitch = false;       // Reconnect asks again
    this._notice = "";
    this._watchRemote();
  }

  // Switch the server to another local database and reload everything for it.
  _connectTo(name) { return this._switchDb(() => this._post("/connect", { name })); }

  // Any database on this computer, picked in the desktop's own file dialog.
  _openFile() {
    if (this._busy || !this._mayDiscard()) return;
    return this._switchDb(() => this._post("/open", {}));
  }

  async _switchMode() {
    if (this._busy || (this._canWrite && !this._mayDiscard())) return;
    this._error = ""; this._notice = ""; this._busy = true;
    try {
      this._canWrite = (await this._post("/mode", { write: !this._canWrite, db: this._dbPath })).canWrite;
      if (!this._canWrite) {                    // nothing left that could be saved
        if (this._result) this._result = this._withoutPending(this._result);
        if (this._result?.mode === "write" && !this._result.committed) this._result = null;
      }
      this._notice = this._canWrite ? "Editing is on. Changes are still previewed before they're saved." : "Read-only: nothing can be changed.";
    } catch (e) { this._failed(e); }
    finally { this._busy = false; }
  }

  // From the viewer that a double-click opens while read-only.
  async _editViewed({ r, c }) {
    this._cellView = null;
    await this._switchMode();
    if (!this._canWrite) return;
    await this.updateComplete;
    const grid = this.renderRoot.querySelector("wb-grid");
    await grid?.updateComplete;
    grid?._openOrEdit(r, c);
  }

  _loadAll() {
    return Promise.all([this._loadCaps(), this._loadTables(), this._loadSnippets(), this._loadDatabases(), this._loadCatalog()]);
  }

  // Drop what describes the OLD database; keep scratch SQL tabs.
  _forgetDb() {
    this._tabs = this._tabs.filter((t) => t.kind === "sql");
    if (this._tabs.length === 0) this._tabs = [sqlTab()];
    if (!this._tabs.some((t) => t.id === this._active)) this._active = this._tabs[0].id;
    this._result = null;
    this._picked = [];
    this._openTables = new Set();
    this._openKeys = new Set();
  }

  async _switchDb(ask, onError = (e) => { this._error = e.message; }) {
    this._error = ""; this._notice = ""; this._busy = true;
    try {
      const { cancelled, database } = await ask();
      if (cancelled) return;
      this._forgetDb();
      await this._loadAll();
      this._notice = `Connected to ${database.name}.`;
    } catch (e) {
      onError(e);
      await this._loadDatabases();   // resync the dropdown to reality
    } finally {
      this._busy = false;
    }
  }

  async _openSchema(name) {
    this._error = "";
    const open = this._tabs.find((t) => t.kind === "schema" && t.name === name);
    if (open) { this._active = open.id; return; }
    try {
      const schema = await this._get(`/schema/${encodeURIComponent(name)}`);
      const t = schemaTab(schema);
      this._tabs = [...this._tabs, t];
      this._active = t.id;
    } catch (e) { this._error = e.message; }
  }

  _selectFrom(name) {
    const t = sqlTab(`SELECT * FROM "${name.replace(/"/g, '""')}" LIMIT ${BROWSE_LIMIT};`);
    t.name = `Browse ${t.id}`;
    this._tabs = [...this._tabs, t];
    this._active = t.id;
  }

  // ---- picking columns ---------------------------------------------------------
  _toggleTable(name) {
    const open = new Set(this._openTables);
    if (!open.delete(name)) open.add(name);
    this._openTables = open;
  }
  _toggleKey(table, column) {
    const open = new Set(this._openKeys), id = `${table}\0${column}`;
    if (!open.delete(id)) open.add(id);
    this._openKeys = open;
  }
  // `via` is the foreign key a lookup column is reached by; see resolvePick.
  _isPicked(table, column, via) { return this._picked.some((p) => p.table === table && p.column === column && p.via === via); }
  _pick(table, column, via) {
    this._picked = this._isPicked(table, column, via)
      ? this._picked.filter((p) => !(p.table === table && p.column === column && p.via === via))
      : [...this._picked, { table, column, via }];
  }
  _pickAll(table, on) {
    const others = this._picked.filter((p) => p.table !== table || p.via);
    this._picked = on ? [...others, ...this._catalog.tables[table].columns.map((c) => ({ table, column: c.name }))] : others;
  }

  _insertPicked() {
    const { sql, caret } = this._editor;
    this._editor.insert(columnList(this._picked, { sql, caret, catalog: this._catalog }));
    this._picked = [];
  }
  // Generated statements open in a tab of their own, never over your query.
  _generate(write) {
    const t = sqlTab(write(this._picked, this._catalog, { limit: BROWSE_LIMIT }));
    this._tabs = [...this._tabs, t];
    this._active = t.id;
    this._picked = [];
    this.updateComplete.then(() => this._editor.focus());   // ready to fill in or run
  }

  _renderColumns(table) {
    const columns = this._catalog.tables?.[table]?.columns ?? [];
    const all = columns.length > 0 && columns.every((c) => this._isPicked(table, c.name));
    return html`
      <ul class="cols">
        <li><label><input type="checkbox" .checked=${all} @change=${(e) => this._pickAll(table, e.target.checked)}>
          <span class="muted">all columns</span></label></li>
        ${columns.map((c) => {
          const keys = this._keysAt(table, c.name), open = this._openKeys.has(`${table}\0${c.name}`);
          return html`
          <li>${keys.length ? html`<button class="twist" title=${`Look up columns in ${keys.map((k) => k.table).join(" or ")}`} aria-expanded=${open}
            @click=${() => this._toggleKey(table, c.name)}>${open ? "▾" : "▸"}</button>` : ""}<label title=${[c.name, c.type, c.pk && "primary key", c.fk && `→ ${c.fk.table}.${c.fk.column}`, c.generated && "generated"].filter(Boolean).join(" · ")}>
            <input type="checkbox" .checked=${this._isPicked(table, c.name)} @change=${() => this._pick(table, c.name)}>
            <span class="colname">${c.name}</span>
            <span class="coltype">${c.pk ? "PK " : ""}${c.fk ? "FK " : ""}${c.type.toLowerCase()}</span></label></li>
          ${open ? keys.map((k) => this._renderLookup(table, k)) : ""}`;
        })}
      </ul>`;
  }

  // A key of several columns is listed once, under its first.
  _keysAt(table, column) {
    return (this._catalog.tables[table].foreignKeys ?? []).filter((k) => k.from[0].toLowerCase() === column.toLowerCase());
  }
  _renderLookup(table, key) {
    const via = keyId(key), target = findTable(this._catalog, key.table);
    return html`
      <li class="muted lookup">→ ${target.name}</li>
      <ul class="cols lookup">
        ${target.columns.map((c) => html`
          <li><label title=${`${target.name}.${c.name}, looked up by ${key.from.join(", ")}`}>
            <input type="checkbox" .checked=${this._isPicked(table, c.name, via)} @change=${() => this._pick(table, c.name, via)}>
            <span class="colname">${c.name}</span>
            <span class="coltype">${c.pk ? "PK " : ""}${c.type.toLowerCase()}</span></label></li>`)}
      </ul>`;
  }

  _renderPicked() {
    const n = this._picked.length;
    if (!n) return "";
    const writable = this._canWrite && canWriteTo(this._picked, this._catalog);
    const lookups = this._picked.some((p) => p.via);
    return html`
      <div class="picked">
        <span class="muted">${n} column${n === 1 ? "" : "s"}</span>
        <button ?disabled=${!this._isSql || lookups}
          title=${lookups ? "Looked-up columns need a join: use SELECT" : "Insert the names at the caret, in the order ticked"}
          @click=${() => this._insertPicked()}>Insert</button>
        <button title="New tab with a SELECT, joining the tables by foreign key"
          @click=${() => this._generate(generateSelect)}>SELECT</button>
        ${writable ? html`
          <button title="New tab with an INSERT to fill in" @click=${() => this._generate(generateInsert)}>INSERT</button>
          <button title="New tab with an UPDATE to fill in" @click=${() => this._generate(generateUpdate)}>UPDATE</button>` : ""}
        <button class="clear" title="Untick all" @click=${() => { this._picked = []; }}>✕</button>
      </div>`;
  }

  // ---- tabs -----------------------------------------------------------------
  _patchTab(patch) {
    this._tabs = this._tabs.map((t) => (t.id === this._active ? { ...t, ...patch } : t));
  }
  _addTab() { const t = sqlTab(); this._tabs = [...this._tabs, t]; this._active = t.id; }
  _closeTab(id) {
    if (this._tabs.length === 1) return;
    if (this._result?.tabId === id) {
      if (!this._mayDiscard()) return;
      this._result = null;
    }
    const i = this._tabs.findIndex((t) => t.id === id);
    this._tabs = this._tabs.filter((t) => t.id !== id);
    this._gridViews.delete(id);
    if (this._active === id) this._active = this._tabs[Math.max(0, i - 1)].id;
  }

  // ---- splitter -------------------------------------------------------------
  _startResize(ev) {
    ev.preventDefault();
    const startY = ev.clientY;
    const startH = this._topH;
    const maxH = Math.max(160, (this._availH || 720) - 260);
    const move = (e) => { this._topH = Math.max(120, Math.min(maxH, startH + (e.clientY - startY))); };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.userSelect = "";
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  // ---- editor -----------------------------------------------------------------
  // One editor serves every SQL tab; the tab's `sql` stays the source of truth.
  _syncEditor(tab) {
    this._editor ??= createEditor({
      root: this.renderRoot,
      catalog: () => this._catalog,
      onChange: (sql) => this._patchTab({ sql }),
      onRun: () => this._run(false),   // for a write that's the preview - never a commit
    });
    this._editor.show(tab.id, tab.sql);
    this._editor.keepOnly(new Set(this._tabs.map((t) => t.id)));
    return this._editor.dom;
  }

  // ---- run ------------------------------------------------------------------
  // Send a statement in a way that Cancel can reach. A commit can't be cancelled,
  // so don't offer.
  async _send(path, body) {
    // Not crypto.randomUUID: browsers leave it out over plain http.
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    this._job = { id, slow: false, cancelling: false };
    const timer = !body.commit && setTimeout(() => { this._job = { ...this._job, slow: true }; }, CANCEL_AFTER_MS);
    try { return await this._post(path, { ...body, id }); }
    finally { clearTimeout(timer); this._job = null; }
  }

  async _cancel() {
    const job = this._job;
    if (!job) return;
    this._job = { ...job, cancelling: true };
    let reason = "";
    try {
      const r = await this._post("/cancel", { id: job.id });
      if (!r.cancelled) reason = r.reason;
    } catch (e) { reason = `Could not cancel: ${e.message}`; }
    // Only worth saying if it's still going; otherwise its own outcome is on show.
    if (reason && this._job?.id === job.id) { this._notice = reason; this._job = { ...this._job, cancelling: false }; }
  }

  // Cancelling is what was asked for, not something gone wrong.
  _failed(e) {
    if (e.code === "cancelled") this._notice = "Cancelled.";
    else this._error = e.message;
  }

  async _format() {
    if (!this._isSql) return;
    const src = this._tab.sql;
    if (!src.trim()) return;
    this._error = "";
    try {
      const { format } = await import("sql-formatter");
      const out = format(src, { language: "sqlite", keywordCase: "upper" });
      if (out === src) { this._notice = "Already formatted."; return; }
      this._editor.replace(out);
    } catch (e) {
      this._error = `Could not format: ${e.message}`;
    }
  }

  async _check() {
    this._error = ""; this._notice = ""; this._busy = true;
    try {
      const r = await this._post("/check", { sql: this._tab.sql });
      if (r.ok) this._notice = `Valid SQL${r.readOnly ? " (read-only)" : " — this CHANGES data"}.`;
      else this._error = r.error;
    } catch (e) { this._error = e.message; }
    finally { this._busy = false; }
  }

  async _run(commit = false, params) {
    const { id: tabId, sql } = this._tab;
    if (this._busy || !this._isSql || !sql.trim()) return;
    if (commit && !this._pending) return;
    if (commit) params = this._pending.params;      // what was previewed, never asked again
    else if (!params && this._askValues(sql)) return;
    if (!this._mayDiscard()) return;
    const db = this._dbPath, mine = this._historyKey, started = Date.now();
    const remember = (outcome) => { if (!this._serverHistory) addHistory(mine, historyEntry(sql, outcome, started)); };
    this._error = ""; this._notice = ""; this._busy = true; this._result = null;
    try {
      const r = await this._send("/run", { sql, params, commit, db });
      remember(r);
      if (r.mode === "write") this._notice = r.message;
      if (r.capped) this._notice = `Loaded the first ${r.rows.length.toLocaleString("en")} of ${r.rowCount.toLocaleString("en")} rows.${r.mode === "read" ? " Export gets all of them." : ""}`;
      // A committed change may have altered the schema, and will have the counts.
      if (r.committed) { this._loadTables(); this._loadCatalog(); }
      // Switched database while it ran: these rows belong to the old one.
      if (db === this._dbPath) this._result = { ...r, sql, params, tabId };
    } catch (e) {
      this._failed(e);
      if (e.code !== "db_changed") remember({ error: e.message, code: e.code });
    }
    finally { this._busy = false; }
  }

  // ---- values for :id and the like ----------------------------------------------
  // Asks for them if the statement has any. What was typed last time is kept with the
  // tab, like its SQL.
  _askValues(sql) {
    // The server refuses several statements at once, and values in a trigger.
    const [stmt, ...more] = splitStatements(sql);
    const wanted = !stmt || more.length || stmt.trigger ? [] : parameters(sql);
    if (!wanted.length) return false;
    const before = this._tab.values ?? {};
    this._ask = { sql, fields: wanted.map(({ name }) => ({ text: "", kind: "", ...before[name], name })) };
    this.updateComplete.then(() => {
      const first = this.renderRoot.querySelector(".ask textarea");
      first?.focus(); first?.select();
    });
    return true;
  }
  _closeAsk() {
    this._ask = null;
    this._editor.focus();
  }
  _setAsk(i, patch) {
    this._ask = { ...this._ask, fields: this._ask.fields.map((f, n) => (n === i ? { ...f, ...patch } : f)) };
  }
  _runWithValues() {
    const { sql, fields } = this._ask;
    const params = Object.fromEntries(fields.map((f) => [f.name, valueOf(f)]));
    if (sql !== this._tab.sql || Object.values(params).includes(undefined)) return;
    this._patchTab({ values: { ...this._tab.values, ...Object.fromEntries(fields.map(({ name, text, kind }) => [name, { text, kind }])) } });
    this._closeAsk();
    return this._run(false, params);
  }

  _renderAsk() {
    const a = this._ask;
    if (!a) return "";
    const ready = a.fields.every((f) => valueOf(f) !== undefined);
    return html`
      <div class="modal" @click=${() => this._closeAsk()}>
        <div class="dialog ask" role="dialog" aria-label="Values for this query" @click=${(e) => e.stopPropagation()}>
          <div class="dhead"><h3>Values for this query</h3><span class="spacer"></span>
            <button class="link" @click=${() => this._closeAsk()}>Close</button></div>
          <div class="askfields">
            ${a.fields.map((f, i) => {
              const kind = kindOf(f);
              return html`<code>${f.name}</code>
                <textarea rows="1" aria-label=${`Value for ${f.name}`} .value=${f.text} ?disabled=${kind === "null"}
                  @input=${(e) => this._setAsk(i, { text: e.target.value })}
                  @keydown=${(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); this._runWithValues(); } }}></textarea>
                <select aria-label=${`Type of ${f.name}`} .value=${kind} @change=${(e) => this._setAsk(i, { kind: e.target.value })}>
                  <option value="" ?selected=${kind === ""} hidden>Type</option>
                  ${[["number", "Number"], ["text", "Text"], ["null", "NULL"]].map(([k, label]) => html`<option value=${k} ?selected=${kind === k}>${label}</option>`)}
                </select>
                ${kind === "number" && valueOf(f) === undefined ? html`<span class="askerr">Not a number. Correct it, or choose Text.</span>` : ""}`;
            })}
          </div>
          <div class="dfoot"><span class="muted">Type values as they are, without quotes.</span><span class="spacer"></span>
            <button class="btn" @click=${() => this._closeAsk()}>Cancel</button>
            <button class="btn primary" ?disabled=${!ready} title="Run (Enter)" @click=${() => this._runWithValues()}>Run</button></div>
        </div>
      </div>`;
  }

  // Which values the result on show was run with.
  _renderValues({ params }) {
    if (!params) return "";
    const short = (s) => (s.length > 60 ? `${s.slice(0, 60)}…` : s);
    return html`<p class="muted usedvalues">With ${Object.entries(params).map(([name, v], i) => html`${i ? ", " : ""}<code title=${sqlLiteral(v)}>${name} = ${short(sqlLiteral(v))}</code>`)}</p>`;
  }

  // ---- editing cells ----------------------------------------------------------
  // The grid collects edits; here they're previewed, and committed only from the
  // window showing that preview - so what's committed is what was looked at.
  async _previewEdits(plan) {
    const r = this._shown;
    if (this._busy || !pendingCount(r)) return;
    const { body, changes, removed } = collectEdits(r, plan);
    this._error = ""; this._notice = ""; this._busy = true;
    try {
      const preview = await this._post("/edit", { ...body, db: this._dbPath });
      this._review = { body, changes, removed, plan, preview, result: r, db: this._dbPath };
    } catch (e) { this._error = e.message; }
    finally { this._busy = false; }
  }
  // A new object, so that the grid lists its rows again: the new ones are gone.
  _withoutPending(result) {
    const r = { ...result, keepPlace: true };
    clearPending(r);
    return r;
  }
  async _commitEdits() {
    const v = this._review;
    if (this._busy || !v) return;
    this._busy = true;
    try {
      const done = await this._post("/edit", { ...v.body, commit: true, db: v.db });
      const saved = this._withoutPending(v.result);
      if (this._result === v.result) this._result = saved;
      this._notice = done.message;
      this._loadTables(); this._loadCatalog();
      // Show what the database holds now: triggers and column types have a say too.
      const r = await this._send("/run", { sql: v.result.sql, params: v.result.params, commit: false, db: v.db });
      if (this._result === saved) this._result = { ...r, sql: v.result.sql, params: v.result.params, tabId: v.result.tabId, keepPlace: true };
      // A new row may not be in the query's own results: say where it went.
      if (done.added?.length) {
        const shown = new Set(r.rows.map((row) => JSON.stringify(v.plan.keyAt.map((k) => displayValue(row[k])))));
        const hidden = done.added.filter((key) => !shown.has(JSON.stringify(key))).length;
        const names = done.added.slice(0, 5).map((key) => v.plan.key.map((k, i) => `${k} ${key[i]}`).join(", ")).join("; ");
        this._notice = `${done.message} Added ${names}${done.added.length > 5 ? "; …" : ""}.${hidden
          ? ` This query doesn't show ${done.added.length === 1 ? "it" : hidden === done.added.length ? "them" : `${hidden} of them`}: check its WHERE and LIMIT.` : ""}`;
      }
    } catch (e) { this._failed(e); }
    finally { this._busy = false; this._review = null; }
  }

  _renderReview() {
    const v = this._review;
    if (!v) return "";
    const value = (x) => (x === null ? html`<i>NULL</i>` : x === "" ? html`<i>empty</i>` : displayValue(x));
    const { sideChanges: side, statements } = v.preview;
    const { edits, deletes, inserts } = v.body;
    const what = [[inserts, "added"], [edits, "changed"], [deletes, "deleted"]].filter(([l]) => l.length)
      .map(([l, verb], i) => `${l.length}${i ? "" : ` row${l.length === 1 ? "" : "s"}`} ${verb}`).join(", ");
    const close = () => { if (!this._busy) this._review = null; };
    return html`
      <div class="modal" @click=${close}>
        <div class="dialog wide" role="dialog" aria-label="Review changes" @click=${(e) => e.stopPropagation()}>
          <div class="dhead"><h3>Review changes to ${v.body.table}</h3><span class="spacer"></span>
            <button class="link" @click=${close}>Close</button></div>
          <p class="dbody">${what}${side ? html`, <b>plus ${side} more row${side === 1 ? "" : "s"} via triggers or cascades</b>` : ""}. Nothing is saved yet.</p>
          <div class="review">
            <table><thead><tr><th>Row</th><th>Column</th><th>Now</th><th>Becomes</th></tr></thead>
              <tbody>${v.changes.map((c) => html`<tr><td>${c.row}</td><td>${c.column}</td><td class="was">${value(c.was)}</td>
                <td class="now">${value(c.now)}${c.warning ? html` <span class="warn">${c.warning}</span>` : ""}</td></tr>`)}
              ${inserts.map((row, n) => row.map(([column, now], k) => html`<tr><td>${k ? "" : `New row${inserts.length > 1 ? ` ${n + 1}` : ""}`}</td><td>${column}</td>
                <td></td><td class="now">${value(now)}</td></tr>`))}
              ${v.removed.map((d) => html`<tr><td>${d.row}</td><td class="was">Deleted</td><td class="was" colspan="2">${d.text}</td></tr>`)}</tbody></table>
            <details><summary>SQL</summary><pre class="ddl">${statements.join("\n")}</pre></details>
          </div>
          <div class="dfoot"><span class="muted">A snapshot is taken first, so this can be undone${this._noSnapshots ? " by an administrator" : ""}.</span><span class="spacer"></span>
            <button class="btn" ?disabled=${this._busy} @click=${close}>Keep editing</button>
            <button class="btn commit" ?disabled=${this._busy} @click=${() => this._commitEdits()}>${this._busy ? "Committing…" : "Commit"}</button></div>
        </div>
      </div>`;
  }

  // ---- query plan -------------------------------------------------------------
  async _explain() {
    const { sql } = this._tab;
    if (this._busy || !this._isSql || !sql.trim()) return;
    this._error = ""; this._notice = "";
    try {
      const { steps } = await this._post("/explain", { sql });
      this._plan = { sql, steps: readPlan(steps, sql, this._catalog, this._tables) };
    } catch (e) { this._error = e.message; }
  }

  _renderPlan() {
    const p = this._plan;
    if (!p) return "";
    return html`
      <div class="modal" @click=${() => { this._plan = null; }}>
        <div class="dialog wide" role="dialog" aria-label="Query plan" @click=${(e) => e.stopPropagation()}>
          <div class="dhead"><h3>Query plan</h3><span class="muted">how SQLite would run this; it hasn't been run</span><span class="spacer"></span>
            <button class="link" @click=${() => { this._plan = null; }}>Close</button></div>
          ${p.steps.length ? html`<ol class="plan">${p.steps.map((s) => html`
            <li class=${s.slow ? "slow" : ""} style="margin-left:${s.depth * 22}px"><code>${s.detail}</code>${s.note ? html`<div>${s.note}</div>` : ""}</li>`)}</ol>
            ${p.steps.some((s) => s.slow) ? html`<p class="dbody muted planfoot">Highlighted steps are the ones likely to be slow on a big table.</p>` : ""}`
            : html`<p class="dbody muted planfoot">SQLite has no steps to show for this statement: it doesn't search any tables.</p>`}
        </div>
      </div>`;
  }

  // ---- about ------------------------------------------------------------------
  async _openAbout() {
    this._error = "";
    try {
      const a = await this._get("/about");
      const built = a.built ? new Date(a.built).toLocaleString("en-GB", { dateStyle: "long", timeStyle: "short" }) : "not built: running from source";
      this._about = [["Version", a.version], ...(this._embedded ? [] : [["Build date", built]]), ...(a.commit ? [["Commit", a.commit]] : []),
        ...a.details, ["Browser", navigator.userAgent], ["Window", `${window.innerWidth} × ${window.innerHeight}, scale ${window.devicePixelRatio}`]];
    } catch (e) { this._error = e.message; }
  }
  _renderAbout() {
    const rows = this._about;
    if (!rows) return "";
    const close = () => { this._about = null; };
    return html`
      <div class="modal" @click=${close}>
        <div class="dialog wide" role="dialog" aria-label="About" @click=${(e) => e.stopPropagation()}>
          <div class="dhead"><h3>SQLite Workbench</h3><span class="spacer"></span>
            <button class="link" title=${`Copies everything below${this._embedded ? "" : ". It includes file paths"}`} @click=${(e) => this._copy(rows.map((r) => r.join(": ")).join("\n"), e)}>Copy details</button>
            <button class="link" @click=${close}>Close</button></div>
          <dl class="about">${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>
        </div>
      </div>`;
  }

  // ---- snapshots --------------------------------------------------------------
  async _openSnapshots() {
    this._error = ""; this._notice = "";
    try { this._snaps = { list: (await this._get("/snapshots")).snapshots, open: null, diff: null, error: "" }; }
    catch (e) { this._error = e.message; }
  }
  async _compareSnapshot(file) {
    this._snaps = { ...this._snaps, open: file, diff: null, error: "" };
    let found;
    try { found = { diff: await this._post("/snapshots/compare", { file, db: this._dbPath }) }; }
    catch (e) { found = { error: `Could not compare it: ${e.message}` }; }
    if (this._snaps?.open === file) this._snaps = { ...this._snaps, ...found };   // not if they've moved on
  }
  async _restore(file) {
    if (this._busy || !this._mayDiscard()) return;
    this._busy = true;
    try {
      const at = this._snaps.list.find((s) => s.file === file).at;
      await this._post("/snapshots/restore", { file, db: this._dbPath });
      this._snaps = null;
      this._result = null;                          // rows from before
      this._notice = `Restored to how it was at ${new Date(at).toLocaleString()}. To undo this, restore the newest snapshot.`;
      await Promise.all([this._loadTables(), this._loadCatalog(), this._loadSnippets()]);
    } catch (e) { this._snaps = { ...this._snaps, error: e.message }; }
    finally { this._busy = false; }
  }

  _renderSnapshots() {
    const v = this._snaps;
    if (!v) return "";
    const close = () => { if (!this._busy) this._snaps = null; };
    const n = (x) => x.toLocaleString("en");
    const what = (t) => t.now === null ? `the table comes back, with ${n(t.then)} rows`
      : t.then === null ? html`<b>the table is removed</b>, with its ${n(t.now)} rows`
      : t.columnsDiffer ? `its columns go back to how they were (${n(t.now)} → ${n(t.then)} rows)`
      : [t.returned && `${n(t.returned)} put back`, t.removed && `${n(t.removed)} removed`].filter(Boolean).join(", ") + ` (${n(t.now)} → ${n(t.then)} rows)`;
    const diff = (d) => d.tables.length || d.others.length ? html`
      <p>Restoring would change:</p>
      <ul>${d.tables.map((t) => html`<li><code>${t.name}</code> ${what(t)}</li>`)}
        ${d.others.map((o) => html`<li><code>${o}</code> goes back to how it was</li>`)}</ul>
      <p class="muted">An edited row counts as one removed and one put back.</p>` : html`<p>The database is the same as this snapshot.</p>`;
    return html`
      <div class="modal" @click=${close}>
        <div class="dialog wide" role="dialog" aria-label="Snapshots" @click=${(e) => e.stopPropagation()}>
          <div class="dhead"><h3>Snapshots</h3><span class="muted">taken just before each committed change; the last 10 are kept</span><span class="spacer"></span>
            <button class="link" @click=${close}>Close</button></div>
          <ul class="history snaps">
            ${v.list.map((s) => html`<li>
              <button aria-expanded=${v.open === s.file} ?disabled=${this._busy}
                @click=${() => (v.open === s.file ? (this._snaps = { ...v, open: null }) : this._compareSnapshot(s.file))}>
                <span class="histmeta">${new Date(s.at).toLocaleString()} · ${n(Math.ceil(s.size / 1024))} KB · before:</span>
                <code>${s.before?.sql.slice(0, 600) ?? "a change that wasn't recorded"}</code></button>
              ${v.open !== s.file ? "" : html`<div class="snapinfo">
                ${v.error ? html`<div class="banner err">${v.error}</div>` : v.diff ? diff(v.diff) : html`<p class="muted">Comparing…</p>`}
                ${v.diff || v.error ? html`
                  <p><b>Everything changed since then is undone</b>, including changes made by your app. The database as it is now is snapshotted first.</p>
                  <button class="btn commit" ?disabled=${this._busy} @click=${() => this._restore(s.file)}>${this._busy ? "Restoring…" : "Restore this snapshot"}</button>` : ""}
              </div>`}</li>`)}
          </ul>
          ${v.list.length ? "" : html`<p class="dbody muted planfoot">None yet. One is taken each time you commit a change.</p>`}
        </div>
      </div>`;
  }

  // ---- history --------------------------------------------------------------
  get _historyKey() { return this._user ? `${this._dbPath}:${this._user}` : this._dbPath; }
  async _openHistory() {
    this._error = "";
    try {
      const entries = this._serverHistory ? (await this._get("/history")).entries : loadHistory(this._historyKey);
      this._history = { entries, search: "" };
      await this.updateComplete;
      this.renderRoot.querySelector(".histsearch")?.focus();
    } catch (e) { this._error = e.message; }
  }
  async _clearHistory() {
    if (!confirm("Clear the query history for this database?")) return;
    try {
      if (this._serverHistory) await this._del("/history"); else clearHistory(this._historyKey);
      this._history = { ...this._history, entries: [] };
    } catch (e) { this._history = null; this._error = e.message; }
  }
  // In a tab of its own, never over your query - and not run.
  _useHistory(entry) {
    const t = sqlTab(entry.sql);
    this._tabs = [...this._tabs, t];
    this._active = t.id;
    this._history = null;
    this.updateComplete.then(() => this._editor.focus());
  }

  _renderHistory() {
    const h = this._history;
    if (!h) return "";
    const found = searchHistory(h.entries, h.search);
    const outcome = (e) => {
      if (e.kind === "error" || e.kind === "cancelled") return e.error;
      const rows = e.rows === null ? "" : `${e.rows.toLocaleString("en")} row${e.rows === 1 ? "" : "s"} · `;
      return `${rows}${e.ms.toLocaleString("en")}ms`;
    };
    return html`
      <div class="modal" @click=${() => { this._history = null; }}>
        <div class="dialog wide" role="dialog" aria-label="Query history" @click=${(e) => e.stopPropagation()}>
          <div class="dhead">
            <h3>Query history</h3>
            <input class="histsearch" type="search" placeholder="Search" aria-label="Search history" .value=${h.search}
              @input=${(e) => { this._history = { ...h, search: e.target.value }; }}>
            <button class="link" ?disabled=${!h.entries.length} @click=${() => this._clearHistory()}>Clear history</button>
            <button class="link" @click=${() => { this._history = null; }}>Close</button>
          </div>
          <ul class="history">
            ${found.slice(0, HISTORY_SHOWN).map((e) => html`
              <li><button title="Open in a new tab" @click=${() => this._useHistory(e)}>
                <span class="histmeta"><span class="kind ${e.kind}">${e.kind}</span>
                  ${new Date(e.at).toLocaleString()} · ${outcome(e)}</span>
                <code>${e.sql.trim().slice(0, 600)}</code></button></li>`)}
          </ul>
          <p class="dbody muted histfoot">${!h.entries.length ? "Nothing run yet. "
            : !found.length ? "No matches. "
            : found.length > HISTORY_SHOWN ? `Showing ${HISTORY_SHOWN} of ${found.length}; search to narrow it down. ` : ""}${this._serverHistory
            ? "Saved beside the database, because the workbench was started with --history."
            : "Kept until this browser tab closes. Start the workbench with --history to save it."}</p>
        </div>
      </div>`;
  }

  // ---- snippets -------------------------------------------------------------
  async _saveSnippet() {
    const tab = this._tab;
    if (tab.kind !== "sql" || !tab.sql.trim()) return;
    // Someone else's is left alone: this becomes a snippet of your own.
    const existing = tab.snippetId ? this._snippets.find((s) => s.id === tab.snippetId && s.canEdit !== false) : null;
    const name = prompt("Snippet name:", existing?.name ?? tab.name);
    if (!name?.trim()) return;
    this._error = "";
    try {
      if (existing) await this._put(`/snippets/${existing.id}`, { name: name.trim(), sql: tab.sql });
      else {
        const r = await this._post("/snippets", { name: name.trim(), sql: tab.sql });
        this._patchTab({ snippetId: r.snippet.id });
      }
      this._patchTab({ name: name.trim() });
      await this._loadSnippets();
      this._notice = `Saved “${name.trim()}”.`;
    } catch (e) { this._error = e.message; }
  }

  _loadSnippet(s) {
    const t = { ...sqlTab(s.sql), name: s.name, snippetId: s.id };
    this._tabs = [...this._tabs, t];
    this._active = t.id;
  }

  async _deleteSnippet(s) {
    if (!confirm(`Delete snippet “${s.name}”?`)) return;
    this._error = "";
    try { await this._del(`/snippets/${s.id}`); await this._loadSnippets(); }
    catch (e) { this._error = e.message; }
  }

  // ---- document schema ------------------------------------------------------
  _openSchemaDoc() { this._docTables = new Set(); }
  _toggleDocTable(name, on) {
    const s = new Set(this._docTables);
    on ? s.add(name) : s.delete(name);
    this._docTables = s;
  }
  _docAll(on) { this._docTables = on ? new Set(this._tables.map((t) => t.name)) : new Set(); }

  async _downloadSchemaDoc() {
    const names = this._tables.map((t) => t.name).filter((n) => this._docTables.has(n));
    if (!names.length) return;
    this._docBusy = true; this._error = "";
    try {
      const schemas = await Promise.all(names.map((n) => this._get(`/schema/${encodeURIComponent(n)}`)));
      // Another window may have switched database; don't put the wrong path on the file.
      const path = (await this._get("/capabilities")).database?.path;
      if (path !== this._dbPath) throw new Error("the workbench was switched to another database from another window. Reload the page.");
      const { file, text } = schemaDoc(path, schemas, new Date().toISOString().slice(0, 10));
      download(file, text);
      this._docTables = null;
    } catch (e) {
      this._error = `Could not build schema doc: ${e.message}`;
    } finally {
      this._docBusy = false;
    }
  }

  async _export(kind) {
    const r = this._shown;
    if (!r?.rows?.length) return;
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const file = `query-${stamp}.${kind}`;
    // Always the whole result, however the grid is sorted or filtered. If the page
    // has it all, write it out here. Otherwise have the
    // server run the query again without the row cap or blob preview.
    if (r.mode !== "read" || !(r.capped || r.blobsCut)) {
      download(file, formatTable(r.columns, r.rows, kind));
      return;
    }
    this._error = ""; this._notice = ""; this._busy = true;
    try {
      const { text, rowCount } = await this._send("/export", { sql: r.sql, params: r.params, format: kind, db: this._dbPath });
      download(file, text);
      this._notice = `Exported ${rowCount.toLocaleString("en")} rows.`;
    } catch (e) { this._failed(e); }
    finally { this._busy = false; }
  }

  // ---- render ---------------------------------------------------------------
  render() {
    const tab = this._tab;
    return html`
      <section class="wb" style=${this._availH ? `height:${this._availH}px` : ""}>
        <div class="head">
          <h1>SQL workbench</h1>
          ${this._place ? html`<span class="place" title=${this._place.remote ? `The database is on ${this._place.name}, not on this computer` : "The database is on this computer"}>${
            this._place.name}${this._place.remote ? "" : " (local)"}</span>` : ""}
          ${this._version ? html`<button class="version" title="About: version, build date and details for looking into a problem" @click=${() => this._openAbout()}>v${this._version}</button>` : ""}
          <span class="badge ${this._canWrite ? "rw" : "ro"}" title=${!this._canWrite && this._locked ? this._locked : ""}>${this._canWrite ? "read / write" : this._locked ? "read-only 🔒" : "read-only"}</span>
          ${this._canSwitch ? html`<button class="link small" ?disabled=${this._busy} @click=${() => this._switchMode()}
            title=${this._canWrite ? "Go back to a connection that can't change anything" : "Allow changes to this database"}>${this._canWrite ? "Make read-only" : "Allow editing"}</button>` : ""}
          ${this._renderConnect()}
          ${this._canOpen ? html`<button class="link small" ?disabled=${this._busy} title="Open any SQLite database on this computer"
            @click=${() => this._openFile()}>Open…</button>` : ""}
          ${this._remote && !this._remote.lost ? html`<button class="link small" ?disabled=${this._busy} title=${`Close the connection to ${this._remote.server} and go back to the local database`}
            @click=${() => this._disconnect()}>Disconnect</button>` : ""}
          <span class="spacer"></span>
          ${this._canWrite && !this._noSnapshots ? html`<button class="link" title="Put the database back to how it was before a committed change"
            @click=${() => this._openSnapshots()}>Snapshots</button>` : ""}
          <button class="link" title="Download a Markdown document of selected tables' CREATE statements"
            @click=${() => this._openSchemaDoc()}>Document schema</button>
          <button class="link" @click=${() => this._openAbout()}>About</button>
        </div>

        ${this._connecting ? html`<div class="banner notice">Connecting to ${this._connecting.name}…
          <button class="link small" ?disabled=${this._connecting.cancelling} @click=${() => this._cancelConnecting()}>${this._connecting.cancelling ? "Cancelling…" : "Cancel"}</button></div>`
          : this._remote?.lost ? html`<div class="banner err">The connection to ${this._remote.server} was lost.
          <button class="link small" ?disabled=${this._busy} @click=${() => this._reconnect()}>Reconnect</button>
          <button class="link small" ?disabled=${this._busy} @click=${() => this._disconnect()}>Back to the local database</button></div>` : ""}
        ${this._databases?.projectsProblem ? html`<div class="banner err">${this._databases.projectsProblem} Reload this page once it's fixed.</div>` : ""}
        ${this._error ? html`<div class="banner err">${this._error}</div>` : ""}
        ${this._notice ? html`<div class="banner notice">${this._notice}</div>` : ""}

        <!-- top row: tables + editor, one shared height -->
        <div class="top" style="height:${this._topH}px">
          <aside class="side">
            <h2>Tables</h2>
            <ul>
              ${this._tables.map((t) => html`
                <li>
                  <button class="twist" title="List columns" aria-expanded=${this._openTables.has(t.name)}
                    @click=${() => this._toggleTable(t.name)}>${this._openTables.has(t.name) ? "▾" : "▸"}</button>
                  <button class="name" title="Show schema" @click=${() => this._openSchema(t.name)}>${t.name}</button>
                  <span class="rowend">
                    <span class="count">${t.rows ?? "—"}</span>
                    <button class="browse" title=${`Browse rows — SELECT * FROM ${t.name} LIMIT ${BROWSE_LIMIT}`}
                      @click=${() => this._selectFrom(t.name)}>↳</button>
                  </span>
                </li>
                ${this._openTables.has(t.name) ? this._renderColumns(t.name) : ""}
              `)}
            </ul>

            <h2 class="mt">Snippets</h2>
            ${this._snippets.length === 0
              ? html`<p class="muted">None saved yet.</p>`
              : html`
                <ul>
                  ${this._snippets.map((s) => html`
                    <li>
                      <button class="name" title=${`${s.sql}\n\n— ${s.owner ?? "unknown"}`}
                        @click=${() => this._loadSnippet(s)}>${s.name}</button>
                      ${s.canEdit === false ? "" : html`<button class="del" title="Delete snippet" @click=${() => this._deleteSnippet(s)}>✕</button>`}
                    </li>
                  `)}
                </ul>
              `}
            ${this._renderPicked()}
          </aside>

          <div class="editor">
            <div class="tabs">
              ${this._tabs.filter((t) => t.kind === "sql").map((t) => this._renderTab(t))}
              <button class="addtab" @click=${() => this._addTab()}>+ tab</button>
              ${this._tabs.some((t) => t.kind === "schema")
                ? html`<span class="schematabs">${this._tabs.filter((t) => t.kind === "schema").map((t) => this._renderTab(t))}</span>`
                : ""}
            </div>
            ${tab.kind === "schema"
              ? this._renderSchemaTab(tab)
              : html`<div class="sql">${this._syncEditor(tab)}</div>`}
          </div>
        </div>

        <div class="dragbar" title="Drag to resize" @pointerdown=${(e) => this._startResize(e)}></div>

        <div class="toolbar">
          <button class="btn" ?disabled=${!this._isSql || !tab.sql?.trim()}
            title="Pretty-print this SQL (Ctrl+Z undoes it)" @click=${() => this._format()}>Format</button>
          <button class="btn" ?disabled=${this._busy || !this._isSql} @click=${() => this._check()}>Check</button>
          <button class="btn" ?disabled=${this._busy || !this._isSql || !tab.sql?.trim()}
            title="Show how SQLite would run this, without running it" @click=${() => this._explain()}>Explain</button>
          <button class="btn primary" ?disabled=${this._busy || !this._isSql || !tab.sql?.trim()}
            title="Run (Ctrl+Enter)"
            @click=${() => this._run(false)}>${this._busy ? "Running…" : "Run"}</button>
          ${this._job?.slow ? html`<button class="btn" ?disabled=${this._job.cancelling} title="Stop this query"
            @click=${() => this._cancel()}>${this._job.cancelling ? "Cancelling…" : "Cancel"}</button>` : ""}
          ${this._canWrite && this._pending
            ? html`<button class="btn commit" ?disabled=${this._busy} @click=${() => this._run(true)}
                title="Re-run this statement and COMMIT the change">Run and Commit Change</button>`
            : ""}
          <button class="btn" ?disabled=${!this._isSql || !tab.sql?.trim()}
            @click=${() => this._saveSnippet()}>Save snippet</button>
          <button class="btn" title="Queries you've run against this database" @click=${() => this._openHistory()}>History</button>
          <span class="spacer"></span>
          ${this._shown?.rows?.length
            ? html`
              <button class="btn" ?disabled=${this._busy} title="Download the whole result, whatever the grid is filtered to"
                @click=${() => this._export("csv")}>Export CSV</button>
              <button class="btn" ?disabled=${this._busy} title="Download the whole result, whatever the grid is filtered to"
                @click=${() => this._export("txt")}>Export text</button>`
            : ""}
        </div>

        ${guard([this._shown, this._pending, this._wrapCells, this._catalog, this._canWrite, this._canSwitch], () => this._renderResult())}
        ${this._renderCellModal()}
        ${this._renderHistory()}
        ${this._renderReview()}
        ${this._renderAsk()}
        ${this._renderPlan()}
        ${this._renderAbout()}
        ${this._renderSnapshots()}
        ${this._renderSchemaDoc()}
        ${this._renderProjectInfo()}
      </section>
    `;
  }

  // "Connect to:" — local databases in the data dir, then projects, local and remote. A
  // local pick switches the connection; a project pick opens it over SSH, or
  // explains the ops flow where this workbench may not connect.
  _renderConnect() {
    const dbs = this._databases;
    if (!dbs) return "";
    const cur = dbs.current?.name, open = this._connectValue();
    return html`
      <label class="connect">Connect to:
        <select @change=${(e) => this._onConnectChange(e)}>
          ${open !== "current" ? "" : html`<option value="current" selected>${cur} (current)</option>`}
          <optgroup label="Local databases">
            ${(dbs.local ?? []).map(
              (l) => html`<option value="local:${l.name}" ?selected=${open === `local:${l.name}`}>${l.name}</option>`
            )}
          </optgroup>
          ${[["Projects", true], ["Projects (remote)", false]].map(([label, local]) => {
            const projects = (dbs.projects ?? []).filter((p) => !!p.local === local);
            return projects.length ? html`<optgroup label=${label}>
                ${projects.map((p) => html`<option value="project:${p.name}" ?selected=${open === `project:${p.name}`}>${p.name}${local ? "" : "  ↗"}</option>`)}
              </optgroup>` : "";
          })}
        </select>
      </label>
    `;
  }

  // A dark command block with a Copy button, like a fenced code block.
  _cmdBlock(text) {
    return html`
      <div class="cmdwrap">
        <pre class="cmd">${text}</pre>
        <button class="copybtn" title="Copy to clipboard" @click=${(e) => this._copy(text, e)}>Copy</button>
      </div>
    `;
  }

  async _copy(text, ev) {
    const btn = ev.currentTarget;
    const ok = await copyText(text, this.renderRoot);
    const prev = btn.textContent;
    btn.textContent = ok ? "Copied!" : "Copy failed";
    btn.classList.toggle("ok", ok);
    setTimeout(() => { btn.textContent = prev; btn.classList.remove("ok"); }, 1200);
  }

  async _toggleScript(action) {
    const open = { ...this._scriptOpen, [action]: !this._scriptOpen[action] };
    this._scriptOpen = open;
    if (open[action] && this._scripts[action] == null) {
      const name = this._projectInfo?.name;
      try {
        const r = await this._get(`/project-script?name=${encodeURIComponent(name)}&action=${action}`);
        this._scripts = { ...this._scripts, [action]: r.script };
      } catch (e) {
        this._scripts = { ...this._scripts, [action]: `# could not load script: ${e.message}` };
      }
    }
  }

  // One project action: the wrapper command, plus an expander showing the exact
  // script it runs (view / copy / run by hand).
  _projectAction(action, label, cmd) {
    const open = this._scriptOpen[action];
    const script = this._scripts[action];
    return html`
      <p class="cmdlabel">${label}:</p>
      ${this._cmdBlock(cmd)}
      <button class="scripttoggle" @click=${() => this._toggleScript(action)}>
        ${open ? "▾ Hide script" : "▸ Show script"}
      </button>
      ${open
        ? script == null
          ? html`<p class="muted">Loading…</p>`
          : html`<div class="scriptbox">
              <div class="scriptbar">
                <span class="scriptlang">bash</span>
                <span class="spacer"></span>
                <button class="barcopy" title="Copy to clipboard" @click=${(e) => this._copy(script, e)}>Copy</button>
              </div>
              <pre class="scriptpre">${script}</pre>
            </div>`
        : ""}
    `;
  }

  _renderProjectInfo() {
    const p = this._projectInfo;
    if (!p) return "";
    const arg = shQuote(p.name);
    return html`
      <div class="modal" @click=${() => { this._projectInfo = null; }}>
        <div class="dialog project" @click=${(e) => e.stopPropagation()}>
          <div class="dhead">
            <h3>${p.name} — remote project</h3>
            <span class="spacer"></span>
            <button class="link" @click=${() => { this._projectInfo = null; }}>Close</button>
          </div>
          <div class="dbody">
            ${this._projectError ? html`<div class="banner err">${this._projectError}</div>
              <p><button class="btn" @click=${() => this._openProject(p)}>Try again</button></p>` : ""}
            <p class="muted">This database lives on <code>${p.host ?? "?"}</code>${
              p.remoteDb ? html` at <code>${p.remoteDb}</code>` : ""
            }. ${this._databases?.canConnect ? "You can also work on a copy, with" : "This workbench can't open it directly. Use"} the support scripts, which stop the
            service, work on a copy locally with guard rails, and put it back. Trust nothing you
            haven't read: expand “the exact script” to see (and run) every command yourself.</p>
            ${this._projectAction("investigate", "Investigate (read-only)",
              `bun run scripts/remote.js investigate ${arg}`)}
            ${this._projectAction("edit", "Edit (stop → download → edit → verify → upload → restart)",
              `bun run scripts/remote.js edit ${arg}`)}
            <p class="muted foot">Full runbook: <code>docs/OPERATIONS.md</code>. Print a script
            without the browser: <code>bun run scripts/remote.js edit ${arg} --script</code>.</p>
          </div>
        </div>
      </div>
    `;
  }

  _renderTab(t) {
    const on = t.id === this._active;
    const cls = ["tab", t.kind === "schema" ? "schema" : "query", on ? "on" : ""].join(" ");
    return html`
      <span class=${cls}>
        <button class="tabname" @click=${() => { this._active = t.id; }}>
          ${t.kind === "schema" ? html`<span class="ico">▤</span>` : ""}${t.name}
        </button>
        ${this._tabs.length > 1
          ? html`<button class="tabclose" title="Close" @click=${() => this._closeTab(t.id)}>✕</button>`
          : ""}
      </span>
    `;
  }

  _renderSchemaTab(tab) {
    const s = tab.schema;
    return html`
      <div class="schemaview">
        <p class="muted">${s.type} · read-only</p>
        <table class="schema">
          <thead>
            <tr><th>Column</th><th>Type</th><th>Not null</th><th>Default</th><th>PK</th></tr>
          </thead>
          <tbody>
            ${s.columns.map((c) => html`
              <tr>
                <td class="mono">${c.name}</td>
                <td class="dim">${c.type}</td>
                <td class="dim">${c.notnull ? "yes" : ""}</td>
                <td class="dim">${c.generated ? "(generated)" : c.dflt_value ?? ""}</td>
                <td class="dim">${c.pk ? "yes" : ""}</td>
              </tr>
            `)}
          </tbody>
        </table>
        ${s.foreignKeys?.length
          ? html`<p class="muted">Foreign keys:
              ${s.foreignKeys.map((f) => html`<code class="fk">${f.from} → ${f.table}.${f.to}</code>`)}</p>`
          : ""}
        <pre class="ddl">${highlightSql(s.ddl)}</pre>
      </div>
    `;
  }

  _renderResult() {
    const r = this._shown;
    if (!r) return "";
    if (r.mode === "write") {
      const stale = !r.committed && !this._pending;
      return html`
        <p class="writemsg ${r.committed ? "ok" : "pending"}">${stale
          ? "The SQL has changed since this preview. Run it again to see what it would do before committing."
          : r.message}</p>
        ${stale ? "" : this._renderValues(r)}
        ${r.columns?.length && !stale ? this._renderGrid(r) : ""}`;
    }
    return html`${this._renderValues(r)}${this._renderGrid(r)}`;
  }

  _renderGrid(r) {
    let view = this._gridViews.get(r.tabId);
    if (!view) this._gridViews.set(r.tabId, view = newView());
    const editing = this._canWrite && r.mode === "read" ? editPlan(r, r.sql, this._catalog) : null;
    return html`<wb-grid .result=${r} .view=${view} .editing=${editing} .context=${() => ({ sql: r.sql, catalog: this._catalog })} ?wrap=${this._wrapCells}
      @edits-change=${() => this.requestUpdate()} @preview-edits=${() => this._previewEdits(editing)}
      @open-cell=${(e) => { this._cellView = e.detail; }}
      @wrap-change=${(e) => { this._wrapCells = e.detail; }}></wb-grid>`;
  }

  _renderSchemaDoc() {
    const sel = this._docTables;
    if (!sel) return "";
    const count = sel.size;
    return html`
      <div class="modal" @click=${() => { this._docTables = null; }}>
        <div class="dialog" @click=${(e) => e.stopPropagation()}>
          <div class="dhead">
            <h3>Document schema</h3>
            <span class="spacer"></span>
            <button class="link" @click=${() => this._docAll(true)}>Select all</button>
            <button class="link" @click=${() => this._docAll(false)}>Clear</button>
          </div>
          <p class="dbody muted">Tick the tables to include. Downloads a Markdown file of their
            <code>CREATE TABLE</code> statements.</p>
          <ul class="doclist">
            ${this._tables.map((t) => html`
              <li>
                <label>
                  <input type="checkbox" .checked=${sel.has(t.name)}
                    @change=${(e) => this._toggleDocTable(t.name, e.target.checked)}>
                  <span>${t.name}</span>
                  ${t.type === "view" ? html`<span class="tag">view</span>` : ""}
                </label>
              </li>
            `)}
          </ul>
          <div class="dfoot">
            <span class="muted">${count} selected</span>
            <span class="spacer"></span>
            <button class="btn" @click=${() => { this._docTables = null; }}>Cancel</button>
            <button class="btn primary" ?disabled=${count === 0 || this._docBusy}
              @click=${() => this._downloadSchemaDoc()}>${this._docBusy ? "Building…" : "Download .md"}</button>
          </div>
        </div>
      </div>
    `;
  }

  _renderCellModal() {
    const v = this._cellView;
    if (!v) return "";
    return html`
      <div class="modal" @click=${() => { this._cellView = null; }}>
        <div class="dialog wide" @click=${(e) => e.stopPropagation()}>
          <div class="dhead">
            <h3>${v.column}</h3>
            <span class="muted">${v.value.length} chars</span>
            <span class="spacer"></span>
            ${this._canSwitch && !this._canWrite && editPlan(this._shown ?? {}, this._shown?.sql, this._catalog).table
              ? html`<button class="link" title="The database is open read-only. This allows changes, then edits this cell"
                  @click=${() => this._editViewed(v)}>Allow editing</button>` : ""}
            <button class="link" @click=${() => { this._cellView = null; }}>Close</button>
          </div>
          <pre class="cellfull">${v.value}</pre>
        </div>
      </div>
    `;
  }

  static styles = css`
    :host {
      --border: #e5e7eb; --border-strong: #d1d5db;
      --ink: #1f2937; --muted: #596170; --dim: #4b5563;
      --slate: #1e293b; --slate-hover: #334155;
      --indigo-bg: #eef2ff; --indigo-border: #c7d2fe; --indigo-ink: #3730a3;
      --amber-bg: #fef3c7; --amber-border: #fcd34d; --amber-ink: #92400e; --amber: #d97706;
      /* --place is the connection's colour, if it has one: a strip along the top, and a
         tint light enough to read on. White tinted with white is white. */
      --page: color-mix(in srgb, var(--place, #fff) 18%, #fff);
      display: block; height: 100vh; overflow: hidden;
      font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
      color: var(--ink); font-size: 14px; background: var(--page);
    }
    :host([embedded]) { height: auto; }
    * { box-sizing: border-box; }
    button { font: inherit; cursor: pointer; }
    .spacer { flex: 1; }
    .muted { color: var(--muted); font-size: 12px; }
    .mono, .sql, .ddl, .cellfull, .results, .schema { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }

    .wb { display: flex; flex-direction: column; gap: 8px; height: 100vh; padding: 12px 16px;
      border-top: 6px solid var(--place, transparent); }

    .head { display: flex; align-items: baseline; gap: 12px; }
    .head h1 { font-size: 18px; font-weight: 600; margin: 0; }
    .about { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; margin: 0; padding: 12px; overflow: auto; font-size: 13px; }
    .about dt { color: var(--muted); }
    .about dd { margin: 0; overflow-wrap: anywhere; user-select: text; }
    .version:hover { color: var(--ink); text-decoration: underline dotted; }
    .version { border: 0; padding: 0; background: none; cursor: pointer; font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; align-self: center; }
    .place { font-size: 14px; font-weight: 600; padding: 1px 10px; border-radius: 6px; background: #fff;
      border: 2px solid var(--place, var(--border-strong)); white-space: nowrap; }
    .badge { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid; }
    .badge.ro { background: #f3f4f6; color: var(--muted); border-color: var(--border-strong); }
    .badge.rw { background: var(--amber-bg); color: var(--amber-ink); border-color: var(--amber-border); }
    .link { background: none; border: 0; color: var(--dim); font-size: 14px;
      text-decoration: underline dotted; text-underline-offset: 2px; padding: 0; }
    .link:hover { color: var(--ink); }
    .link.small { font-size: 12px; }
    .link:disabled { opacity: .5; cursor: default; }
    .connect { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
    .connect select { font: inherit; font-size: 13px; color: var(--ink); padding: 3px 6px;
      border: 1px solid var(--border-strong); border-radius: 6px; background: #fff; max-width: 22rem; }
    .connect select:focus { outline: none; border-color: #64748b; }
    .cmdlabel { margin: 1.1rem 0 0.4rem; font-size: 13px; }
    .cmdwrap { position: relative; margin: 0; }
    .cmd { margin: 0; padding: 12px 14px; padding-right: 4.5rem; background: var(--slate); color: #f1f5f9;
      border-radius: 6px; font-size: 12px; overflow: auto; }
    .copybtn { position: absolute; top: 7px; right: 7px; font: inherit; font-size: 11px;
      padding: 3px 9px; border-radius: 5px; border: 1px solid rgba(255,255,255,0.25);
      background: rgba(255,255,255,0.12); color: #e2e8f0; }
    .copybtn:hover { background: rgba(255,255,255,0.22); }
    .copybtn.ok { background: #16a34a; border-color: #16a34a; color: #fff; }
    .scripttoggle { display: inline-block; margin: 0.35rem 0 0.2rem; padding: 0; background: none;
      border: 0; color: var(--dim); font-size: 12px; text-decoration: underline dotted;
      text-underline-offset: 2px; }
    .scripttoggle:hover { color: var(--ink); }
    /* Script block with a header bar, so Copy never overlaps the scrollbar. */
    .scriptbox { border-radius: 6px; overflow: hidden; background: var(--slate); }
    .scriptbar { display: flex; align-items: center; gap: 8px; padding: 6px 8px 6px 12px;
      border-bottom: 1px solid rgba(255,255,255,0.1); }
    .scriptlang { font-size: 11px; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.04em; }
    .barcopy { font: inherit; font-size: 11px; padding: 3px 9px; border-radius: 5px;
      border: 1px solid rgba(255,255,255,0.25); background: rgba(255,255,255,0.12); color: #e2e8f0; }
    .barcopy:hover { background: rgba(255,255,255,0.22); }
    .barcopy.ok { background: #16a34a; border-color: #16a34a; color: #fff; }
    .scriptpre { margin: 0; padding: 12px 14px; color: #f1f5f9; font-size: 12px; line-height: 1.45;
      white-space: pre; overflow: auto; max-height: 15rem; }

    .banner { font-size: 14px; border: 1px solid; border-radius: 6px; padding: 6px 12px; }
    .banner.err { background: #fef2f2; border-color: #fecaca; color: #991b1b; }
    .banner.notice { background: #f8fafc; border-color: var(--border); color: #1e293b; }

    .top { display: grid; grid-template-columns: 240px 1fr; gap: 12px; flex-shrink: 0; }
    /* min-height:0 so scrolling children scroll instead of stretching the row */
    .side { border: 1px solid var(--border); border-radius: 6px; overflow: auto; min-height: 0; padding: 8px; background: #fff; }
    .side h2 { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted);
      margin: 0 0 4px; padding: 0 4px; font-weight: 600; }
    .side h2.mt { margin-top: 12px; }
    .side ul { list-style: none; margin: 0; padding: 0; font-size: 14px; }
    .side li { display: flex; align-items: center; justify-content: space-between; gap: 4px; padding: 2px 0; }
    .side .name { background: none; border: 0; color: var(--slate); padding: 0; text-align: left;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .side .name:hover { text-decoration: underline; }
    .side .name { flex: 1; }
    .twist { border: 0; background: none; padding: 0 2px; width: 16px; font-size: 10px; color: var(--muted); flex-shrink: 0; }
    .twist:hover { color: var(--ink); }
    .side ul.cols { margin: 0 0 4px 18px; font-size: 12px; }
    .cols .twist { margin: 0 -2px 0 -18px; }   /* hangs left, so the tick boxes line up */
    .side li.lookup { margin-left: 18px; font-size: 11px; }
    .cols label { display: flex; align-items: center; gap: 5px; min-width: 0; flex: 1; cursor: pointer; }
    .cols input { margin: 0; flex-shrink: 0; }
    .colname { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .coltype { font-size: 10px; color: #9ca3af; white-space: nowrap; }
    .picked { position: sticky; bottom: -8px; margin: 8px -8px -8px; padding: 6px 8px; background: #fff;
      border-top: 1px solid var(--border); display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
    .picked button { font-size: 11px; padding: 2px 7px; border: 1px solid var(--border-strong); border-radius: 5px; background: #fff; }
    .picked button:hover:not(:disabled) { background: #f3f4f6; }
    .picked button:disabled { opacity: .4; cursor: default; }
    .picked .clear { border: 0; color: var(--muted); margin-left: auto; }
    .rowend { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
    .count { font-size: 10px; color: #9ca3af; font-variant-numeric: tabular-nums; }
    .browse { font-size: 11px; line-height: 1; border: 0; border-radius: 4px; padding: 4px 6px;
      color: var(--muted); background: none; transition: background-color .12s, color .12s; }
    .browse:hover { background: var(--slate-hover); color: #fff; }
    .del { font-size: 11px; color: #9ca3af; background: none; border: 0; flex-shrink: 0; }
    .del:hover { color: #dc2626; }

    .editor { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
    .tabs { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; flex-shrink: 0; }
    .schematabs { margin-left: auto; display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
    .addtab { font-size: 12px; padding: 4px 8px; color: var(--dim); background: none; border: 0; }
    .addtab:hover { color: var(--ink); }
    .tab { display: inline-flex; align-items: center; border-radius: 6px 6px 0 0;
      border: 1px solid transparent; border-bottom: 0; padding: 4px 8px; font-size: 12px; }
    .tab .tabname { background: none; border: 0; padding: 0; color: inherit; }
    .tab.query { background: #f9fafb; border-color: var(--border); color: var(--muted); }
    .tab.query.on { background: #fff; border-color: var(--border-strong); color: var(--ink); font-weight: 500; }
    .tab.schema { background: #f5f3ff; border-color: var(--indigo-border); color: #4f46e5; }
    .tab.schema.on { background: var(--indigo-bg); border-color: var(--indigo-border);
      color: var(--indigo-ink); font-weight: 500; }
    .tab .ico { opacity: .6; margin-right: 4px; }
    .tabclose { margin-left: 6px; opacity: .5; background: none; border: 0; color: inherit; }
    .tabclose:hover { opacity: 1; color: #dc2626; }

    div.sql { flex: 1; min-height: 0; overflow: hidden;
      border: 1px solid var(--border-strong); border-radius: 6px; }
    div.sql:focus-within { border-color: #64748b; }

    .schemaview { border: 1px solid var(--indigo-border); border-radius: 0 0 6px 6px; flex: 1;
      min-height: 0; overflow: auto; padding: 8px; background: #f8faff; }
    table.schema { width: 100%; font-size: 12px; border-collapse: collapse; margin-bottom: 8px; }
    table.schema th { text-align: left; color: var(--muted); border-bottom: 1px solid var(--border);
      padding: 4px 8px 4px 0; font-weight: 500; }
    table.schema td { padding: 2px 8px 2px 0; }
    table.schema td.dim { color: var(--dim); }
    .fk { margin-right: 8px; }
    code { background: rgba(127,127,127,.14); padding: 1px 5px; border-radius: 4px; font-size: 12px; }
    .ddl { font-size: 11px; background: #fff; border: 1px solid var(--border); border-radius: 6px;
      padding: 8px; overflow: auto; margin: 0; }
    .tok-kw { color: #4338ca; font-weight: 600; }
    .tok-string { color: #047857; }
    .tok-number { color: #b45309; }
    .tok-comment { color: #9ca3af; font-style: italic; }

    .dragbar { height: 6px; border-radius: 4px; background: #e5e7eb; cursor: row-resize; flex-shrink: 0; }
    .dragbar:hover { background: #94a3b8; }

    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex-shrink: 0; }
    .btn { font-size: 14px; border-radius: 6px; padding: 6px 12px; border: 1px solid var(--border-strong);
      background: #fff; color: var(--ink); }
    .btn:hover:not(:disabled) { background: #f9fafb; }
    .btn:disabled { opacity: .4; cursor: default; }
    .btn.primary { background: var(--slate); color: #fff; border-color: var(--slate); }
    .btn.primary:hover:not(:disabled) { background: var(--slate-hover); }
    .btn.commit { background: var(--amber); color: #fff; border-color: var(--amber); }
    .btn.commit:hover:not(:disabled) { background: #f59e0b; }

    .writemsg { font-size: 14px; margin: 0; }
    .writemsg.ok { color: #166534; }
    .writemsg.pending { color: var(--amber-ink); }
    .usedvalues { margin: 0; overflow-wrap: anywhere; }
    .norows { margin: 0; }

    .askfields { display: grid; grid-template-columns: max-content 1fr max-content; gap: 8px; align-items: center;
      padding: 12px; overflow: auto; }
    .askfields textarea, .askfields select { font: inherit; font-size: 13px; padding: 5px 8px; border: 1px solid var(--border-strong); border-radius: 6px; background: #fff; }
    .askfields textarea { width: 100%; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .askfields textarea:disabled { background: #f3f4f6; color: transparent; }
    .askerr { grid-column: 2 / -1; font-size: 12px; color: #991b1b; }

    .histsearch { flex: 1; font: inherit; font-size: 13px; padding: 4px 8px; border: 1px solid var(--border-strong); border-radius: 6px; }
    .history { flex: 1; overflow: auto; margin: 0; padding: 0; list-style: none; }
    .history button { display: block; width: 100%; text-align: left; padding: 7px 12px; background: none; border: 0;
      border-bottom: 1px solid var(--border); }
    .history button:hover, .history button:focus-visible { background: #f1f5f9; outline: none; }
    .history code { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden;
      margin-top: 3px; padding: 0; background: none; white-space: pre-wrap; overflow-wrap: anywhere;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .histmeta { font-size: 11px; color: var(--muted); }
    .kind { padding: 0 6px; border-radius: 999px; background: #f3f4f6; color: var(--dim); }
    .kind.commit { background: #dcfce7; color: #166534; }
    .kind.preview { background: var(--amber-bg); color: var(--amber-ink); }
    .kind.error { background: #fef2f2; color: #991b1b; }
    .dbody.histfoot { margin: 0; padding: 8px 12px; border-top: 1px solid var(--border); }

    .review { flex: 1; min-height: 0; overflow: auto; padding: 8px 12px; font-size: 12px; }
    .review table { border-collapse: collapse; width: 100%; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .review th { text-align: left; font-weight: 500; color: var(--muted); }
    .review th, .review td { padding: 4px 10px 4px 0; border-bottom: 1px solid var(--border); vertical-align: top;
      white-space: pre-wrap; overflow-wrap: anywhere; }
    .review .was { color: #991b1b; }
    .review .now { color: #166534; }
    .review .warn { padding: 0 6px; border-radius: 999px; background: var(--amber-bg); color: var(--amber-ink); }
    .review details { margin-top: 10px; }
    .review summary { cursor: pointer; color: var(--muted); }
    .review pre { margin-top: 6px; white-space: pre-wrap; overflow-wrap: anywhere; }
    .plan { flex: 1; overflow: auto; margin: 0; padding: 10px 12px; list-style: none; font-size: 13px; }
    .plan li { margin-bottom: 6px; padding: 5px 9px; border-left: 3px solid var(--border-strong); background: #f8fafc; }
    .plan li.slow { border-left-color: var(--amber); background: var(--amber-bg); }
    .plan code { padding: 0; background: none; }
    .plan div { margin-top: 2px; color: var(--dim); }
    .dbody.planfoot { margin: 0; padding: 8px 12px 12px; }
    .snaps button[aria-expanded="true"] { background: #f1f5f9; }
    .snapinfo { padding: 8px 12px 12px; border-bottom: 1px solid var(--border); font-size: 13px; }
    .snapinfo p { margin: 6px 0; }
    .snapinfo ul { margin: 6px 0; padding-left: 20px; }
    .history .snapinfo code { display: inline; padding: 1px 5px; background: rgba(127,127,127,.14); }
    .history .snapinfo .btn { display: inline-block; width: auto; padding: 6px 12px; border: 1px solid var(--amber); border-radius: 6px; background: var(--amber); }

    .modal { position: fixed; inset: 0; z-index: 50; background: rgba(0,0,0,.4);
      display: flex; align-items: center; justify-content: center; padding: 24px; }
    .dialog { background: #fff; border-radius: 8px; box-shadow: 0 10px 30px rgba(0,0,0,.25);
      width: 100%; max-width: 28rem; max-height: 75vh; display: flex; flex-direction: column; }
    .dialog.wide { max-width: 48rem; max-height: 70vh; }
    .dialog.project { max-width: 66rem; }
    .dhead { display: flex; align-items: center; gap: 8px; border-bottom: 1px solid var(--border); padding: 8px 12px; }
    .dhead h3 { font-size: 14px; font-weight: 500; margin: 0; }
    .dbody { padding: 8px 12px 0; }
    .dialog.project .dhead { padding: 14px 20px; }
    .dialog.project .dbody { padding: 6px 20px 22px; line-height: 1.55; }
    .dialog.project .dbody .muted { font-size: 13px; }
    .dialog.project .dbody .foot { margin-top: 1.3rem; }
    .doclist { flex: 1; overflow: auto; padding: 8px 12px; margin: 0; list-style: none; font-size: 14px; }
    .doclist li { padding: 2px 0; }
    .doclist label { display: flex; align-items: center; gap: 8px; }
    .tag { font-size: 10px; color: #9ca3af; }
    .dfoot { display: flex; align-items: center; gap: 8px; border-top: 1px solid var(--border); padding: 8px 12px; }
    .cellfull { padding: 12px; font-size: 12px; overflow: auto; white-space: pre-wrap; word-break: break-word; margin: 0; }
  `;
}

customElements.define("sqlite-workbench", SqlWorkbench);
