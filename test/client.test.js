// The client bundle must EVALUATE, not merely build.
//
// A Lit `css` template only accepts CSSResult/number values; interpolating a
// plain string throws at module-evaluation time, so the component never
// registers and the page renders blank with nothing useful in the console.
// `bun build` succeeds regardless — it bundles, it doesn't run. This test runs
// the module against a real DOM so that class of mistake fails here instead.

import { test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { Window } from "happy-dom";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
let restore = [];

beforeAll(() => {
  const window = new Window({ url: "http://localhost:9999" });
  // Lit reads Document.prototype/CSSStyleSheet.prototype at module scope, so the
  // constructors have to be present too, not just the instances.
  for (const key of ["window", "document", "Document", "HTMLElement", "customElements",
                     "CSSStyleSheet", "sessionStorage", "Element", "ShadowRoot",
                     "Node", "NodeFilter", "MutationObserver", "getComputedStyle", "requestAnimationFrame",
                     "cancelAnimationFrame", "Event", "CustomEvent", "KeyboardEvent", "Text", "Range", "navigator", "fetch", "Blob", "URL", "CSS"]) {
    restore.push([key, globalThis[key]]);
    globalThis[key] = window[key];
  }
  // happy-dom's getter throws when focus is outside the shadow root; browsers say null.
  const { get } = Object.getOwnPropertyDescriptor(window.ShadowRoot.prototype, "activeElement");
  Object.defineProperty(window.ShadowRoot.prototype, "activeElement", {
    configurable: true,
    get() { try { return get.call(this); } catch { return null; } },
  });
});

afterAll(() => {
  for (const [key, value] of restore) globalThis[key] = value;
});

test("the client module evaluates and registers <sqlite-workbench>", async () => {
  const built = await Bun.build({ entrypoints: [join(ROOT, "src/client/workbench.js")], target: "browser" });
  expect(built.success).toBe(true);

  const code = await built.outputs[0].text();
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  await import(url); // throws if a css`` interpolation is a bare string, etc.

  expect(customElements.get("sqlite-workbench")).toBeDefined();
});

// ---- behaviour, with the server faked at fetch ------------------------------
afterEach(() => {
  document.querySelectorAll("sqlite-workbench").forEach((el) => el.remove());
});

async function mount(replies = {}, attributes = {}) {
  const sent = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace("/api", "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (path === "/run") sent.push(body);
    const custom = replies[path];
    if (custom) return custom(body, init);
    const reply = {
      "/capabilities": { canWrite: true, database: { path: "/x/app.db" } },
      "/run": { mode: "write", committed: !!body?.commit, rowsAffected: 1, message: "preview" },
    }[path] ?? {};
    return { ok: true, status: 200, json: async () => reply };
  };
  if (!attributes.keep) sessionStorage.clear();
  const el = document.createElement("sqlite-workbench");
  if (attributes.embedded) el.setAttribute("embedded", "");
  document.body.appendChild(el);
  const settle = async () => { await Bun.sleep(5); await el.updateComplete; };
  await settle();
  const $ = (sel) => el.shadowRoot.querySelector(sel);
  const editor = el._editor;
  const type = async (sql) => {
    editor.view.dispatch({ changes: { from: 0, to: editor.view.state.doc.length, insert: sql }, userEvent: "input.type" });
    await settle();
  };
  const press = async (key, init = {}) => {
    $(".cm-content").dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
    await settle();
  };
  const ctrlEnter = () => press("Enter", { ctrlKey: true });
  const button = (label) => [...el.shadowRoot.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
  return { el, sent, settle, $, type, press, ctrlEnter, editor, button };
}

test("Ctrl+Enter runs a preview, and never commits", async () => {
  const { sent, $, type, ctrlEnter } = await mount();
  await ctrlEnter();
  expect(sent).toEqual([]);                       // nothing to run
  await type("DELETE FROM t WHERE id = 1");
  await ctrlEnter();
  await ctrlEnter();                              // even with a preview waiting
  expect(sent.map((s) => s.commit)).toEqual([false, false]);
  expect($(".btn.commit")).not.toBeNull();
});

test("only the SQL that was previewed can be committed", async () => {
  const { sent, settle, $, type, ctrlEnter } = await mount();
  await type("DELETE FROM t WHERE id = 1");
  await ctrlEnter();
  const button = $(".btn.commit");

  await type("DELETE FROM t");
  expect($(".btn.commit")).toBeNull();
  button.click();                                 // a click already on its way
  await settle();
  expect(sent.length).toBe(1);

  await type("DELETE FROM t WHERE id = 1");       // back to what was previewed
  $(".btn.commit").click();
  await settle();
  expect(sent[1]).toEqual({ sql: "DELETE FROM t WHERE id = 1", commit: true, db: "/x/app.db", id: expect.any(String) });
  expect($(".btn.commit")).toBeNull();
});

test("closing the previewed tab takes its commit button with it", async () => {
  const { el, settle, $, type, ctrlEnter, editor } = await mount();
  await type("SELECT 1");
  $(".addtab").click();
  await settle();
  await type("DELETE FROM t");
  await ctrlEnter();
  expect($(".btn.commit")).not.toBeNull();
  el._closeTab(el._active);
  await settle();
  expect(editor.sql).toBe("SELECT 1");
  expect($(".btn.commit")).toBeNull();
});

test("each tab keeps its own text and undo history", async () => {
  const { el, settle, $, type, press, editor } = await mount();
  await type("SELECT 1");
  $(".addtab").click();
  await settle();
  expect(editor.sql).toBe("");
  await type("SELECT 2");
  el._active = el._tabs[0].id;
  await settle();
  expect(editor.sql).toBe("SELECT 1");
  await press("z", { ctrlKey: true });
  expect(editor.sql).toBe("");                    // undid this tab's typing, not the other's
  expect(el._tabs.map((t) => t.sql)).toEqual(["", "SELECT 2"]);
});

test("Format rewrites the SQL as one undoable edit", async () => {
  const { el, settle, type, press, editor, button } = await mount();
  await type("select a,b from t");
  button("Format").click();
  await Bun.sleep(100);                           // loads the formatter on first use
  await settle();
  expect(el._error).toBe("");
  expect(editor.sql).toBe("SELECT\n  a,\n  b\nFROM\n  t");
  expect(el._tab.sql).toBe(editor.sql);
  await press("z", { ctrlKey: true });
  expect(editor.sql).toBe("select a,b from t");
});

// ---- the results grid, history and Cancel -----------------------------------
const answer = (body, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });
const read = (columns, rows, more) => answer({ mode: "read", columns, rows, rowCount: rows.length, ms: 1, capped: false, blobsCut: false, ...more });

test("the grid puts only the rows in view in the page, sorts and filters all of them", async () => {
  const rows = Array.from({ length: 5000 }, (_, i) => [i, `name ${i}`]);
  const { el, settle, $, type, ctrlEnter } = await mount({ "/run": () => read(["id", "name"], rows) });
  await type("SELECT * FROM t");
  await ctrlEnter();
  const grid = () => $("wb-grid");
  const all = (sel) => [...grid().shadowRoot.querySelectorAll(sel)];
  const first = () => all("tbody tr[data-r='0'] td").map((td) => td.textContent);
  expect(all("tbody tr").length).toBeLessThan(100);
  expect(first()).toEqual(["1", "0", "name 0"]);

  all("th .name")[0].click(); await settle();
  all("th .name")[0].click(); await settle();
  expect(first()).toEqual(["1", "4999", "name 4999"]);

  const search = all(".search")[0];
  search.value = "name 123";
  search.dispatchEvent(new window.Event("input"));
  await settle();
  expect(first()).toEqual(["1", "1239", "name 1239"]);
  expect(all(".meta")[0].textContent).toContain("11 of 5,000 rows");

  await ctrlEnter();                              // same columns: the view is kept
  expect(first()).toEqual(["1", "1239", "name 1239"]);
  expect(el._gridViews.size).toBe(1);
});

test("arrow keys select cells, and Enter shows a whole value", async () => {
  const long = "x".repeat(2000);
  const { settle, $, type, ctrlEnter } = await mount({ "/run": () => read(["id", "note"], [[1, "a"], [2, long]]) });
  await type("SELECT * FROM t");
  await ctrlEnter();
  const scroll = $("wb-grid").shadowRoot.querySelector(".scroll");
  const key = async (k, init) => {
    scroll.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
    await settle();
  };
  await key("ArrowDown");                         // the first press lands on the first cell
  await key("ArrowRight");
  await key("ArrowDown", { shiftKey: true });
  expect($("wb-grid").shadowRoot.querySelectorAll("td.sel:not(.n)").length).toBe(2);
  await key("Enter");
  expect($(".cellfull").textContent).toBe(long);
  window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }));
  await settle();
  expect($(".cellfull")).toBeNull();
});

