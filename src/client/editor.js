// The SQL editor: a CodeMirror view, set up for SQLite. Knows nothing about the
// rest of the UI - workbench.js gives it callbacks and tells it which tab to show.

import { EditorState, StateEffect } from "@codemirror/state";
import {
  EditorView, keymap, placeholder, lineNumbers, drawSelection, dropCursor, rectangularSelection,
  crosshairCursor, highlightActiveLine, highlightSpecialChars,
} from "@codemirror/view";
import { history, defaultKeymap, historyKeymap, indentWithTab } from "@codemirror/commands";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { HighlightStyle, syntaxHighlighting, bracketMatching, indentOnInput } from "@codemirror/language";
import {
  autocompletion, completionKeymap, closeCompletion, acceptCompletion, closeBrackets, closeBracketsKeymap,
  insertBracket, pickedCompletion,
} from "@codemirror/autocomplete";
import { linter } from "@codemirror/lint";
import { SQLite } from "@codemirror/lang-sql";
import { tags } from "@lezer/highlight";
import { completionsFor } from "./complete.js";
import { expandStar } from "./expand.js";
import { columnPicker } from "./picker.js";
import { findProblems } from "./problems.js";
import { syntaxReminder } from "./syntax-tip.js";

const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: "#4338ca", fontWeight: "600" },
  { tag: [tags.typeName, tags.standard(tags.name)], color: "#0369a1" },
  { tag: [tags.string, tags.special(tags.string)], color: "#047857" },
  { tag: [tags.number, tags.bool, tags.null], color: "#b45309" },
  { tag: tags.comment, color: "#6b7280", fontStyle: "italic" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "13px", backgroundColor: "#fff" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", lineHeight: "1.5" },
  ".cm-gutters": { backgroundColor: "#f9fafb", color: "#9ca3af", borderRight: "1px solid #e5e7eb" },
  // Must be see-through: the selection is drawn on a layer BEHIND the text, so a
  // solid line colour hides it and selecting looks like it does nothing.
  ".cm-activeLine": { backgroundColor: "rgba(100, 116, 139, .07)" },
  "& .cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "#bfdbfe",
  },
  ".cm-tooltip": { border: "1px solid #d1d5db", borderRadius: "6px", boxShadow: "0 6px 20px rgba(0,0,0,.16)", backgroundColor: "#fff" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "12px", maxHeight: "16rem", minWidth: "16rem", padding: "3px",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { display: "flex", alignItems: "baseline", gap: "10px", padding: "3px 8px", borderRadius: "4px" },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "#1e293b", color: "#fff" },
  ".cm-completionLabel": { flex: "1", whiteSpace: "nowrap" },
  ".cm-completionMatchedText": { textDecoration: "none", fontWeight: "700", color: "#4f46e5" },
  "li[aria-selected] .cm-completionMatchedText": { color: "#c7d2fe" },
  ".cm-tick": { width: "12px", height: "12px", border: "1px solid #9ca3af", borderRadius: "3px", alignSelf: "center", lineHeight: "10px", fontSize: "10px", textAlign: "center", color: "#fff" },
  ".cm-tick.on": { backgroundColor: "#4f46e5", borderColor: "#4f46e5" },
  ".cm-tick.on::after": { content: "'✓'" },
  ".cm-pickable::after": {
    content: "'Space tick · Ctrl+A all · Enter insert'", display: "block", padding: "3px 10px", borderTop: "1px solid #e5e7eb",
    color: "#6b7280", fontSize: "10px", fontFamily: "ui-sans-serif, system-ui, sans-serif",
  },
  ".cm-completionDetail": { fontFamily: "ui-sans-serif, system-ui, sans-serif", fontStyle: "normal", fontSize: "10px", opacity: ".6", marginLeft: "0" },
  ".cm-panels": { backgroundColor: "#f9fafb", color: "#1f2937" },
});

// Accept a completion. A function also gets its brackets, caret inside.
const applyItem = (item) => (view, completion, from, to) => {
  view.dispatch({
    changes: { from, to, insert: item.insert },
    selection: { anchor: from + item.insert.length },
    userEvent: "input.complete",
    annotations: pickedCompletion.of(completion),
  });
  const next = view.state.sliceDoc(view.state.selection.main.head, view.state.selection.main.head + 1);
  if (!item.call || next === "(") return;
  const open = insertBracket(view.state, "(");   // as if typed, so typing ")" steps over it
  view.dispatch(open ?? view.state.replaceSelection("()"));
  if (item.noArgs) view.dispatch({ selection: { anchor: view.state.selection.main.head + 1 } });
};

