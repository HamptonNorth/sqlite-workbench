// <wb-grid>: the results table. Sorts, filters, resizes, selects and copies the
// rows it was given, and collects edits to them; it never asks the server for
// anything, so nothing here can change the database.
//
// Only the rows in view are in the page, so ten thousand scroll as smoothly as
// ten. That relies on every row being ROW_H high. Wrapped rows aren't, so in wrap
// mode rows are added at the bottom as you scroll towards it instead.

import { LitElement, html, css, unsafeCSS } from "lit";
import { displayValue } from "../shared/values.js";
import { arrange, isNumeric } from "./rows.js";
import { copyRows } from "./copy.js";
import { copyText } from "./clipboard.js";
import { addRow, canEdit, clearPending, editedRow, isAdded, parseInput, pendingCount, remember, setEdit, toggleDeleted, undo } from "./edits.js";

const ROW_H = 22;
const OVERSCAN = 12;        // rows kept ready above and below the view
const WRAP_STEP = 100;      // rows added at a time in wrap mode
const NUM_W = 52;           // the row-number column
const CHAR_W = 7.25, PAD_W = 18;                    // 12px monospace
const MIN_W = 40, START_MIN_W = 64, START_MAX_W = 340, FIT_MAX_W = 1200;
const MAX_CELL = 300;       // characters of a cell worth putting in the page

const FORMATS = [["csv", "CSV"], ["json", "JSON"], ["markdown", "Markdown"], ["insert", "INSERT"]];

const plural = (n, word) => `${n.toLocaleString("en")} ${word}${n === 1 ? "" : "s"}`;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

/** What a grid remembers between runs. Pass the same object again to keep it. */
export const newView = () => ({ key: null, widths: [], sort: null, search: "", filters: {}, showFilters: false });

class ResultGrid extends LitElement {
  static properties = {
    result:  { attribute: false },  // { columns, rows, rowCount, ms, capped }
    view:    { attribute: false },  // see newView(); this element changes it
    context: { attribute: false },  // () => ({ sql, catalog }), to name the table in an INSERT
    editing: { attribute: false },  // see editPlan() in edits.js; null when read-only
    wrap:    { type: Boolean },
    _editor: { state: true },       // { r, c, i, text, top, left, width } the cell being typed in
    _from:   { state: true },       // first row in the page
    _count:  { state: true },
    _sel:    { state: true },       // { r, c, r2, c2 }: anchor and moving corner, as shown
    _said:   { state: true },       // { text, bad } after copying
  };

  constructor() {
    super();
    this.view = newView();
    this.wrap = false;
    this.editing = null;
    this._editor = null;
    this._from = 0; this._count = 60;
    this._sel = null; this._said = null;
    this._shown = [];               // indexes into rows, sorted and filtered
    this._onCopy = (e) => this._copyEvent(e);
  }

