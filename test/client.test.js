// The client bundle must EVALUATE, not merely build.
//
// A Lit `css` template only accepts CSSResult/number values; interpolating a
// plain string throws at module-evaluation time, so the component never
// registers and the page renders blank with nothing useful in the console.
// `bun build` succeeds regardless — it bundles, it doesn't run. This test runs
// the module against a real DOM so that class of mistake fails here instead.

import { test, expect, beforeAll, afterAll } from "bun:test";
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
                     "Node", "NodeFilter", "navigator", "fetch", "Blob", "URL"]) {
    restore.push([key, globalThis[key]]);
    globalThis[key] = window[key];
  }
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
  const type = async (sql) => {
    $("textarea.sql").value = sql;
    $("textarea.sql").dispatchEvent(new window.Event("input"));
    await settle();
  };
  const ctrlEnter = async () => {
    $("textarea.sql").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
    await settle();
  };
  return { el, sent, settle, $, type, ctrlEnter };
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
  const { el, settle, $, type, ctrlEnter } = await mount();
  await type("SELECT 1");
  $(".addtab").click();
  await settle();
  await type("DELETE FROM t");
  await ctrlEnter();
  expect($(".btn.commit")).not.toBeNull();
  el._closeTab(el._active);
  await settle();
  expect($("textarea.sql").value).toBe("SELECT 1");
  expect($(".btn.commit")).toBeNull();
});
