/**
 * Big File Viewer webview.
 *
 * Virtual scrolling NEVER uses the native total height: Chromium clamps
 * scrollTop at ~33,554,428 px, so a 40M-line file must map lines
 * proportionally onto a capped spacer (scrollMath.ts, plan red line #6).
 *
 * All untrusted content (file lines, needles, totals) is rendered through
 * textContent / createElement only — never innerHTML (red line #5). Search
 * highlights are <mark> elements built the same way.
 */
import { lineToScroll, scrollToLine, spacerHeight } from './scrollMath.js';
import type { WebviewStrings, HostToWebviewMsg, SearchHitJson } from '../protocol.js';

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void };

const vscode = acquireVsCodeApi();

const ROW_H = 18;
const OVERSCAN = 10;
const SPACER_MAX = 1 << 20;
const CACHE_LIMIT = 8000;

interface LineEntry {
  text: string;
  total: number; // full char count, -1 = unknown (line beyond fetch cap)
  offset: number; // original byte offset of the line start
}

// English placeholders until the host init message lands (labels swap then).
let STR: WebviewStrings = {
  search: 'Search',
  caseSensitive: 'Match case',
  nextHit: 'Next match',
  prevHit: 'Previous match',
  close: 'Close',
  edit: 'Edit',
  save: 'Save',
  unsaved: 'Unsaved changes',
  editing: 'Editing',
  readOnly: 'Read-only',
  saved: 'Saved',
  noHits: 'No matches',
  hitsSuffix: 'matches',
  hitsOfFmt: '{i}/{n}',
  searchPlaceholder: 'Search…',
  moreFmt: '…(+{n} more)',
  linesFmt: '{n} lines',
  indexingFmt: 'indexing {p}%',
  searchingFmt: 'searching {p}%',
  editHint: 'Click a line to edit it. Enter commits and moves down, Esc cancels.',
};

let totalLines = 0;
let scanDone = false;
let spacerH = ROW_H;
let maxChars = 2000;
let size = 0;
let encoding = 'utf8';
let editMode = false;
let dirtyFlag = false;
let hits: SearchHitJson[] = [];
let hitsTruncated = false;
let curHit = -1;
let searchPct = -1;
let indexPct = 0; // background line-index progress (shown until scanDone)
let pendingMark: { line: number; start: number; end: number } | null = null;
let editingLine = -1;
let inflightKey = '';

const lineCache = new Map<number, LineEntry>();
const rowEls = new Map<number, { root: HTMLElement; ln: HTMLElement; ct: HTMLElement }>();

// ---- DOM skeleton (host HTML provides #toolbar/#scroller/#spacer/#rows) ----
const toolbar = document.getElementById('toolbar') as HTMLElement;
const scroller = document.getElementById('scroller') as HTMLElement;
const spacer = document.getElementById('spacer') as HTMLElement;
const rowsEl = document.getElementById('rows') as HTMLElement;

const searchWrap = document.createElement('div');
searchWrap.style.display = 'none';
const searchInput = document.createElement('input');
searchInput.type = 'text';
const caseBtn = mkBtn('', 'secondary', true);
const prevBtn = mkBtn('▲', 'secondary');
const nextBtn = mkBtn('▼', 'secondary');
const countLabel = document.createElement('span');
countLabel.className = 'count';
const closeBtn = mkBtn('✕', 'secondary');
searchWrap.append(searchInput, caseBtn, prevBtn, nextBtn, countLabel, closeBtn);

const editBtn = mkBtn('', 'secondary');
const saveBtn = mkBtn('', 'secondary');
const statusEl = document.createElement('span');
statusEl.className = 'status';
const hintEl = document.createElement('span');
hintEl.className = 'status';
toolbar.append(searchWrap, editBtn, saveBtn, statusEl);

function mkBtn(label: string, cls: string, toggle = false): HTMLButtonElement {
  const b = document.createElement('button');
  b.textContent = label;
  b.className = cls;
  if (toggle) b.dataset.on = '0';
  return b;
}

function applyStrings(): void {
  searchInput.placeholder = STR.searchPlaceholder;
  caseBtn.textContent = STR.caseSensitive;
  nextBtn.textContent = STR.nextHit;
  prevBtn.textContent = STR.prevHit;
  closeBtn.textContent = STR.close;
  editBtn.textContent = STR.edit;
  saveBtn.textContent = STR.save;
  hintEl.textContent = STR.editHint;
  updateToolbar();
}