  connectedCallback() {
    super.connectedCallback();
    // On document: with nothing selected as text, browsers disagree about which
    // element a copy is aimed at.
    document.addEventListener("copy", this._onCopy);
  }
  disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener("copy", this._onCopy);
    this._sizes?.disconnect();
    this._stopDrag?.();
    clearTimeout(this._saidTimer);
  }
  firstUpdated() {
    if (!globalThis.ResizeObserver) return;
    this._sizes = new ResizeObserver(() => this._window());
    this._sizes.observe(this._scroller);
  }

  get _scroller() { return this.renderRoot.querySelector(".scroll"); }
  get _head() { return this.renderRoot.querySelector("thead"); }

  willUpdate(changed) {
    if (changed.has("result") || changed.has("view")) {
      const { columns, rows } = this.result;
      const key = JSON.stringify(columns);
      // The same columns again: keep the widths, sort and filters.
      if (this.view.key !== key) Object.assign(this.view, newView(), { key, widths: columns.map((_, i) => Math.max(START_MIN_W, this._fit(i, START_MAX_W))) });
      this._numeric = columns.map((_, i) => rows.some((r) => r[i] !== null) && rows.every((r) => r[i] === null || isNumeric(r[i])));
      this._arrange(this.result.keepPlace);
    }
    if (changed.has("wrap")) this._count = this.wrap ? WRAP_STEP : 60;
  }
  updated(changed) {
    if (changed.has("result") || changed.has("wrap")) this._window();
  }

  // ---- which rows -----------------------------------------------------------
  _arrange(keepPlace = false) {
    this._list();
    this._editor = null;
    if (keepPlace && this._shown.length > (this._sel?.r2 ?? 0)) return;   // refreshed after an edit
    this._sel = null;
    this._from = 0;
    if (this.wrap) this._count = WRAP_STEP;
    if (this.hasUpdated) this._scroller.scrollTop = 0;
  }
  // New rows stay at the bottom, whatever the sort and filters.
  _list() {
    const { rows, added = [] } = this.result;
    this._shown = [...arrange(rows, this.view), ...added.map((_, k) => rows.length + k)];
  }
  _change(patch) {
    Object.assign(this.view, patch);
    this._arrange();
    this.requestUpdate();
  }
  _sortBy(col) {
    const s = this.view.sort;
    this._change({ sort: s?.col !== col ? { col, desc: false } : s.desc ? null : { col, desc: true } });
  }
  _filterBy(col, text) { this._change({ filters: { ...this.view.filters, [col]: text } }); }
  _toggleFilters() {
    const showFilters = !this.view.showFilters;
    this._change({ showFilters, filters: showFilters ? this.view.filters : {} });   // none active unseen
  }

  // Work out which rows the scroll position needs.
  _window() {
    const s = this._scroller;
    if (!s) return;
    if (this.wrap) {
      if (s.scrollTop + s.clientHeight > s.scrollHeight - 400 && this._count < this._shown.length) this._count += WRAP_STEP;
      return;
    }
    const first = Math.floor(s.scrollTop / ROW_H) - OVERSCAN;
    this._from = Math.max(0, first - (first % 8));   // not a new render for every row
    this._count = Math.ceil(s.clientHeight / ROW_H) + 2 * OVERSCAN + 8;
  }

  // ---- widths ---------------------------------------------------------------
  // Every row counts: a number cut short further down could be misread.
  _fit(col, max) {
    const { columns, rows } = this.result;
    let chars = columns[col].length + 2;   // room for the sort arrow
    for (const row of rows) chars = Math.max(chars, row[col] === null ? 4 : displayValue(row[col]).length);
    return clamp(Math.ceil(chars * CHAR_W + PAD_W), MIN_W, max);
  }
  _setWidth(col, w) {
    this.view.widths = this.view.widths.map((old, i) => (i === col ? w : old));
    this.requestUpdate();
  }
  _startResize(e, col) {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX, startW = this.view.widths[col];
    this._track((m) => this._setWidth(col, Math.max(MIN_W, Math.round(startW + m.clientX - startX))));
  }
  // Follow the pointer, wherever it goes, until it's released.
  _track(onMove, onEnd) {
    this._stopDrag?.();
    this._stopDrag = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", this._stopDrag);
      window.removeEventListener("pointercancel", this._stopDrag);
      this._stopDrag = null;
      onEnd?.();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", this._stopDrag);
    window.addEventListener("pointercancel", this._stopDrag);
  }

  // ---- selecting ------------------------------------------------------------
  get _box() {
    const s = this._sel;
    return s && { top: Math.min(s.r, s.r2), bottom: Math.max(s.r, s.r2), left: Math.min(s.c, s.c2), right: Math.max(s.c, s.c2) };
  }
  // The cell an event is on; c is -1 on a row number.
  _cellAt(el) {
    const td = el?.closest?.("td[data-c]");
    return td ? { r: Number(td.parentNode.dataset.r), c: Number(td.dataset.c) } : null;
  }
  _pointerDown(e) {
    const at = e.button === 0 && this._cellAt(e.target);
    if (!at) return;
    const last = this.result.columns.length - 1;
    const rows = at.c === -1;
    const from = e.shiftKey && this._sel ? { r: this._sel.r, c: rows ? 0 : this._sel.c } : { r: at.r, c: rows ? 0 : at.c };
    this._sel = { ...from, r2: at.r, c2: rows ? last : at.c };

    const s = this._scroller;
    let point = null, timer = null;
    // Dragging past an edge scrolls, for as long as the pointer stays out there.
    const step = () => {
      const box = s.getBoundingClientRect(), top = box.top + this._head.offsetHeight;
      const right = box.left + s.clientWidth, bottom = box.top + s.clientHeight;
      const past = (p, lo, hi) => (p < lo ? p - lo : p > hi ? p - hi : 0);
      s.scrollBy(clamp(past(point.x, box.left + NUM_W, right), -60, 60), clamp(past(point.y, top, bottom), -60, 60));
      const el = this.renderRoot.elementFromPoint(
        clamp(point.x, box.left + (rows ? 4 : NUM_W + 4), right - 4), clamp(point.y, top + 4, bottom - 4));
      const to = this._cellAt(el);
      if (to && this._sel) this._sel = { ...this._sel, r2: to.r, c2: rows ? last : Math.max(0, to.c) };
    };
    this._track((m) => {
      point = { x: m.clientX, y: m.clientY };
      step();
      timer ??= setInterval(step, 50);
    }, () => clearInterval(timer));
  }
  _selectColumn(c) {
    if (!this._shown.length) return;
    this._sel = { r: 0, c, r2: this._shown.length - 1, c2: c };
    this._scroller.focus({ preventScroll: true });
  }

  _key(e) {
    if (e.target !== this._scroller) return;   // typing in a filter box, or a cell
    const rows = this._shown.length, cols = this.result.columns.length;
    if (!rows) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const s = this._sel ?? { r: 0, c: 0, r2: 0, c2: 0 };
    if (ctrl && e.key.toLowerCase() === "a") {
      e.preventDefault();
      this._sel = { r: 0, c: 0, r2: rows - 1, c2: cols - 1 };
      return;
    }
    if (e.key === "Escape") { this._sel = null; return; }
    if (e.key === "Enter" || e.key === "F2") { e.preventDefault(); this._openOrEdit(s.r2, s.c2); return; }
    if (this._sel && this.editing?.table) {
      if (e.key === "Delete") { e.preventDefault(); this._clearCells(); return; }
      if (ctrl && e.key.toLowerCase() === "z") { e.preventDefault(); this._undoEdit(); return; }
      // Typing over a cell replaces it, as in a spreadsheet.
      if (e.key.length === 1 && !ctrl && !e.altKey && this._editable(s.r2, s.c2)) {
        e.preventDefault();
        this._startEdit(s.r2, s.c2, e.key);
        return;
      }
    }
    const page = Math.max(1, Math.floor(this._scroller.clientHeight / ROW_H) - 2);
    const to = {
      ArrowUp: [ctrl ? 0 : s.r2 - 1, s.c2], ArrowDown: [ctrl ? rows : s.r2 + 1, s.c2],
      ArrowLeft: [s.r2, ctrl ? 0 : s.c2 - 1], ArrowRight: [s.r2, ctrl ? cols : s.c2 + 1],
      PageUp: [s.r2 - page, s.c2], PageDown: [s.r2 + page, s.c2],
      Home: [ctrl ? 0 : s.r2, 0], End: [ctrl ? rows : s.r2, cols],
    }[e.key];
    if (!to || e.altKey) return;
    e.preventDefault();
    const r2 = this._sel ? clamp(to[0], 0, rows - 1) : 0, c2 = this._sel ? clamp(to[1], 0, cols - 1) : 0;
    this._sel = e.shiftKey ? { ...s, r2, c2 } : { r: r2, c: c2, r2, c2 };
    this._reveal(r2, c2);
  }
  async _reveal(r, c) {
    const s = this._scroller, head = this._head.offsetHeight;
    const left = this.view.widths.slice(0, c).reduce((a, w) => a + w, 0);
    const room = s.clientWidth - NUM_W;
    if (left < s.scrollLeft || this.view.widths[c] > room) s.scrollLeft = left;
    else if (left + this.view.widths[c] > s.scrollLeft + room) s.scrollLeft = left + this.view.widths[c] - room;

    let top = r * ROW_H, height = ROW_H;
    if (this.wrap) {
      if (this._count <= r) { this._count = r + WRAP_STEP; await this.updateComplete; }
      const tr = this.renderRoot.querySelector(`tr[data-r="${r}"]`);
      top = tr.offsetTop - head; height = tr.offsetHeight;
    }
    if (top < s.scrollTop) s.scrollTop = top;
    else if (top + height > s.scrollTop + s.clientHeight - head) s.scrollTop = top + height - s.clientHeight + head;
  }

  // ---- editing --------------------------------------------------------------
  _editable(r, c) {
    const i = this._shown[r];
    return i !== undefined && c >= 0 && !this.result.deleted?.has(i) && canEdit(this.editing, c, editedRow(this.result, i)[c]);
  }
  _openOrEdit(r, c) { if (this._editable(r, c)) this._startEdit(r, c); else this._open(r, c); }

  // The text box sits over the cell rather than in it, so it has room for a long
  // value and stays put while rows come and go underneath.
  async _startEdit(r, c, typed) {
    await this._reveal(r, c);
    this._window();
    await this.updateComplete;
    const td = this.renderRoot.querySelector(`tr[data-r="${r}"] td[data-c="${c}"]`);
    if (!td) return;
    const cell = td.getBoundingClientRect(), s = this._scroller, box = s.getBoundingClientRect();
    const i = this._shown[r], value = editedRow(this.result, i)[c];
    const width = Math.min(Math.max(cell.width, 260), Math.max(260, s.clientWidth - NUM_W - 8));
    this._sel = { r, c, r2: r, c2: c };
    this._editor = {
      r, c, i, value, width,
      top: cell.top - box.top + s.scrollTop,
      left: Math.max(0, Math.min(cell.left - box.left, s.clientWidth - width - 8)) + s.scrollLeft,
    };
    await this.updateComplete;
    const ta = this.renderRoot.querySelector(".celledit textarea");
    if (!ta) return;
    ta.value = typed ?? (value === undefined ? "" : displayValue(value));
    this._editor.start = (value === undefined ? "" : displayValue(value)).replace(/\r\n?/g, "\n");   // as a text box has it
    this._growEditor(ta);
    ta.focus();
    if (typed === undefined) ta.select(); else ta.setSelectionRange(ta.value.length, ta.value.length);
    if (typed === undefined) ta.scrollTop = 0;
    ta.parentNode.scrollIntoView?.({ block: "nearest" });
  }
  // As tall as its text, up to ten lines.
  _growEditor(ta) {
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 10 * 16 + 6)}px`;
  }
  _editKey(e) {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === "Escape") this._endEdit(false);
    else if (e.key === "Enter" && !e.shiftKey) this._endEdit(true, 1, 0);
    else if (e.key === "Tab") this._endEdit(true, 0, e.shiftKey ? -1 : 1);
    else return;
    e.preventDefault();
  }
  // Losing focus keeps what was typed; it's still only waiting, not saved.
  _endEdit(keep, down = 0, right = 0, value) {
    const ed = this._editor;
    if (!ed) return;
    const { value: text } = this.renderRoot.querySelector(".celledit textarea");
    this._editor = null;
    if (value !== undefined) this._edit([[ed.i, ed.c, value]]);
    else if (keep && text !== ed.start) {
      // Nothing typed in a new row leaves the column to SQLite.
      const fresh = isAdded(this.result, ed.i);
      this._edit([[ed.i, ed.c, fresh && text === "" ? undefined
        : parseInput(text, fresh ? null : this.result.rows[ed.i][ed.c], this.editing.types[ed.c])]]);
    }
    if (down || right || !keep || value !== undefined) {
      const last = this.result.columns.length - 1, r = clamp(ed.r + down, 0, this._shown.length - 1);
      let c = clamp(ed.c + right, 0, last);
      this._sel = { r, c, r2: r, c2: c };
      // Filling in a new row: Tab goes straight into the next box.
      if (right && isAdded(this.result, ed.i)) {
        while (c > 0 && c < last && !this._editable(r, c)) c += right;
        if (c !== ed.c && this._editable(r, c)) { this._startEdit(r, c); return; }
      }
      this._reveal(r, c);
      this._scroller.focus({ preventScroll: true });
    }
  }
  _edit(changes) {
    remember(this.result);
    for (const [i, c, value] of changes) setEdit(this.result, i, c, value);
    this._edited();
  }
  _edited() {
    this.requestUpdate();
    this.dispatchEvent(new CustomEvent("edits-change"));
  }
  _clearCells() {
    const b = this._box, changes = [];
    for (let r = b.top; r <= b.bottom; r++) {
      for (let c = b.left; c <= b.right; c++) if (this._editable(r, c)) changes.push([this._shown[r], c, isAdded(this.result, this._shown[r]) ? undefined : null]);
    }
    if (changes.length) this._edit(changes); else this._say("Those cells can't be edited.", true);
  }
  _undoEdit() {
    if (undo(this.result)) this._relist();
  }
  _discard() { clearPending(this.result); this._relist(); }
  // After rows came or went.
  _relist() {
    this._editor = null;
    this._list();
    const last = this._shown.length - 1;
    if (this._sel) this._sel = last < 0 ? null : { ...this._sel, r: Math.min(this._sel.r, last), r2: Math.min(this._sel.r2, last) };
    this._edited();
  }

  get _chosen() { const b = this._box; return b ? this._shown.slice(b.top, b.bottom + 1) : []; }
  async _addRows(like = [undefined]) {
    const { missing, columns, auto } = this.editing;
    if (missing.length) {
      this._say(`A new row needs ${missing.join(", ")}, which this query leaves out. Use SELECT *.`, true);
      return;
    }
    remember(this.result);
    const first = this._shown.length;
    for (const i of like) addRow(this.result, this.editing, i);
    this._relist();
    const c = Math.max(0, columns.findIndex((name, i) => name && !auto[i]));
    this._sel = { r: first, c, r2: first, c2: c };
    await this.updateComplete;
    if (this._editable(first, c)) this._startEdit(first, c);
  }
  _deleteRows() {
    remember(this.result);
    toggleDeleted(this.result, this._chosen);
    this._relist();
    this._scroller.focus({ preventScroll: true });
  }
  _renderRowButtons() {
    if (!this.editing?.table) return "";
    const rows = this._chosen, s = rows.length === 1 ? "" : "s", none = !rows.length;
    const restore = !none && rows.every((i) => this.result.deleted?.has(i));
    return html`<span class="rowbtns">
      <button title="A blank row, at the bottom" @click=${() => this._addRows()}>Add row</button>
      <button ?disabled=${none} title=${none ? "Select a row first" : "New rows like the selected ones, without their key"}
        @click=${() => this._addRows(rows)}>Duplicate</button>
      <button ?disabled=${none} title=${none ? "Select a row first" : `${restore ? "Keep" : "Delete"} the selected row${s}. Nothing is saved until you commit`}
        @click=${() => this._deleteRows()}>${restore ? "Keep" : "Delete"} row${none ? "" : s}</button></span>`;
  }

  _renderEdits() {
    if (!pendingCount(this.result)) return "";
    const { edits, added, deleted } = this.result;
    const rows = new Set([...(edits?.keys() ?? [])].map((k) => k.split(":")[0])).size;
    const what = [edits?.size && `${plural(edits.size, "cell")} changed in ${plural(rows, "row")}`,
      added?.length && `${plural(added.length, "row")} added`, deleted?.size && `${plural(deleted.size, "row")} deleted`].filter(Boolean).join(", ");
    return html`<div class="edits" role="status">
      <span>${what}, not saved yet.</span>
      <button class="go" @click=${() => this.dispatchEvent(new CustomEvent("preview-edits"))}>Preview changes</button>
      <button @click=${() => this._discard()}>Discard</button></div>`;
  }
  _renderEditor() {
    const ed = this._editor;
    if (!ed) return "";
    const [label, value] = ed.value === null ? ["Set to empty text", ""] : ["Set to NULL", null];
    return html`<div class="celledit" style="top:${ed.top}px;left:${ed.left}px;width:${ed.width}px" @pointerdown=${(e) => e.stopPropagation()}>
      <textarea rows="1" spellcheck="false" aria-label=${`Edit ${this.result.columns[ed.c]}`} placeholder=${ed.value === null ? "NULL" : ed.value === undefined ? this.editing.hints[ed.c] : ""}
        @keydown=${(e) => this._editKey(e)} @input=${(e) => this._growEditor(e.target)} @blur=${() => this._endEdit(true)}></textarea>
      <div><span>Enter keeps · Shift+Enter new line · Esc cancels</span>
        <button @pointerdown=${(e) => e.preventDefault()} @click=${() => this._endEdit(true, 0, 0, value)}>${label}</button></div>
    </div>`;
  }

  _open(r, c) {
    const row = this.result.rows[this._shown[r]];
    if (!row || c < 0) return;
    const value = row[c];
    this.dispatchEvent(new CustomEvent("open-cell", {
      detail: { r, c, column: this.result.columns[c], value: value === null ? "NULL" : displayValue(value) },
    }));
  }

  // ---- copying --------------------------------------------------------------
  // What "Copy as" covers: the selection if there's more than a cell of it,
  // otherwise every row shown.
  _picked(always = false) {
    const { columns } = this.result, b = this._box, row = (i) => editedRow(this.result, i).map((v) => v ?? null);
    if (!b || (!always && b.top === b.bottom && b.left === b.right)) {
      return { columns, rows: this._shown.map(row), all: true };
    }
    return {
      columns: columns.slice(b.left, b.right + 1),
      rows: this._shown.slice(b.top, b.bottom + 1).map((i) => row(i).slice(b.left, b.right + 1)),
    };
  }
  _copyEvent(e) {
    if (!this._sel || this.renderRoot.activeElement !== this._scroller) return;
    const { columns, rows } = this._picked(true);
    e.clipboardData.setData("text/plain", copyRows("tsv", columns, rows));
    e.preventDefault();
    this._say(`Copied ${plural(rows.length * columns.length, "cell")}.`);
  }
  async _copyAs(format, label) {
    const { columns, rows } = this._picked();
    let text;
    try { text = copyRows(format, columns, rows, this.context?.()); }
    catch (e) { this._say(e.message, true); return; }
    const ok = await copyText(text, this.renderRoot);
    this._say(ok ? `Copied ${plural(rows.length, "row")} as ${label}.` : "The browser refused to copy.", !ok);
  }
  _say(text, bad = false) {
    this._said = { text, bad };
    clearTimeout(this._saidTimer);
    this._saidTimer = setTimeout(() => { this._said = null; }, bad ? 8000 : 2500);
  }

  // ---- render ---------------------------------------------------------------
  render() {
    const { columns, rows, rowCount, ms, capped } = this.result;
    const { widths, sort, search, filters, showFilters } = this.view;
    const total = this._shown.length;
    const from = this.wrap ? 0 : Math.min(this._from, Math.max(0, total - this._count));
    const to = Math.min(total, from + this._count);
    const added = this.result.added?.length ?? 0, narrowed = total - added !== rows.length;
    return html`
      <div class="bar">
        <span class="meta">${narrowed ? `${(total - added).toLocaleString("en")} of ` : ""}${plural(rowCount, "row")} · ${ms}ms${capped
          ? html` · <b title="Sorting, filtering and Copy work on the rows loaded here. To cover the whole result, put ORDER BY or WHERE in the query, or export it.">first ${rows.length.toLocaleString("en")} loaded</b>` : ""}${!this.editing || (!rows.length && !this.editing.table) ? ""
          : this.editing.table ? rows.length ? " · double-click a cell to edit" : ""
          : html` · <span class="why" title=${this.editing.reason}>can't be edited</span>`}</span>
        ${this._renderRowButtons()}
        ${!rows.length && this._said ? html`<span class="said ${this._said.bad ? "bad" : ""}" role="status">${this._said.text}</span>` : ""}
        ${rows.length ? html`
          <input class="search" type="search" placeholder="Find in results" aria-label="Find in results"
            .value=${search} @input=${(e) => this._change({ search: e.target.value })}>
          <button class=${showFilters ? "on" : ""} aria-pressed=${showFilters} title="A filter box under each column name"
            @click=${() => this._toggleFilters()}>Filters</button>
          <label title="Show long values over several lines">
            <input type="checkbox" .checked=${this.wrap}
              @change=${(e) => this.dispatchEvent(new CustomEvent("wrap-change", { detail: e.target.checked }))}> Wrap</label>
          <span class="spacer"></span>
          ${this._said ? html`<span class="said ${this._said.bad ? "bad" : ""}" role="status">${this._said.text}</span>` : ""}
          ${this._renderCopy()}` : ""}
      </div>
      ${this._renderEdits()}
      <div class="scroll" tabindex="0" @scroll=${() => this._window()} @keydown=${(e) => this._key(e)}>
        <table class=${this.wrap ? "wrapped" : ""} style="width:${NUM_W + widths.reduce((a, w) => a + w, 0)}px">
          <colgroup><col style="width:${NUM_W}px">${widths.map((w) => html`<col style="width:${w}px">`)}</colgroup>
          <thead>
            <tr>
              <th class="n"></th>
              ${columns.map((c, i) => html`
                <th class=${this._numeric[i] ? "num" : ""} aria-sort=${sort?.col !== i ? "none" : sort.desc ? "descending" : "ascending"}
                  title=${`${c}\nClick to sort, Ctrl+click to select the column, drag the edge to resize`}
                  @click=${(e) => (e.ctrlKey || e.metaKey ? this._selectColumn(i) : this._sortBy(i))}>
                  <span class="name">${c}</span>${sort?.col === i ? html`<span class="arrow">${sort.desc ? "▼" : "▲"}</span>` : ""}
                  <span class="edge" title="Drag to resize, double-click to fit" @pointerdown=${(e) => this._startResize(e, i)}
                    @click=${(e) => e.stopPropagation()} @dblclick=${() => this._setWidth(i, this._fit(i, FIT_MAX_W))}></span>
                </th>`)}
            </tr>
            ${showFilters ? html`<tr class="filters"><th class="n"></th>${columns.map((c, i) => html`
              <th><input aria-label=${`Filter ${c}`} .value=${filters[i] ?? ""} placeholder="filter"
                title="abc contains · =abc exactly · !abc doesn't contain · >5 <=5 · null · !null"
                @input=${(e) => this._filterBy(i, e.target.value)}></th>`)}</tr>` : ""}
          </thead>
          <tbody @pointerdown=${(e) => this._pointerDown(e)}
            @dblclick=${(e) => { const at = this._cellAt(e.target); if (at) this._openOrEdit(at.r, at.c); }}>
            ${from ? html`<tr class="gap" style="height:${from * ROW_H}px"></tr>` : ""}
            ${this._shown.slice(from, to).map((i, k) => this._renderRow(i, from + k))}
            ${to < total && !this.wrap ? html`<tr class="gap" style="height:${(total - to) * ROW_H}px"></tr>` : ""}
          </tbody>
        </table>
        ${this._renderEditor()}
        ${rows.length && !total ? html`<p class="none">No rows match.
          <button @click=${() => this._change({ search: "", filters: {} })}>Clear filters</button></p>` : ""}
      </div>`;
  }

  _renderCopy() {
    if (!this._shown.length) return "";
    const { columns, rows, all } = this._picked();
    const what = all ? plural(rows.length, "row") : `${plural(rows.length, "row")} × ${plural(columns.length, "column")}`;
    return html`<span class="copy" title="Ctrl+C copies the selected cells as they are">Copy ${what} as
      ${FORMATS.map(([f, label]) => html`<button @click=${() => this._copyAs(f, label)}>${label}</button>`)}</span>`;
  }

  _renderRow(i, r) {
    const row = editedRow(this.result, i), edits = this.result.edits;
    const b = this._box, inRow = b && r >= b.top && r <= b.bottom;
    const fresh = isAdded(this.result, i);
    return html`<tr data-r=${r} class="${r % 2 ? "odd" : ""} ${fresh ? "fresh" : this.result.deleted?.has(i) ? "gone" : ""}">
      <td class="n ${inRow ? "sel" : ""}" data-c="-1">${fresh ? "new" : r + 1}</td>
      ${row.map((v, c) => {
        const cls = [inRow && c >= b.left && c <= b.right ? "sel" : "", this._sel?.r2 === r && this._sel.c2 === c ? "at" : "",
          edits?.has(`${i}:${c}`) ? "edited" : "", v === undefined ? (this.editing?.hints?.[c] === "required" ? "null need" : "null") : v === null ? "null" : this._numeric[c] ? "num" : ""].join(" ");
        return html`<td class=${cls} data-c=${c}>${v === undefined ? this.editing?.hints?.[c] ?? "" : this._text(v)}</td>`;
      })}
    </tr>`;
  }
  _text(v) {
    if (v === null) return "null";
    const s = displayValue(v);
    return this.wrap || s.length <= MAX_CELL ? s : `${s.slice(0, MAX_CELL)}…`;
  }

  static styles = css`
    :host { flex: 1; min-height: 0; display: flex; flex-direction: column; font-size: 12px; }
    * { box-sizing: border-box; }
    button { font: inherit; cursor: pointer; padding: 2px 7px; border: 1px solid var(--border-strong); border-radius: 5px;
      background: #fff; color: var(--ink); }
    button:hover { background: #f3f4f6; }
    button.on { background: var(--indigo-bg); border-color: var(--indigo-border); color: var(--indigo-ink); }
    .bar { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; min-height: 24px; margin-bottom: 4px;
      flex-shrink: 0; color: var(--muted); }
    .meta b { font-weight: 500; color: var(--amber-ink); cursor: help; }
    .bar label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; user-select: none; }
    .bar label input { margin: 0; }
    .search { font: inherit; width: 150px; padding: 2px 6px; border: 1px solid var(--border-strong); border-radius: 5px; }
    .spacer { flex: 1; }
    .copy { display: inline-flex; align-items: center; gap: 4px; }
    .said { color: #166534; }
    .said.bad { color: #991b1b; }

    .why { cursor: help; text-decoration: underline dotted; text-underline-offset: 2px; }
    .edits { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; padding: 4px 8px; border-radius: 6px; flex-shrink: 0;
      background: var(--amber-bg); border: 1px solid var(--amber-border); color: var(--amber-ink); }
    .edits .go { background: var(--amber); border-color: var(--amber); color: #fff; }
    td.edited, .odd td.edited, tr:hover td.edited { background: var(--amber-bg); color: var(--amber-ink); }
    td.edited.sel, tr:hover td.edited.sel { background: #fcd34d; }
    button:disabled { opacity: .45; cursor: default; background: #fff; }
    .rowbtns { display: inline-flex; gap: 4px; }
    .fresh td, .fresh.odd td, tr.fresh:hover td { background: #dcfce7; }
    .fresh td.null.need { color: #b45309; }
    .gone td, .gone.odd td, tr.gone:hover td { background: #fee2e2; color: #991b1b; text-decoration: line-through; }
    .fresh td.sel, .fresh.odd td.sel, tr.fresh:hover td.sel { background: #86efac; }
    .gone td.sel, .gone.odd td.sel, tr.gone:hover td.sel { background: #fca5a5; }
    .celledit { position: absolute; z-index: 3; background: #fff; border: 1px solid #2563eb; border-radius: 4px;
      box-shadow: 0 6px 18px rgba(0,0,0,.18); }
    .celledit textarea { display: block; width: 100%; padding: 3px 7px; border: 0; outline: 0; resize: vertical; line-height: 16px;
      border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--ink); }
    .celledit div { display: flex; align-items: center; gap: 6px; justify-content: space-between; padding: 3px 4px 3px 7px; font-size: 10px;
      color: var(--muted); border-top: 1px solid var(--border); }
    .celledit button { padding: 1px 6px; white-space: nowrap; }

    .scroll { position: relative; flex: 1; min-height: 0; overflow: auto; border: 1px solid var(--border); border-radius: 6px;
      overflow-anchor: none; }
    .scroll:focus { outline: none; border-color: #64748b; }
    table { table-layout: fixed; border-collapse: separate; border-spacing: 0;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    thead { position: sticky; top: 0; z-index: 2; }
    th { position: relative; height: 26px; padding: 0 8px; text-align: left; font-weight: 500; color: var(--dim);
      background: #f9fafb; border-bottom: 1px solid var(--border); border-right: 1px solid var(--border);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; user-select: none; }
    th:hover { background: #f1f5f9; }
    th.num { text-align: right; }
    .arrow { font-size: 9px; margin-left: 4px; color: var(--indigo-ink); }
    .edge { position: absolute; top: 0; right: 0; width: 7px; height: 100%; cursor: col-resize; }
    .edge:hover { background: #94a3b8; }
    .filters th { padding: 2px; cursor: default; }
    .filters input { font: inherit; width: 100%; height: 20px; padding: 0 5px; border: 1px solid var(--border-strong); border-radius: 4px; }
    td { height: ${unsafeCSS(ROW_H)}px; padding: 0 8px; border-bottom: 1px solid var(--border); background: #fff;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; user-select: none; cursor: default; }
    .odd td { background: #f1f5f9; }
    tr:hover td { background: #e0f2fe; }
    td.num { text-align: right; }
    td.null { color: #9ca3af; font-style: italic; }
    .wrapped td { white-space: pre-wrap; overflow-wrap: anywhere; overflow: visible; vertical-align: top; padding-block: 2px; }
    td.n, th.n { position: sticky; left: 0; z-index: 1; padding: 0 6px; text-align: right; color: #9ca3af;
      background: #f9fafb; border-right: 1px solid var(--border); font-variant-numeric: tabular-nums; }
    th.n { cursor: default; }
    td.sel, tr:hover td.sel { background: #bfdbfe; }
    td.at { box-shadow: inset 0 0 0 1px #2563eb; }
    tr.gap, tr.gap:hover { background: none; }
    .none { padding: 0 12px; color: var(--muted); }
  `;
}

customElements.define("wb-grid", ResultGrid);
