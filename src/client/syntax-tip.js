// Shows the syntax reminder (syntax.js) beside a keyword highlighted in the editor.

import { Prec, StateEffect, StateField } from "@codemirror/state";
import { EditorView, ViewPlugin, keymap, showTooltip } from "@codemirror/view";
import { SQLite } from "@codemirror/lang-sql";
import { highlightCode } from "@lezer/highlight";
import { copyText } from "./clipboard.js";
import { syntaxFor } from "./syntax.js";

const WAIT_MS = 250;   // so that dragging across a keyword doesn't flash it up

const show = StateEffect.define();   // a tooltip, or null to close it

const el = (tag, className, ...children) => {
  const node = Object.assign(document.createElement(tag), { className });
  node.append(...children);
  return node;
};

function code(sql, style) {
  const pre = el("pre", "");
  highlightCode(sql, SQLite.language.parser.parse(sql), style,
    (text, classes) => pre.append(classes ? el("span", classes, text) : text), () => pre.append("\n"));
  return pre;
}

function render(view, { title, note, examples }, style) {
  const close = el("button", "cm-syntax-close", "✕");
  Object.assign(close, { type: "button", title: "Close (Esc)", onclick: () => { view.dispatch({ effects: show.of(null) }); view.focus(); } });
  const dom = el("div", "cm-syntax",
    el("div", "cm-syntax-head", el("b", "", title), close),
    ...(note ? [el("p", "cm-syntax-note", note)] : []),
    ...examples.map(([what, sql]) => {
      const copy = Object.assign(el("button", "", "Copy"), { type: "button" });
      copy.onclick = async () => {
        copy.textContent = (await copyText(sql, view.root)) ? "Copied" : "Copy failed";
        setTimeout(() => { copy.textContent = "Copy"; }, 1200);
      };
      return el("section", "", el("div", "", el("span", "", what), copy), code(sql, style));
    }));
  dom.tabIndex = -1;   // can hold the focus, so clicking in it isn't leaving
  dom.setAttribute("role", "note");
  dom.setAttribute("aria-label", `${title} syntax`);
  dom.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); close.onclick(); } });
  dom.addEventListener("focusout", (e) => leave(e, view));
  return { dom };
}

// Close on leaving the editor and the reminder, but not on switching window.
function leave(e, view) {
  const to = e.relatedTarget;
  if (!document.hasFocus() || (to && view.dom.contains(to)) || !view.state.field(tip, false)) return;
  setTimeout(() => { if (view.dom.isConnected && !view.hasFocus && !view.dom.contains(view.root.activeElement)) view.dispatch({ effects: show.of(null) }); });
}

const tip = StateField.define({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(show)) return e.value;
    return tr.docChanged || tr.selection ? null : value;
  },
  provide: (field) => showTooltip.from(field),
});

/** @param {import("@codemirror/language").HighlightStyle} style  the editor's own colours */
export const syntaxReminder = (style) => [
  tip,
  ViewPlugin.fromClass(class {
    update(u) {
      if (!u.docChanged && !u.selectionSet) return;
      clearTimeout(this.timer);
      // Highlighted by hand: not by Find, undo, or the workbench itself.
      if (u.docChanged || !u.transactions.some((t) => t.isUserEvent("select") && !t.isUserEvent("select.search"))) return;
      const { view } = u, { ranges, main } = u.state.selection;
      if (ranges.length > 1 || main.empty) return;
      this.timer = setTimeout(() => {
        const found = syntaxFor(view.state.doc.toString(), main.from, main.to);
        if (found) view.dispatch({ effects: show.of({ pos: main.from, end: main.to, above: false, create: (v) => render(v, found, style) }) });
      }, WAIT_MS);
    }
    destroy() { clearTimeout(this.timer); }
  }),
  Prec.high(keymap.of([{ key: "Escape", run: (view) => {
    if (!view.state.field(tip)) return false;
    view.dispatch({ effects: show.of(null) });
    return true;
  } }])),
  EditorView.domEventHandlers({ blur: (e, view) => { leave(e, view); } }),
  EditorView.baseTheme({
    ".cm-syntax": { width: "min(560px, 90vw)", maxHeight: "min(380px, 55vh)", overflowY: "auto", outline: "none", fontSize: "12px", color: "#1f2937",
      fontFamily: "ui-sans-serif, system-ui, sans-serif", lineHeight: "1.4" },
    ".cm-syntax-head": { position: "sticky", top: "0", display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 10px",
      backgroundColor: "#f9fafb", borderBottom: "1px solid #e5e7eb" },
    ".cm-syntax-note": { margin: "0", padding: "6px 10px", backgroundColor: "#fffbeb", color: "#92400e" },
    ".cm-syntax section": { padding: "6px 10px 8px", borderTop: "1px solid #f1f5f9" },
    ".cm-syntax section > div": { display: "flex", justifyContent: "space-between", alignItems: "center", color: "#6b7280" },
    ".cm-syntax pre": { margin: "2px 0 0", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", whiteSpace: "pre-wrap" },
    ".cm-syntax button": { font: "inherit", fontSize: "11px", padding: "0 6px", border: "1px solid #d1d5db", borderRadius: "4px", backgroundColor: "#fff",
      color: "#374151", cursor: "pointer" },
    ".cm-syntax button:hover": { backgroundColor: "#f3f4f6" },
    ".cm-syntax .cm-syntax-close": { border: "0", backgroundColor: "transparent" },
  }),
];