// ---- toolbar wiring ----
let searchTimer = 0;
searchInput.addEventListener('input', () => {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    vscode.postMessage({ type: 'search', needle: searchInput.value, caseSensitive: caseBtn.dataset.on === '1' });
  }, 250);
});
caseBtn.addEventListener('click', () => {
  const on = caseBtn.dataset.on === '1';
  caseBtn.dataset.on = on ? '0' : '1';
  caseBtn.classList.toggle('on', !on);
  if (searchInput.value) {
    vscode.postMessage({ type: 'search', needle: searchInput.value, caseSensitive: !on });
  }
});
nextBtn.addEventListener('click', () => vscode.postMessage({ type: 'searchNext', fromOffset: topOffset() }));
prevBtn.addEventListener('click', () => vscode.postMessage({ type: 'searchPrev', fromOffset: topOffset() }));
closeBtn.addEventListener('click', () => showSearch(false));
editBtn.addEventListener('click', () => vscode.postMessage({ type: 'editToggle' }));
saveBtn.addEventListener('click', () => vscode.postMessage({ type: 'save' }));

function showSearch(on: boolean): void {
  searchWrap.style.display = on ? 'flex' : 'none';
  if (on) {
    searchInput.focus();
    searchInput.select();
  }
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (editingLine >= 0) return; // row editor handles its own Esc
    if (searchWrap.style.display !== 'none') showSearch(false);
  }
});

// ---- virtual scroll ----
function relayout(): void {
  spacerH = spacerHeight(totalLines, ROW_H, SPACER_MAX);
  spacer.style.height = `${spacerH}px`;
  render();
}

let rafPending = false;
scroller.addEventListener('scroll', () => {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    render();
  });
});

function firstVisible(): number {
  return scrollToLine(scroller.scrollTop, totalLines, spacerH, ROW_H, scroller.clientHeight);
}

function topOffset(): number {
  return lineCache.get(firstVisible())?.offset ?? 0;
}

function render(): void {
  if (totalLines <= 0) {
    for (const [, r] of rowEls) r.root.remove();
    rowEls.clear();
    return;
  }
  const first = firstVisible();
  const visible = Math.ceil((scroller.clientHeight || 400) / ROW_H) + 1;
  const lo = Math.max(0, first - OVERSCAN);
  const hi = Math.min(totalLines, first + visible + OVERSCAN);

  for (const [line, r] of rowEls) {
    if (line < lo || line >= hi) {
      r.root.remove();
      rowEls.delete(line);
      if (editingLine === line) editingLine = -1;
    }
  }
  rowsEl.style.transform = `translateY(${(first / totalLines) * spacerH}px)`;

  let missing = false;
  for (let i = lo; i < hi; i++) {
    const entry = lineCache.get(i);
    if (!entry) missing = true;
    let r = rowEls.get(i);
    if (!r) {
      const root = document.createElement('div');
      root.className = 'row';
      const ln = document.createElement('span');
      ln.className = 'ln';
      const ct = document.createElement('span');
      ct.className = 'ct';
      root.append(ln, ct);
      rowsEl.appendChild(root);
      r = { root, ln, ct };
      rowEls.set(i, r);
      if (editMode) wireRowEdit(i, r);
    }
    r.root.style.top = `${(i - first) * ROW_H}px`;
    fillRow(i, r, entry);
  }
  if (missing) {
    const key = `${lo}:${hi}`;
    if (inflightKey !== key) {
      inflightKey = key;
      vscode.postMessage({ type: 'reqLines', firstLine: lo, count: hi - lo });
    }
  }
}

/** Row content — textContent only; untrusted data never touches innerHTML. */
function fillRow(i: number, r: { root: HTMLElement; ln: HTMLElement; ct: HTMLElement }, entry: LineEntry | undefined): void {
  r.ln.textContent = String(i + 1);
  if (!entry) {
    r.ct.textContent = '';
    r.root.classList.remove('has-hit');
    return;
  }
  r.root.classList.toggle('has-hit', lineHasHit(i, entry));

  // active row editor owns the DOM — don't clobber mid-edit
  if (editingLine === i && r.ct.isContentEditable) return;

  r.ct.textContent = '';
  const mark = pendingMark && pendingMark.line === i ? pendingMark : null;
  let text = entry.text;
  let suffix: string | null = null;
  if (entry.total > text.length) suffix = STR.moreFmt.replace('{n}', String(entry.total - text.length));
  else if (entry.total < 0 && text.length >= maxChars) suffix = '…';
  if (mark && mark.end > mark.start && mark.start <= text.length) {
    const s = Math.max(0, Math.min(mark.start, text.length));
    const e = Math.max(s, Math.min(mark.end, text.length));
    r.ct.appendChild(document.createTextNode(text.slice(0, s)));
    const m = document.createElement('mark');
    m.textContent = text.slice(s, e);
    r.ct.appendChild(m);
    r.ct.appendChild(document.createTextNode(text.slice(e)));
  } else {
    r.ct.textContent = text;
  }
  if (suffix) {
    const sfx = document.createElement('span');
    sfx.textContent = suffix;
    sfx.style.opacity = '0.7';
    r.ct.appendChild(sfx);
  }
}