test("Cancel appears for a slow query, and isn't reported as an error", async () => {
  let finish;
  const cancelled = [];
  const { el, settle, type, ctrlEnter, button } = await mount({
    "/run": () => new Promise((r) => { finish = r; }),
    "/cancel": ({ id }) => {
      cancelled.push(id);
      finish(answer({ error: "Cancelled.", code: "cancelled" }, false));
      return answer({ cancelled: true });
    },
  });
  await type("SELECT 1");
  await ctrlEnter();
  expect(button("Cancel")).toBeUndefined();       // most queries are done by now
  const id = el._job.id;
  await Bun.sleep(320);
  await settle();
  button("Cancel").click();
  await settle();
  expect(cancelled).toEqual([id]);
  expect([el._error, el._notice, el._busy]).toEqual(["", "Cancelled.", false]);
  expect(button("Cancel")).toBeUndefined();
});

test("history is kept in the tab, searchable, and reopens without running", async () => {
  let runs = 0;
  const { el, settle, $, type, ctrlEnter, button, editor } = await mount({
    "/run": ({ sql }) => { runs++; return sql.includes("nope") ? answer({ error: "no such table: nope" }, false) : read(["a"], [[1]]); },
  });
  for (const sql of ["SELECT 1", "SELECT * FROM nope", "SELECT 2", "SELECT 2"]) { await type(sql); await ctrlEnter(); }
  button("History").click();
  await settle();
  const listed = () => [...el.shadowRoot.querySelectorAll(".history code")].map((c) => c.textContent);
  expect(listed()).toEqual(["SELECT 2", "SELECT * FROM nope", "SELECT 1"]);
  $(".histsearch").value = "table nope";          // words from the error count too
  $(".histsearch").dispatchEvent(new window.Event("input"));
  await settle();
  expect(listed()).toEqual(["SELECT * FROM nope"]);
  $(".history button").click();
  await settle();
  expect(editor.sql).toBe("SELECT * FROM nope");
  expect([el._tabs.length, runs, $(".history")]).toEqual([2, 4, null]);
});

