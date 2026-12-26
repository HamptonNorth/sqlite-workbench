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
                     "cancelAnimationFrame", "Event", "KeyboardEvent", "Text", "Range", "navigator", "fetch", "Blob", "URL"]) {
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

async function mount() {
  const sent = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace("/api", "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (path === "/run") sent.push(body);
    const reply = {
      "/capabilities": { canWrite: true, database: { path: "/x/app.db" } },
      "/run": { mode: "write", committed: !!body?.commit, rowsAffected: 1, message: "preview" },
    }[path] ?? {};
    return { ok: true, status: 200, json: async () => reply };
  };
  sessionStorage.clear();
  const el = document.createElement("sqlite-workbench");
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
  expect(sent[1]).toEqual({ sql: "DELETE FROM t WHERE id = 1", commit: true, db: "/x/app.db" });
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