function hitsLowerBound(offset: number): number {
  let lo = 0;
  let hi = hits.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (hits[mid].offset < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lineHasHit(i: number, entry: LineEntry): boolean {
  if (hits.length === 0) return false;
  const next = lineCache.get(i + 1)?.offset;
  const end = next !== undefined ? next : entry.offset + entry.text.length + 2;
  let k = hitsLowerBound(entry.offset);
  // step back one: a hit may start on the previous line yet still overlap
  if (k > 0) k--;
  while (k < hits.length && hits[k].offset < end) {
    if (hits[k].offset + hits[k].length > entry.offset) return true;
    k++;
  }
  return false;
}

// ---- line editing (edit mode only) ----
function wireRowEdit(i: number, r: { root: HTMLElement; ln: HTMLElement; ct: HTMLElement }): void {
  r.ct.addEventListener('click', () => {
    if (!editMode || editingLine === i) return;
    beginEdit(i, r.ct);
  });
}

function beginEdit(i: number, ct: HTMLElement): void {
  commitEdit();
  editingLine = i;
  ct.contentEditable = 'true';
  ct.focus();
  const sel = window.getSelection();
  if (sel) {
    sel.removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(ct);
    sel.addRange(range);
  }
  ct.addEventListener('keydown', editKeydown);
  ct.addEventListener('blur', editBlur);
}

function editKeydown(e: KeyboardEvent): void {
  const ct = e.currentTarget as HTMLElement;
  if (e.key === 'Enter') {
    e.preventDefault();
    const base = editingLine; // capture before commit clears it
    commitEdit();
    moveEdit(base, +1);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    cancelEdit();
  }
  e.stopPropagation(); // keep host keybindings out while editing
}

function editBlur(): void {
  // commit on click-away too — never silently lose an edit
  window.setTimeout(() => {
    if (editingLine >= 0) commitEdit();
  }, 0);
}

function commitEdit(): void {
  if (editingLine < 0) return;
  const r = rowEls.get(editingLine);
  const line = editingLine;
  editingLine = -1;
  if (!r) return;
  cleanupEditor(r.ct);
  vscode.postMessage({ type: 'editLine', line, newContent: r.ct.textContent ?? '' });
}

function cancelEdit(): void {
  if (editingLine < 0) return;
  const line = editingLine;
  const r = rowEls.get(line);
  editingLine = -1;
  if (!r) return;
  cleanupEditor(r.ct);
  const cached = lineCache.get(line);
  fillRow(line, r, cached); // restore original text
}

function cleanupEditor(ct: HTMLElement): void {
  ct.contentEditable = 'false';
  ct.removeEventListener('keydown', editKeydown);
  ct.removeEventListener('blur', editBlur);
}

function moveEdit(base: number, delta: number): void {
  const target = base + delta; // the edited line, not the viewport top
  const r = rowEls.get(target);
  if (r && editMode) beginEdit(target, r.ct);
}

// ---- status / toolbar state ----
function fmtSize(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} KB`;
  return `${n} B`;
}

function fmtInt(n: number): string {
  return n.toLocaleString('en-US');
}

function updateToolbar(): void {
  saveBtn.classList.toggle('dirty', dirtyFlag);
  editBtn.classList.toggle('on', editMode);
  const parts: string[] = [fmtSize(size), STR.linesFmt.replace('{n}', fmtInt(totalLines)), encoding.toUpperCase()];
  if (!scanDone) parts.push(STR.indexingFmt.replace('{p}', String(indexPct)));
  if (searchPct >= 0) parts.push(STR.searchingFmt.replace('{p}', String(searchPct)));
  if (editMode) {
    parts.push(STR.editing);
    if (dirtyFlag) parts.push(STR.unsaved);
  } else {
    parts.push(STR.readOnly);
  }
  statusEl.textContent = parts.join(' · ');
  if (hits.length === 0) {
    countLabel.textContent = hitsTruncated ? STR.noHits : '';
    if (!hitsTruncated) countLabel.textContent = '';
  } else {
    const i = curHit >= 0 ? curHit + 1 : 0;
    countLabel.textContent = STR.hitsOfFmt.replace('{i}', String(i)).replace('{n}', fmtInt(hits.length)) + (hitsTruncated ? '+' : '');
  }
}

function resetCache(): void {
  lineCache.clear();
  for (const [, r] of rowEls) r.root.remove();
  rowEls.clear();
  editingLine = -1;
}

// ---- host messages ----
window.addEventListener('message', (ev: MessageEvent) => {
  const m = ev.data as HostToWebviewMsg;
  switch (m.type) {
    case 'init':
      STR = m.strings;
      size = m.size;
      encoding = m.encoding;
      totalLines = m.totalLines;
      scanDone = m.scanDone;
      maxChars = m.maxLineDisplayChars;
      editMode = m.editMode;
      dirtyFlag = m.dirty;
      searchPct = -1;
      applyStrings();
      relayout();
      break;
    case 'config':
      maxChars = m.maxLineDisplayChars;
      resetCache();
      render();
      break;
    case 'lines': {
      inflightKey = '';
      totalLines = m.totalLines;
      scanDone = m.scanDone;
      for (let i = 0; i < m.lines.length; i++) {
        lineCache.set(m.firstLine + i, { text: m.lines[i], total: m.totals[i], offset: m.offsets[i] });
      }
      if (lineCache.size > CACHE_LIMIT) resetCache();
      render();
      updateToolbar();
      break;
    }
    case 'scanProgress':
      totalLines = m.totalLines;
      indexPct = m.totalBytes > 0 ? Math.floor((m.bytesDone / m.totalBytes) * 100) : 0;
      updateToolbar();
      relayout();
      break;
    case 'searchProgress':
      searchPct = m.totalBytes > 0 ? Math.floor((m.bytesDone / m.totalBytes) * 100) : 0;
      updateToolbar();
      break;
    case 'searchDone':
      hits = m.hits;
      hitsTruncated = m.truncated;
      curHit = -1;
      searchPct = -1;
      pendingMark = null;
      updateToolbar();
      render();
      break;
    case 'gotoOffset':
      curHit = m.index;
      pendingMark = { line: m.line, start: m.charStart, end: m.charEnd };
      scroller.scrollTop = lineToScroll(m.line, totalLines, spacerH, ROW_H, scroller.clientHeight);
      vscode.postMessage({ type: 'reqLinesAtOffset', offset: m.offset, count: 60 });
      updateToolbar();
      break;
    case 'gotoLine':
      scroller.scrollTop = lineToScroll(m.line, totalLines, spacerH, ROW_H, scroller.clientHeight);
      render();
      break;
    case 'editMode':
      editMode = m.enabled;
      if (editMode) {
        toolbar.appendChild(hintEl);
      } else {
        hintEl.remove();
        commitEdit();
      }
      updateToolbar();
      render();
      break;
    case 'dirty':
      dirtyFlag = m.dirty;
      updateToolbar();
      break;
    case 'lineUpdated': {
      const prev = lineCache.get(m.line);
      lineCache.set(m.line, { text: m.text, total: m.total, offset: prev?.offset ?? 0 });
      render();
      break;
    }
    case 'saveDone':
      if (m.ok) {
        dirtyFlag = false;
        searchPct = -1;
        statusEl.textContent = `${statusEl.textContent ?? ''} · ${STR.saved}`;
      } else {
        statusEl.textContent = m.error ?? '';
      }
      updateToolbar();
      break;
    case 'reload':
      size = m.size;
      encoding = m.encoding;
      totalLines = m.totalLines;
      scanDone = m.scanDone;
      pendingMark = null;
      curHit = -1;
      resetCache();
      relayout();
      break;
    case 'openSearch':
      showSearch(true);
      break;
    case 'doSearchNext':
      vscode.postMessage({ type: 'searchNext', fromOffset: topOffset() });
      break;
    case 'doSearchPrev':
      vscode.postMessage({ type: 'searchPrev', fromOffset: topOffset() });
      break;
  }
});

vscode.postMessage({ type: 'ready' });
