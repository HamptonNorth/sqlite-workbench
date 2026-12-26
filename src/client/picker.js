// Ticking several columns in the autocomplete popup, then inserting them all.
//
// Space has to keep meaning "space" while you type an ordinary query with the
// popup open, so it only ticks when that can't be what you meant: nothing typed
// yet, already moved down the list, or already ticking. Ctrl+Space always ticks.

import { Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import {
  closeCompletion, completionStatus, currentCompletions, selectedCompletion, selectedCompletionIndex,
} from "@codemirror/autocomplete";

export function columnPicker() {
  let result = null;     // the completion result now showing, see completionsFor
  let ticked = [];       // inserts, in the order ticked
  let busy = false;      // changing the text ourselves

  const active = (view) => result?.multi && completionStatus(view.state) === "active";
  const canTick = (completion) => completion?.item?.kind === "column";
  const typed = (view) => view.state.sliceDoc(result.from, view.state.selection.main.head);

  // The popup's rows are built once per result, so ticks are painted on.
  function paint(view) {
    for (const box of view.dom.getRootNode().querySelectorAll(".cm-tick")) {
      box.classList.toggle("on", ticked.includes(box.dataset.insert));
    }
  }

  function toggle(view, item) {
    ticked = ticked.includes(item.insert) ? ticked.filter((i) => i !== item.insert) : [...ticked, item.insert];
    paint(view);
    // Drop the letters used to find it, so the whole list is back for the next.
    if (typed(view)) {
      busy = true;
      view.dispatch({ changes: { from: result.from, to: view.state.selection.main.head }, userEvent: "input.type" });
      busy = false;
    }
    return true;
  }

  function tickSelected(view, always) {
    if (!active(view)) return false;
    const completion = selectedCompletion(view.state);
    if (!canTick(completion)) return false;
    if (!always && typed(view) && !ticked.length && selectedCompletionIndex(view.state) === 0) return false;
    return toggle(view, completion.item);
  }

  function tickAll(view) {
    if (!active(view) || (typed(view) && !ticked.length)) return false;
    const all = currentCompletions(view.state).filter(canTick).map((c) => c.item.insert);
    ticked = all.every((i) => ticked.includes(i)) ? [] : [...ticked, ...all.filter((i) => !ticked.includes(i))];
    paint(view);
    return true;
  }

  function insertTicked(view) {
    if (!active(view) || !ticked.length) return false;
    // `p.` is already there for the first column; the others need it too.
    const insert = ticked.join(`, ${result.qualifier}`);
    const { from } = result;
    ticked = [];
    view.dispatch({
      changes: { from, to: Math.max(result.to, view.state.selection.main.head), insert },
      selection: { anchor: from + insert.length },
      userEvent: "input.complete",
    });
    closeCompletion(view);
    return true;
  }

  return {
    /** Tell the picker what's being offered; true if a list should be forced open. */
    get ticking() { return ticked.length > 0; },
    offer(r) {
      if (!r?.multi || r.from !== result?.from) ticked = [];
      result = r;
    },
    /** Options for autocompletion(). */
    tooltipClass: () => (result?.multi ? "cm-pickable" : ""),
    tickBox: {
      position: 10,
      render(completion, _state, view) {
        if (!result?.multi || !canTick(completion)) return null;
        const box = document.createElement("span");
        box.className = `cm-tick${ticked.includes(completion.item.insert) ? " on" : ""}`;
        box.dataset.insert = completion.item.insert;
        box.addEventListener("mousedown", (e) => {   // or the click would accept the row
          e.preventDefault();
          e.stopPropagation();
          toggle(view, completion.item);
        });
        return box;
      },
    },
    extension: [
      // Ahead of the popup's own Enter and Ctrl+Space, which are also "highest".
      Prec.highest(keymap.of([
        { key: "Space", run: (v) => tickSelected(v, false) },
        { key: "Ctrl-Space", run: (v) => tickSelected(v, true) },
        { key: "Mod-a", run: tickAll },
        { key: "Enter", run: insertTicked },
        { key: "Tab", run: insertTicked },
      ])),
      EditorView.updateListener.of((u) => {
        if (!busy && ticked.length && completionStatus(u.state) === null) ticked = [];
      }),
    ],
  };
}