test("a query with :id asks for its value, and remembers it for next time", async () => {
  const { el, sent, settle, $, type, ctrlEnter, button } = await mount();
  const fill = async (i, text) => {
    const box = el.shadowRoot.querySelectorAll(".ask textarea")[i];
    box.value = text;
    box.dispatchEvent(new window.Event("input"));
    await settle();
  };
  const enter = async () => {
    $(".ask textarea").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
  };
  const run = () => $(".ask .btn.primary");

  await type("UPDATE t SET note = :note WHERE id = :id");
  await ctrlEnter();
  expect(run().disabled).toBe(true);
  await fill(0, "007");
  await enter();                                  // :id is still missing
  expect(sent).toEqual([]);
  await fill(1, "42");
  await enter();
  expect($(".ask")).toBeNull();
  expect(sent[0].params).toEqual({ ":note": "007", ":id": 42 });
  expect($(".usedvalues").textContent).toBe("With :note = '007', :id = 42");

  $(".btn.commit").click();                       // what was previewed, without asking again
  await settle();
  expect($(".ask")).toBeNull();
  expect(sent[1]).toMatchObject({ commit: true, params: { ":note": "007", ":id": 42 } });

  await ctrlEnter();
  expect([...el.shadowRoot.querySelectorAll(".ask textarea")].map((t) => t.value)).toEqual(["007", "42"]);
  button("Cancel").click();
  await settle();
  expect([$(".ask"), sent.length]).toEqual([null, 2]);
});

test("exporting uses the values the query ran with", async () => {
  const seen = [];
  const { el, settle, $, type, ctrlEnter, button } = await mount({
    "/run": (body) => { seen.push(["run", body.params]); return read(["a"], [[1]], { capped: true, rowCount: 2 }); },
    "/export": (body) => { seen.push(["export", body.params]); return answer({ error: "stop here" }, false); },
  });
  await type("SELECT * FROM t WHERE id > ?");
  await ctrlEnter();
  $(".ask textarea").value = "5";
  $(".ask textarea").dispatchEvent(new window.Event("input"));
  await settle();
  $(".ask .btn.primary").click();
  await settle();
  button("Export CSV").click();
  await settle();
  expect(seen).toEqual([["run", { "?1": 5 }], ["export", { "?1": 5 }]]);
  expect(el._result.params).toEqual({ "?1": 5 });
});