// Tab straight after a `*` writes out the columns it stands for.
const expandStarAtCaret = (catalog) => (view) => {
  const { main } = view.state.selection;
  const change = main.empty && expandStar({ sql: view.state.doc.toString(), caret: main.head, catalog: catalog() });
  if (!change) return false;
  view.dispatch({ changes: change, selection: { anchor: change.from + change.insert.length }, userEvent: "input.expand" });
  return true;
};

// Underline tables that don't exist; hovering says so and offers the likely one.
const catalogChanged = StateEffect.define();
const tableNames = (catalog) => linter((view) => findProblems({
  sql: view.state.doc.toString(),
  catalog: catalog(),
  caret: view.hasFocus ? view.state.selection.main.head : null,
}).map(({ from, to, message, fix }) => ({
  from, to, message, severity: "error",
  actions: fix ? [{ name: `Change to ${fix.insert}`, // Given current positions, which editing elsewhere may have moved.
    apply: (v, at, end) => v.dispatch({ changes: { from: at, to: end + fix.to - to, insert: fix.insert }, userEvent: "input.fix" }) }] : [],
})), {
  delay: 400,
  // Moving off a name you were typing counts too, as does a new schema.
  needsRefresh: (u) => u.selectionSet || u.focusChanged || u.transactions.some((t) => t.effects.some((e) => e.is(catalogChanged))),
});

/**
 * @param {object} o
 * @param {ShadowRoot|Document} o.root  where the editor is mounted (for its styles)
 * @param {() => object} o.catalog      current schema, see complete.js
 * @param {(sql: string) => void} o.onChange  the user edited the text
 * @param {() => void} o.onRun          Ctrl+Enter
 */
export function createEditor({ root, catalog, onChange, onRun }) {
  const picker = columnPicker();
  const source = (ctx) => {
    const r = completionsFor({
      sql: ctx.state.doc.toString(), caret: ctx.pos, catalog: catalog(), force: ctx.explicit || picker.ticking,
    });
    picker.offer(r);
    if (!r) return null;
    return {
      from: r.from,
      to: r.to,
      filter: false,   // already matched and ranked
      options: r.items.map((item) => ({ label: item.label, detail: item.detail, apply: applyItem(item), ranges: item.ranges, item })),
      getMatch: (completion) => completion.ranges,
    };
  };

  const extensions = [
    picker.extension,
    keymap.of([
      { key: "Mod-Enter", run: (v) => { closeCompletion(v); onRun(); return true; } },
      { key: "Tab", run: acceptCompletion },
      { key: "Tab", run: expandStarAtCaret(catalog) },
      ...closeBracketsKeymap, ...completionKeymap, ...searchKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab,
    ]),
    lineNumbers(), highlightActiveLine(), highlightSpecialChars(), history(), drawSelection(), dropCursor(),
    EditorState.allowMultipleSelections.of(true), rectangularSelection(), crosshairCursor(),
    indentOnInput(), bracketMatching(), closeBrackets(), search({ top: true }), highlightSelectionMatches(),
    SQLite.extension, syntaxHighlighting(highlight),
    autocompletion({ override: [source], icons: false, tooltipClass: picker.tooltipClass, addToOptions: [picker.tickBox] }),
    EditorView.lineWrapping,
    tableNames(catalog),
    syntaxReminder(highlight),
    placeholder("One statement per run, e.g.  SELECT * FROM users LIMIT 20;"),
    EditorView.contentAttributes.of({ "aria-label": "SQL editor", spellcheck: "false" }),
    EditorView.updateListener.of((u) => { if (u.docChanged) onChange(u.state.doc.toString()); }),
    theme,
  ];
  const fresh = (sql) => EditorState.create({ doc: sql, extensions });

  const view = new EditorView({ state: fresh(""), root });
  const saved = new Map();   // tab id -> its state, so each tab keeps its own undo history
  let current = null;

  return {
    view,
    dom: view.dom,
    get sql() { return view.state.doc.toString(); },
    get caret() { return view.state.selection.main.head; },
    focus() { view.focus(); },
    catalogChanged() { view.dispatch({ effects: catalogChanged.of(null) }); },

    /** Show a tab. Restores its caret and undo history if its text is unchanged. */
    show(id, sql) {
      if (id === current && this.sql === sql) return;
      if (current !== null) saved.set(current, view.state);
      const state = saved.get(id);
      current = id;
      view.setState(state?.doc.toString() === sql ? state : fresh(sql));   // doesn't call onChange
    },

    /** Drop the saved state of tabs that no longer exist. */
    keepOnly(ids) { for (const id of saved.keys()) if (!ids.has(id)) saved.delete(id); },

    /** Insert at the caret, replacing any selection. */
    insert(text) {
      view.dispatch(view.state.replaceSelection(text), { userEvent: "input.paste", scrollIntoView: true });
      view.focus();
    },

    /** Replace the whole text as one undoable edit. */
    replace(sql) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: sql }, userEvent: "input.format" });
      view.focus();
    },
  };
}