// ---- editing cells, plans and snapshots ---------------------------------------
const CATALOG = { tables: { t: { type: "table", columns: [{ name: "id", type: "INTEGER", pk: true }, { name: "note", type: "TEXT" }] } } };
async function editable(replies = {}) {
  const posted = [];
  let rows = [[1, "one"], [2, "two"]];
  const m = await mount({
    "/catalog": () => answer(CATALOG),
    "/run": () => read(["id", "note"], rows, { origins: [{ table: "t", column: "id" }, { table: "t", column: "note" }] }),
    "/edit": (body) => {
      posted.push(body);
      if (body.commit) rows = [[1, "stored"], [2, "two"]];
      return answer({ mode: "write", committed: !!body.commit, rowsAffected: 1, sideChanges: 0, statements: ["UPDATE …"], message: "done" });
    },
    ...replies,
  });
  await m.type("SELECT * FROM t");
  await m.ctrlEnter();
  const g = m.$("wb-grid").shadowRoot;
  const cell = (r, c) => g.querySelector(`tr[data-r="${r}"] td[data-c="${c}"]`);
  const key = async (k, init) => {
    const at = g.querySelector(".celledit textarea") ?? g.querySelector(".scroll");
    at.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
    await m.settle();
  };
  const enter = async (r, c, text) => {
    cell(r, c).dispatchEvent(new window.Event("dblclick", { bubbles: true }));
    await m.settle();
    g.querySelector(".celledit textarea").value = text;
    await key("Enter");
  };
  const inGrid = (label) => [...g.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
  return { ...m, posted, g, cell, key, enter, inGrid };
}

test("read-only: a double-click offers to allow editing, then edits that cell", async () => {
  let write = false;
  const modes = [];
  const { el, g, cell, settle, button, $ } = await editable({
    "/capabilities": () => answer({ canWrite: write, canSwitch: true, canOpen: true, database: { path: "/x/app.db", name: "app.db" } }),
    "/mode": (body) => { modes.push(body); write = body.write; return answer({ ok: true, canWrite: write }); },
  });
  expect($(".badge").textContent).toBe("read-only");
  expect(button("Open…")).toBeDefined();
  cell(1, 1).dispatchEvent(new window.Event("dblclick", { bubbles: true }));
  await settle();
  $(".dialog .link").click();                    // "Allow editing", in the viewer
  await settle(); await settle();
  expect(modes).toEqual([{ write: true, db: "/x/app.db" }]);
  expect($(".badge").textContent).toBe("read / write");
  expect(g.querySelector(".celledit textarea").value).toBe("two");
  expect(el._cellView).toBe(null);
  button("Make read-only").click();
  await settle();
  expect($(".badge").textContent).toBe("read-only");
});

test("an edited cell waits, is previewed, and only then committed", async () => {
  const { el, posted, settle, $, button, enter, cell, inGrid } = await editable();
  await enter(0, 1, "uno");
  expect([cell(0, 1).textContent, cell(0, 1).classList.contains("edited")]).toEqual(["uno", true]);
  expect(posted).toEqual([]);

  inGrid("Preview changes").click();
  await settle();
  const sent = { table: "t", key: ["id"], edits: [{ key: [1], set: [["note", "one", "uno"]] }], deletes: [], inserts: [], db: "/x/app.db" };
  expect(posted).toEqual([sent]);
  expect($(".review").textContent).toContain("uno");
  button("Commit").click();
  await settle();
  expect(posted[1]).toEqual({ ...sent, commit: true });
  expect([$(".review"), el._unsaved, el._error]).toEqual([null, 0, ""]);
  expect($("wb-grid").shadowRoot.querySelector('tr[data-r="0"] td[data-c="1"]').textContent).toBe("stored");   // as the database has it
});

test("edits survive a failed commit, and nothing drops them without asking", async () => {
  const { el, settle, button, enter, cell, inGrid, ctrlEnter, $ } = await editable({
    "/edit": ({ commit }) => commit ? answer({ error: "row changed" }, false) : answer({ rowsAffected: 1, sideChanges: 0, statements: [] }),
  });
  await enter(1, 1, "dos");
  inGrid("Preview changes").click(); await settle();
  button("Commit").click(); await settle();
  expect([el._error, el._unsaved]).toEqual(["row changed", 1]);

  const asked = [];
  globalThis.confirm = (q) => { asked.push(q); return false; };
  try {
    await ctrlEnter();
    expect(cell(1, 1).textContent).toBe("dos");
    $(".addtab").click(); await settle();                          // a new tab leaves them be
    expect(el._unsaved).toBe(1);
    el._closeTab(el._tabs[0].id); await settle();
    expect([el._tabs.length, asked.length]).toEqual([2, 2]);
    expect(asked[0]).toContain("1 edited cell");
  } finally { delete globalThis.confirm; }
});

test("Escape, Delete, typing over, and undo in the grid", async () => {
  const { el, enter, key, g, cell } = await editable();
  await enter(0, 1, "one");                                        // unchanged
  expect(el._unsaved).toBe(0);
  await key("x");                                                  // Enter moved down a row
  expect(g.querySelector(".celledit textarea").value).toBe("x");
  await key("Escape");
  expect([el._unsaved, g.querySelector(".celledit")]).toEqual([0, null]);
  await key("Delete");
  expect([cell(1, 1).textContent, el._unsaved]).toEqual(["null", 1]);
  await key("z", { ctrlKey: true });
  expect([cell(1, 1).textContent, el._unsaved]).toEqual(["two", 0]);
});

test("a read-only workbench offers neither editing nor snapshots", async () => {
  const { el, g, cell, settle, button } = await editable({ "/capabilities": () => answer({ canWrite: false, database: { path: "/x/app.db" } }) });
  cell(0, 1).dispatchEvent(new window.Event("dblclick", { bubbles: true }));
  await settle();
  expect(g.querySelector(".celledit")).toBeNull();
  expect(el._cellView.value).toBe("one");
  expect(button("Snapshots")).toBeUndefined();
});

test("restoring a snapshot shows what it would change first", async () => {
  const posted = [];
  const file = "before-1.sqlite";
  const { el, settle, $, button } = await mount({
    "/snapshots": () => answer({ snapshots: [{ file, at: "2026-01-01T00:00:00.000Z", size: 9000, before: { sql: "DELETE FROM t", rows: 3 } }] }),
    "/snapshots/compare": () => answer({ tables: [{ name: "t", now: 0, then: 3, removed: 0, returned: 3 }], others: [] }),
    "/snapshots/restore": (b) => { posted.push(b); return answer({ restored: file, snapshot: "s" }); },
  });
  button("Snapshots").click(); await settle();
  expect(button("Restore this snapshot")).toBeUndefined();
  $(".snaps button").click(); await settle();
  expect($(".snapinfo").textContent).toContain("3 put back (0 → 3 rows)");
  button("Restore this snapshot").click(); await settle();
  expect(posted).toEqual([{ file, db: "/x/app.db" }]);
  expect(el._notice).toContain("Restored");
});

test("Document schema downloads a file named after the database, and not after a switch", async () => {
  let path = "/x/app.db";
  const ok = (reply) => () => ({ ok: true, status: 200, json: async () => reply });
  const { el, button, settle } = await mount({
    "/capabilities": () => ok({ canWrite: false, database: { path } })(),
    "/tables": ok({ tables: [{ name: "t", type: "table" }] }),
    "/schema/t": ok({ name: "t", type: "table", ddl: "CREATE TABLE t (id)" }),
  });
  const saved = [];
  const onClick = (e) => { if (e.target.download) { saved.push(e.target.download); e.preventDefault(); } };
  document.addEventListener("click", onClick, true);
  try {
    const save = async () => {
      button("Document schema").click(); await settle();
      el._docAll(true); await settle();
      button("Download .md").click(); await settle(); await settle();
    };
    await save();
    expect(saved).toEqual([expect.stringMatching(/^app-schema-\d{4}-\d\d-\d\d\.md$/)]);
    path = "/x/other.db";
    await save();
    expect(saved.length).toBe(1);
    expect(el._error).toContain("switched to another database");
  } finally { document.removeEventListener("click", onClick, true); }
});

test("adds, duplicates and deletes rows, undoes them, and commits them together", async () => {
  const catalog = structuredClone(CATALOG);
  catalog.tables.t.columns[0].auto = true;
  catalog.tables.t.columns[1].notnull = true;
  const { posted, g, cell, key, settle, inGrid, $, button, el } = await editable({ "/catalog": () => answer(catalog) });
  const rows = () => [...g.querySelectorAll("tr[data-r]")].map((tr) => [tr.className.trim().replace(/^odd ?/, ""), ...[...tr.querySelectorAll("td")].slice(1).map((td) => td.textContent)]);
  const box = () => g.querySelector(".celledit textarea");
  const type = async (text) => { box().value = text; await key("Enter"); };
  const pick = async (r) => { cell(r, 0).dispatchEvent(new window.Event("pointerdown", { bubbles: true })); await settle(); };
  expect([inGrid("Delete row").disabled, inGrid("Duplicate").disabled]).toEqual([true, true]);

  inGrid("Add row").click(); await settle(); await settle();
  expect(box().placeholder).toBe("required");           // straight into the first column to fill in
  expect(rows()[2]).toEqual(["fresh", "auto", "required"]);
  await type("three");
  expect(rows()[2]).toEqual(["fresh", "auto", "three"]);

  g.querySelector(".scroll").focus();
  await key("ArrowUp"); await key("ArrowUp");            // row 1
  inGrid("Duplicate").click(); await settle(); await settle();
  await key("Escape");
  expect(rows()[3]).toEqual(["fresh", "auto", "one"]);
  await key("z", { ctrlKey: true });
  expect(rows().length).toBe(3);

  await key("ArrowUp");
  inGrid("Delete row").click(); await settle();
  expect(rows()[1]).toEqual(["gone", "2", "two"]);
  expect(g.querySelector(".edits span").textContent).toBe("1 row added, 1 row deleted, not saved yet.");
  expect(el._unsaved).toBe(2);
  inGrid("Preview changes").click(); await settle();
  expect(posted[0]).toEqual({ table: "t", key: ["id"], edits: [], deletes: [{ key: [2], was: [["id", 2], ["note", "two"]] }], inserts: [[["note", "three"]]], db: "/x/app.db" });
  expect($(".review").textContent).toContain("New row");
  expect($(".dbody").textContent).toContain("1 row added, 1 deleted");
  // The grid may draw at any moment while the query runs again.
  const grid = $("wb-grid"), broken = [], draw = grid.performUpdate;
  grid.performUpdate = function () { try { return draw.call(this); } catch (e) { broken.push(e.message); throw e; } };
  const drawing = setInterval(() => grid.requestUpdate(), 0);
  button("Commit").click(); await settle(); await settle(); await settle();
  clearInterval(drawing);
  expect(broken).toEqual([]);
  expect(posted[1]).toEqual({ ...posted[0], commit: true });
  expect(el._unsaved).toBe(0);
  expect(rows().length).toBe(2);
});

test("a new row can go into an empty table, and is refused if the query leaves out a required column", async () => {
  const catalog = structuredClone(CATALOG);
  Object.assign(catalog.tables.t.columns[0], { auto: true });
  const origins = [{ table: "t", column: "id" }, { table: "t", column: "note" }];
  const empty = await editable({ "/catalog": () => answer(catalog), "/run": () => read(["id", "note"], [], { origins }) });
  empty.inGrid("Add row").click(); await empty.settle(); await empty.settle();
  empty.g.querySelector(".celledit textarea").value = "first";
  await empty.key("Enter");
  expect(empty.cell(0, 1).textContent).toBe("first");
  empty.el.remove();

  catalog.tables.t.columns.push({ name: "code", type: "TEXT", notnull: true });
  const partial = await editable({ "/catalog": () => answer(catalog) });
  partial.inGrid("Add row").click(); await partial.settle();
  expect(partial.g.querySelector(".said").textContent).toContain("needs code");
  expect(partial.el._unsaved).toBe(0);
});

test("Tab goes from box to box in a new row, past what can't be typed", async () => {
  const catalog = { tables: { t: { type: "table", columns: [{ name: "id", type: "INTEGER", pk: true, auto: true }, { name: "a", type: "TEXT" }, { name: "up", type: "TEXT", generated: true }, { name: "b", type: "INTEGER" }] } } };
  const origins = ["id", "a", "up", "b"].map((column) => ({ table: "t", column }));
  const { g, key, settle, inGrid, cell, el, button } = await editable({ "/catalog": () => answer(catalog), "/run": () => read(["id", "a", "up", "b"], [[1, "x", "X", 5]], { origins }),
    "/mode": (body) => answer({ ok: true, canWrite: body.write }), "/capabilities": () => answer({ canWrite: true, canSwitch: true, database: { path: "/x/app.db" } }) });
  const box = () => g.querySelector(".celledit textarea");
  inGrid("Add row").click(); await settle(); await settle();
  box().value = "¥"; await key("Tab"); await settle();
  expect(box().getAttribute("aria-label")).toBe("Edit b");
  box().value = "7"; await key("Tab"); await settle();
  expect(box()).toBeNull();
  expect([1, 2, 3].map((c) => cell(1, c).textContent)).toEqual(["¥", "computed", "7"]);
  expect(el._result.added).toEqual([[undefined, "¥", undefined, 7]]);
  globalThis.confirm = () => true;
  try { button("Make read-only").click(); await settle(); } finally { delete globalThis.confirm; }
  expect([el._unsaved, g.querySelectorAll("tr[data-r]").length]).toEqual([0, 1]);
});

test("About shows the version, build date and details", async () => {
  const { $, button, settle } = await mount({
    "/about": () => answer({ version: "0.0.5", built: "2026-01-02T12:00:00.000Z", commit: "abc1234", details: [["SQLite", "3.50.0"]] }),
  });
  button("About").click(); await settle();
  const text = [...$(".about").children].map((e) => e.textContent);
  expect(text.slice(0, 8)).toEqual(["Version", "0.0.5", "Build date", expect.stringContaining("2 January 2026"), "Commit", "abc1234", "SQLite", "3.50.0"]);
  button("Close").click(); await settle();
  expect($(".about")).toBeNull();
});

test("highlighting a keyword shows how to use it, until you move on", async () => {
  const { editor, $, type, press, settle } = await mount();
  const select = async (anchor, head, userEvent = "select.pointer") => {
    editor.view.dispatch({ selection: { anchor, head }, userEvent });
    await Bun.sleep(280); await settle();
  };
  const title = () => $(".cm-syntax-head b")?.textContent ?? null;
  await type("SELECT id FROM t GROUP BY id");
  await select(0, 6);
  expect(title()).toBe("SELECT");
  expect($(".cm-syntax pre").textContent).toBe("SELECT id, full_name FROM users;");
  await select(22, 17);                                            // backwards, and one word of two
  expect(title()).toBe("GROUP BY");
  await press("Escape");
  expect(title()).toBeNull();
  await select(7, 9);                                              // a column
  expect(title()).toBeNull();
  await select(0, 6, "select.search");                             // Find, not you
  expect(title()).toBeNull();
  await select(10, 14);
  expect(title()).toBe("FROM");
  await type("SELECT 1");
  expect(title()).toBeNull();
});

test("takes the secret out of the address, and sends it with every request", async () => {
  const seen = [];
  const note = (path, reply) => ({ [path]: (_, init) => { seen.push([path, init.headers["x-workbench-token"]]); return answer(reply); } });
  window.location.hash = "#token=s3cret";
  const { type, ctrlEnter } = await mount({
    ...note("/tables", { tables: [] }), ...note("/run", { mode: "write", committed: false, rowsAffected: 1 }), ...note("/tab-state", {}),
    ...note("/capabilities", { canWrite: true, persistTabs: true, database: { path: "/x/app.db" } }),
  });
  expect(window.location.hash).toBe("");
  await type("DELETE FROM t");
  await ctrlEnter();
  document.querySelector("sqlite-workbench").remove();   // saves its tabs on the way out
  expect(new Set(seen.map(([path]) => path))).toEqual(new Set(["/capabilities", "/tables", "/run", "/tab-state"]));
  expect(new Set(seen.map(([, token]) => token))).toEqual(new Set(["s3cret"]));
});

// ---- remote projects --------------------------------------------------------
const PROJECTS = [{ name: "nuc", host: "me@nuc", remoteDb: "/srv/app.db" }, { name: "bare", host: "bare", remoteDb: null }];
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const failed = (status, body) => ({ ok: false, status, json: async () => body });

test("a mistake in projects.json is shown, and stays while you work", async () => {
  const { $, el, settle } = await mount({ "/databases": () => ok({ local: [], projects: [], projectsProblem: "None of the projects are used, because it isn't valid JSON." }) });
  expect($(".banner.err").textContent).toContain("isn't valid JSON");
  await el._check();                                         // clears its own messages, not this
  await settle();
  expect($(".banner.err").textContent).toContain("isn't valid JSON");
});

// The server's side: which database is open, and what /remote/connect answers.
async function mountRemote({ connect, canConnect = true } = {}) {
  const at = { remote: null, asked: [] };
  const local = { name: "local.db", path: "/x/local.db" }, far = { name: "nuc: app.db", path: "me@nuc:/srv/app.db" };
  const m = await mount({
    "/capabilities": () => ok({ canWrite: false, canSwitch: true, database: at.remote ? far : local, remote: at.remote }),
    "/databases": () => ok({ current: at.remote ? far : local, project: at.remote?.project ?? null, canConnect, local: [local], projects: PROJECTS }),
    "/remote/connect": async (body) => {
      at.asked.push(body);
      const reply = await connect?.(body);
      if (reply) return reply;
      at.remote = { project: "nuc", server: "nuc", lost: null };
      return ok({ ok: true, database: far });
    },
    "/remote/cancel": () => { at.asked.push("cancel"); at.cancel?.(); return ok({}); },
    "/remote/disconnect": () => { at.remote = null; return ok({ ok: true, database: local }); },
    "/run": () => (at.dropped ? failed(502, { error: "Not run: the connection to nuc was lost.", code: "remote_lost" })
      : ok({ mode: "read", columns: ["n"], rows: [[1]], rowCount: 1 })),
  });
  const menu = () => m.$(".connect select");
  const pick = async (value) => {
    menu().value = value;
    menu().dispatchEvent(new window.Event("change", { bubbles: true }));
    await m.settle();
  };
  const text = () => m.el.shadowRoot.textContent.replace(/\s+/g, " ");
  return { ...m, at, menu, pick, text };
}

test("choosing a remote project opens it, and Disconnect goes back", async () => {
  const { at, el, menu, pick, button, settle, text } = await mountRemote();
  await pick("project:nuc");
  expect(at.asked).toEqual([{ name: "nuc" }]);         // a name: never a host or a path
  expect(menu().value).toBe("project:nuc");
  expect(el._dbPath).toBe("me@nuc:/srv/app.db");
  expect(text()).toContain("Connected to nuc: app.db.");

  button("Disconnect").click();
  await settle();
  expect(menu().value).toBe("local:local.db");
  expect(button("Disconnect")).toBeUndefined();
});

test("a remote project that can't be opened says why, and offers another try", async () => {
  let refuse = true;
  const { at, menu, pick, button, settle, text } = await mountRemote({
    connect: () => refuse && failed(502, { error: "nuc refused your key.", code: "sign-in" }) });
  await pick("project:nuc");
  expect(text()).toContain("nuc refused your key.");
  expect(text()).toContain("scripts/remote.js investigate nuc");   // the other way still on offer
  expect(menu().value).toBe("local:local.db");
  refuse = false;
  button("Try again").click();
  await settle();
  expect(at.asked).toHaveLength(2);
  expect(menu().value).toBe("project:nuc");
  expect(text()).not.toContain("refused");
});

test("connecting can be cancelled", async () => {
  let at;
  const m = await mountRemote({ connect: () => new Promise((resolve) => { at.cancel = () => resolve(ok({ cancelled: true })); }) });
  at = m.at;
  await m.pick("project:nuc");
  expect(m.text()).toContain("Connecting to nuc…");
  expect(m.menu().value).toBe("local:local.db");
  m.button("Cancel").click();
  await m.settle();
  expect(at.asked.at(-1)).toBe("cancel");
  expect(m.text()).not.toContain("Connecting to nuc…");
  expect(m.menu().value).toBe("local:local.db");
});

test("a project is only explained when it can't be connected to", async () => {
  const shared = await mountRemote({ canConnect: false });
  await shared.pick("project:nuc");
  expect(shared.at.asked).toEqual([]);
  expect(shared.text()).toContain("nuc — remote project");
  shared.el.remove();
  const incomplete = await mountRemote();
  await incomplete.pick("project:bare");
  expect(incomplete.at.asked).toEqual([]);
  expect(incomplete.text()).toContain("bare — remote project");
});

test("a dropped connection keeps your SQL and results, and Reconnect picks up again", async () => {
  const { at, el, pick, type, ctrlEnter, button, settle, text } = await mountRemote();
  await pick("project:nuc");
  await type("SELECT 1 AS n");
  await ctrlEnter();
  const result = el._result;
  el._lostRemote("gone");
  await settle();
  expect(text()).toContain("The connection to nuc was lost.");
  button("Reconnect").click();
  await settle();
  expect(at.asked).toHaveLength(2);
  expect(text()).not.toContain("was lost");
  expect(el._result).toBe(result);
  expect(el._tab.sql).toBe("SELECT 1 AS n");

  at.dropped = true;                                   // found out by running something
  await ctrlEnter();
  expect(button("Back to the local database")).toBeDefined();
});

// ---- which computer you're on -----------------------------------------------
const onServer = { name: "vps", remote: true, colour: null };
async function mountAt(place) {
  const m = await mount({ "/capabilities": () => ok({ database: { name: "app.db", path: "/x/app.db" }, place }) });
  return { ...m, label: () => m.$(".place").textContent, colour: () => m.el.style.getPropertyValue("--place") };
}

test("the page names the computer and takes its colour", async () => {
  const live = await mountAt({ ...onServer, colour: "red" });
  expect([live.label(), live.colour()]).toEqual(["vps", "red"]);
  expect(document.title).toBe("vps: app.db - SQLite Workbench");
  live.el.remove();
  const here = await mountAt({ name: "desk", remote: false, colour: null });
  expect([here.label(), here.colour()]).toEqual(["desk (local)", ""]);
  expect(document.title).toBe("app.db - SQLite Workbench");
  here.el.remove();
  expect((await mountAt({ name: "desk", remote: false, colour: "green" })).colour()).toBe("green");
});

test("a server without a usable colour still doesn't look like this computer", async () => {
  const none = await mountAt(onServer);
  expect(none.colour()).toBe("#d97706");
  none.el.remove();
  const supports = CSS.supports;
  CSS.supports = () => false;              // happy-dom's accepts anything
  try { expect((await mountAt({ ...onServer, colour: "rde" })).colour()).toBe("#d97706"); }
  finally { CSS.supports = supports; }
});

test("the colour follows the connection, there and back", async () => {
  const local = { name: "desk", remote: false, colour: null };
  let place = local;
  const { el, settle } = await mount({
    "/capabilities": () => ok({ database: { name: "app.db", path: "/x/app.db" }, place }),
    "/remote/connect": () => { place = { ...onServer, colour: "red" }; return ok({ database: { name: "vps: app.db" } }); },
    "/remote/disconnect": () => { place = local; return ok({ database: { name: "app.db" } }); },
  });
  await el._openProject({ name: "vps" });
  await settle();
  expect(el.style.getPropertyValue("--place")).toBe("red");
  await el._disconnect();
  await settle();
  expect(el.style.getPropertyValue("--place")).toBe("");
});

// Last, because the page remembers it from here on.
test("a page served by another computer goes by the name and colour in its link", async () => {
  window.location.hash = "#token=s3cret&server=nuc&colour=%23c00";
  const m = await mountAt({ name: "box17", remote: true, colour: null });
  expect(window.location.hash).toBe("");
  expect([m.label(), m.colour()]).toEqual(["nuc", "#c00"]);
});

// ---- the sidebar --------------------------------------------------------------
test("a foreign key opens to tick columns of the table it points to", async () => {
  const id = { name: "id", type: "INTEGER", pk: true };
  const answer = (body) => () => ({ ok: true, status: 200, json: async () => body });
  const { el, settle } = await mount({
    "/tables": answer({ tables: [{ name: "goods", rows: 1 }] }),
    "/catalog": answer({ tables: {
      goods: { type: "table", columns: [id, { name: "category_id", type: "INTEGER", fk: { table: "category", column: "id" } }],
        foreignKeys: [{ table: "category", from: ["category_id"], to: ["id"] }] },
      category: { type: "table", columns: [id, { name: "description", type: "TEXT" }] },
    } }),
  });
  const press = async (sel) => { el.shadowRoot.querySelector(sel).click(); await settle(); };
  await press(".side .twist");
  await press(".cols .twist");
  await press('.cols [title^="category.description"] input');
  expect(el._picked).toMatchObject([{ table: "goods", column: "description" }]);
  // Inserting names alone would leave out the join they need, and nothing here is writable.
  const buttons = [...el.shadowRoot.querySelectorAll(".picked button")].map((b) => [b.textContent, b.disabled]);
  expect(buttons.slice(0, 2)).toEqual([["Insert", true], ["SELECT", false]]);
  expect(buttons.length).toBe(3);

  // "All columns" is the table's own, and leaves the lookup ticked.
  await press(".cols input");
  expect(el._picked.map((p) => p.column)).toEqual(["description", "id", "category_id"]);
  await press(".cols input");
  await press(".picked button:nth-of-type(2)");
  expect(el._tabs.at(-1).sql).toBe("SELECT c.description AS category_description\nFROM goods g\nLEFT JOIN category c ON c.id = g.category_id\nLIMIT 500;");
});

// ---- inside another app ------------------------------------------------------
test("inside another app: that app keeps its title and address, and editing is sent with each request", async () => {
  const asked = [];
  const caps = { canWrite: false, canSwitch: true, snapshots: false, user: "ann", database: { name: "app.db", path: "app.db" } };
  const note = (reply) => (body, init) => { asked.push(init.headers["x-workbench-editing"] ?? "off"); return answer(reply); };
  document.title = "Diary"; window.location.hash = "#token=abc";
  let m;
  try {
    m = await mount({
      "/capabilities": () => answer(caps), "/databases": () => { throw new Error("not for this page"); },
      "/mode": (b) => answer({ canWrite: b.write }), "/run": note({ mode: "read", columns: ["a"], rows: [[1]], rowCount: 1 }),
      "/snippets": () => answer({ snippets: [{ id: 1, name: "Ann's", sql: "SELECT 1", owner: "ann", canEdit: true }, { id: 2, name: "Bob's", sql: "SELECT 2", owner: "bob", canEdit: false }] }),
    }, { embedded: true });
    expect(document.title).toBe("Diary");
    expect(window.location.hash).toBe("#token=abc");
  } finally { window.location.hash = ""; }
  const { el, settle, type, ctrlEnter, button, $ } = m;
  expect($(".connect")).toBeNull();
  expect(button("Open…")).toBeUndefined();
  expect(el.shadowRoot.querySelectorAll(".del").length).toBe(1);   // only your own
  await type("SELECT 1"); await ctrlEnter();
  button("Allow editing").click(); await settle();
  expect(button("Snapshots")).toBeUndefined();
  await ctrlEnter();
  button("Make read-only").click(); await settle();
  await ctrlEnter();
  expect(asked).toEqual(["off", "1", "off"]);
});

test("inside another app: the next person to sign in doesn't see the last one's queries", async () => {
  const as = (user) => mount({ "/capabilities": () => answer({ canWrite: false, user, database: { path: "app.db" } }),
    "/run": () => answer({ mode: "read", columns: ["a"], rows: [[1]], rowCount: 1 }) }, { embedded: true, keep: user !== "ann" || undefined });
  const ann = await as("ann");
  await ann.type("SELECT 'private to ann'"); await ann.ctrlEnter();
  ann.el.remove();
  const bob = await as("bob");
  expect(bob.el._tab.sql).not.toContain("ann");
  bob.button("History").click(); await bob.settle();
  expect(bob.el._history.entries).toEqual([]);
  bob.el.remove();
  const again = await mount({ "/capabilities": () => answer({ canWrite: false, user: "ann", database: { path: "app.db" } }) }, { embedded: true, keep: true });
  expect(again.el._tab.sql).toBe("SELECT 'private to ann'");
  expect(again.editor.view.state.doc.toString()).toBe("SELECT 'private to ann'");
});
