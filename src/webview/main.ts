/**
 * Big File Viewer webview.
 *
 * Virtual scrolling NEVER uses the native total height: Chromium clamps
 * scrollTop at ~33,554,428 px, so a 40M-line file must map lines
 * proportionally onto a capped spacer (scrollMath.ts, plan red line #6).
 *
 * All untrusted content (file lines, needles, totals) is rendered through
 * textContent / createElement only — never innerHTML (red line #5). Search
 * highlights are <mark> elements built the same way, and syntax tokens are
 * plain <span class="tok-*"> wrappers split at search-mark boundaries.
 *
 * Search / go-to-line / toasts live in self-drawn centered overlays (the host
 * toolbar only carries mode buttons, the encoding dropdown and the status).
 */
import {
  displayedLineBytes,
  lineToScroll,
  maxDisplayBytesFor,
  scrollToLine,
  seedWrapTops,
  shouldUseFullWrap,
  spacerHeight,
  topOfLine,
  visLinesOf,
  wrapLineToScroll,
  wrapScrollToLine,
  wrapSpacerHeight,
  wrapStateChanged,
  wrapStateOf,
} from './scrollMath.js';
import { formatFileSize } from './sizeFormat.js';
import { formatOffset, parseOffsetInput } from '../hexFormat.js';
import {
  DEFAULT_FONT_PX,
  accumulateWheel,
  clampFontPx,
  hexUnitRowHeight,
  nextFontPx,
  normalizeWheelDelta,
  unitRowHeight,
} from './zoom.js';
import type { Token } from './highlight.js';
import { highlightLine } from './highlight.js';
import {
  firstMissingRowRun,
  hasGroupGap,
  offsetWidthFor,
  parseBytesPerGroup,
  reanchorRow,
  releaseInflightRuns,
  rowOfByte,
  totalRowsFor,
  trackInflightRun,
} from '../binaryProtocol.js';
import type {
  BinaryRowJson,
  BinaryHostToWebviewMsg,
  BinarySearchExtras,
  BinaryTestActionMsg,
  BinaryTestResultMsg,
  BytesPerGroup,
  ProbeWebviewMsg,
  RowRun,
  WebviewProbeMsg,
} from '../binaryProtocol.js';
import { formatBinaryStatusSegments } from './statusText.js';
import type {
  WebviewStrings,
  HostToWebviewMsg,
  SearchMsg,
  SearchHitJson,
  EncodingOptionJson,
  EncodingSetting,
} from '../protocol.js';

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void };
declare const __BIGFILE_PROBE__: boolean;

const vscode = acquireVsCodeApi();

/**
 * Strings + the replace-dialog labels (T2) + the binary-mode labels (T5b).
 * protocol.ts is frozen, so the host ships those as extra properties on the
 * init strings object and the webview reads them through this local
 * intersection type.
 */
type WebviewStringsEx = WebviewStrings & {
  replace: string;
  replaceAll: string;
  replacePlaceholder: string;
  binaryLabel: string;
  hexSearchPlaceholder: string;
  gotoOffsetTitle: string;
  editHintBinary: string;
  noSelection: string;
  pasteEmpty: string;
  selectAllWarnBinary: string;
  rowsFmt: string;
  copyHex: string;
  copyText: string;
  size: string;
  offset: string;
  selection: string;
  bytes: string;
  row: string;
  hexBytes: string;
  gotoOffsetPlaceholder: string;
  copyContent: string;
  copyByteString: string;
  cut: string;
  paste: string;
};

const ROW_H = 18;
/** Overscan margin in pixels — converted to rows against the current row
 * height, so wrap mode's tall rows shrink the margin instead of overshooting. */
const OVERSCAN_PX = 300;
const SPACER_MAX = 1 << 20;
/** Cap on tracked wrap-layout lines (lineOffsets/rowTops): bounds memory no
 * matter how far a search hit or goto jumps ahead of the viewport. Lines
 * beyond the cap stay in the estimate segment — no worse than the old uniform
 * model — and refine if scrolling brings them back into a fetched window. */
const WRAP_TRACK_MAX = 2_000_000;
const CACHE_LIMIT = 8000;
/** Progressive-eviction hysteresis: evict above 3/4 of CACHE_LIMIT, stop at 1/2. */
const CACHE_EVICT_HI = Math.floor((CACHE_LIMIT * 3) / 4);
const CACHE_EVICT_LO = Math.floor(CACHE_LIMIT / 2);
const TOKEN_CACHE_LIMIT = 4000;
const TOAST_MS = 3000;

interface LineEntry {
  text: string;
  total: number; // full char count, -1 = unknown (line beyond fetch cap)
  offset: number; // original byte offset of the line start
}

interface Mark {
  line: number;
  start: number;
  end: number;
}

// English placeholders until the host init message lands (labels swap then).
let STR: WebviewStringsEx = {
  search: 'Search',
  replace: 'Replace',
  replaceAll: 'Replace All',
  replacePlaceholder: 'Replace with…',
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
  editTruncated: 'This line is display-truncated — editing it would drop the rest.',
  goto: 'Go to',
  gotoTitle: 'Go to line',
  go: 'Go',
  encoding: 'Encoding',
  auto: 'Auto',
  wrap: 'Wrap',
  selectAllWarn: 'Virtualized view: Ctrl+A selects rendered lines only',
  binaryLabel: 'HEX',
  hexSearchPlaceholder: 'Search text; check Hex bytes for DE AD…',
  gotoOffsetTitle: 'Go to offset',
  editHintBinary: 'Type hex digits (hex zone) or printable characters (ASCII zone) to overwrite bytes.',
  noSelection: 'No bytes selected',
  pasteEmpty: 'Clipboard is empty',
  selectAllWarnBinary: 'Virtualized view: Ctrl+A selects rendered bytes only',
  rowsFmt: '{n} rows',
  copyHex: 'Copy Hex',
  copyText: 'Copy Text',
  size: 'Size',
  offset: 'Offset',
  selection: 'Sel',
  bytes: 'bytes',
  row: 'Row',
  hexBytes: 'Hex bytes',
  gotoOffsetPlaceholder: '0x20 / 32 / 1KB',
  copyContent: 'Copy content',
  copyByteString: 'Copy byte string',
  cut: 'Cut',
  paste: 'Paste',
};

let totalLines = 0;
let scanDone = false;
let spacerH = ROW_H;
/** Visual row height: unitRowH normally, unitRowH * visual-lines in wrap mode. */
let rowH = ROW_H;
/** Explicit zoom in px; 0 = follow the theme's editor font size. */
let userFontPx = 0;
/** Height of one visual line at the current zoom — set by applyRowMetrics(). */
let unitRowH = ROW_H;
let wordWrap = false;
let wrapLines = 0; // 0 = auto (derived from viewport + maxChars)
let contentWidth = 0; // historical max horizontal content width (text mode)
/** Width currently written to #spacer/#rows (0 = 100%/unapplied). */
let contentWidthApplied = 0;
/** Horizontal position captured by resetContentWidth, restored after layout. */
let pendingScrollLeft: number | null = null;
let maxChars = 2000;
// ---- per-line wrap layout (wordWrap + auto wrapLines, virtual branch) ----
/** Byte offset of each tracked line start, -1 = unknown; fed by `lines` batches. */
let lineOffsets: number[] = [];
/** px top of each tracked line: rowTops[i] = Σ_{j<i} unitRowH × visLines_j.
 * The single source all three consumers read — spacer, scroll mapping, render. */
let rowTops: number[] = [];
/** Wrap column budget derived from the viewport (computeEffectiveChars). */
let effectiveChars = 0;
/** Running Σ visLines / count over lines with known bytes — the tail estimate. */
let visSum = 0;
let visCount = 0;
/** A metric change (zoom/resize/mode) moved real row heights: re-anchor next. */
let wrapLayoutChanged = false;
/** Natural-height full render (small files) instead of uniform virtual rows. */
let fullWrap = false;
let fullLinesReady = false;
let fullNextLine = 0;
let fullLoading = false;
let fullPendingTop: number | null = 0;
let size = 0;
let encoding = 'utf8';
let encodingSetting: EncodingSetting = 'auto';
let encodingOptionsList: EncodingOptionJson[] = [{ id: 'auto', label: 'Auto' }];
let tabSize = 4;
let syntaxHighlight = true;
let language = 'plain';
let editMode = false;
let dirtyFlag = false;
let hits: SearchHitJson[] = [];
let hitsTruncated = false;
let curHit = -1;
let searchPct = -1;
let indexPct = 0; // background line-index progress (shown until scanDone)
let pendingMark: Mark | null = null;
let editingLine = -1;
let inflightKey = '';
let searchNeedle = '';
let searchFinished = false;

// ---- binary (hex) mode state (T5b) ----
/** True when this panel renders fixed bytesPerRow hex rows instead of lines. */
let binaryMode = false;
let bytesPerRow = 16;
let bytesPerGroup: BytesPerGroup = 1;
/** Total hex rows (= totalLines in binary mode; the uniform grid drives both). */
let totalRows = 0;
/** Offset column width in hex digits (≥ 8). */
let offsetWidth = 8;
/** Selection model (hexfile convention): session-local anchor/focus bytes. */
let anchorByte = -1;
let focusByte = -1;
let dragging = false;
let cursor = { byte: 0, nibble: 0 };
/** Zone of the last pointer/keyboard focus — decides the Ctrl+C copy format. */
let lastZone: 'hex' | 'ascii' = 'hex';
/** Byte offsets covered by search hits (per-byte highlight). */
const hitSet = new Set<number>();
/** In-flight binary reqRows ranges (T9c): a missing run whose start is already
 * covered is not re-sent. Each rows reply releases only the entries it covers,
 * so concurrent requests (fast scroll/jump) cannot clear one another. */
let binaryInflight: RowRun[] = [];
/** Probe observability: last emitted reqRows range and total emitted count. */
let lastBinaryReqRows: RowRun | null = null;
let binaryReqRowsSent = 0;
/** Grid rowCache entries were fetched under; a bytesPerRow change makes old
 * entries count as missing until re-requested (T7 stale-grid guard). */
let binaryRowCacheBpr = 16;
/** Recompute the binary grid's horizontal width once after a layout change
 * (font/zoom/resize/bytesPerRow/bytesPerGroup) — never per scroll frame. */
let binaryWidthDirty = true;
/** Last formatted status key written to the bottom status bar; unchanged
 * renders skip rebuilding segments/spans entirely. */
let lastStatusText = '';
/** Count of handled reload messages (test probe synchronization only). */
let reloadCount = 0;
/** Last painted binary selection range (inclusive); -1/-1 = nothing painted. */
let paintedSelLo = -1;
let paintedSelHi = -1;
/** Pending coalesced selection flush (rAF) for pointer drags (T11c). */
let binarySelFlushFrame = 0;
let binarySelFlushDirty = false;
let binaryPointerId: number | null = null;
/** True only when setPointerCapture succeeded (synthetic test pointers throw). */
let binaryPointerCaptured = false;
/** Inset from the scroller client box bottom (px) used when clamping a drag
 * outside content: 0.5px keeps the bottom clamp strictly inside clientHeight
 * so the final partially clipped row is reachable without crossing the edge. */
const BINARY_EDGE_INSET_PX = 0.5;
/** Cached binary grid geometry for pointer hit-testing (T11c): scroller
 * client box + per-column cell x ranges in scroller content coordinates.
 * Refreshed only on layout changes so pointermove never reads layout. */
interface BinaryGridCellGeom {
  zone: 'hex' | 'ascii';
  col: number;
  left: number;
  right: number;
  center: number;
}
interface BinaryGridGeom {
  left: number;
  top: number;
  width: number;
  height: number;
  /** Sticky gutter visual width (px): x inside this pinned strip maps to the
   * row's first hex column instead of the occluded content under it. */
  gutterWidth: number;
  cells: readonly BinaryGridCellGeom[];
}
let binaryGridGeom: BinaryGridGeom | undefined;
let binaryGridGeomDirty = true;
/** Row-to-y mapping cached from the last renderBinary (`firstVisible()` +
 * `scrollToY(first)`), keyed by scrollTop. `binaryByteFromEvent` uses it so
 * pointer moves read no layout while the scroll mapping is current. */
interface BinaryRowMap {
  scrollTop: number;
  first: number;
  baseY: number;
  clientHeight: number;
}
let binaryRowMap: BinaryRowMap | undefined;
/** Test-only hook (T11c probe): reports each selection flush duration in ms
 * for frame-cost accounting. Undefined in normal operation. */
let binarySelFlushProbe: ((durationMs: number) => void) | undefined;

const lineCache = new Map<number, LineEntry>();
const tokenCache = new Map<number, { text: string; tokens: Token[] }>();
const rowEls = new Map<number, { root: HTMLElement; ln: HTMLElement; ct: HTMLElement }>();
/** Binary row data: fetched slices with pending edits already applied. */
const rowCache = new Map<number, BinaryRowJson>();

// ---- DOM skeleton (host HTML provides the placeholder divs) ----
const toolbar = document.getElementById('toolbar') as HTMLElement;
const scroller = document.getElementById('scroller') as HTMLElement;
const spacer = document.getElementById('spacer') as HTMLElement;
const rowsEl = document.getElementById('rows') as HTMLElement;
const statusBar = document.getElementById('status') as HTMLElement;
const dialogLayer = document.getElementById('dialogLayer') as HTMLElement;
const toastLayer = document.getElementById('toastLayer') as HTMLElement;

const searchInput = document.createElement('input');
searchInput.type = 'text';
const caseBtn = mkBtn('', 'secondary', true);
const prevBtn = mkBtn('▲', 'secondary');
const nextBtn = mkBtn('▼', 'secondary');
const countLabel = document.createElement('span');
countLabel.className = 'count';
const closeBtn = mkBtn('✕', 'secondary close');
const replaceInput = document.createElement('input');
replaceInput.type = 'text';
const replaceBtn = mkBtn('', 'secondary');
const replaceAllBtn = mkBtn('', 'secondary');
const replaceRow = document.createElement('div');
replaceRow.className = 'dlg-replace';
replaceRow.append(replaceInput, replaceBtn, replaceAllBtn);
const gotoInput = document.createElement('input');
gotoInput.type = 'text';
const goBtn = mkBtn('', 'secondary');
const hexBytesLabel = document.createElement('label');
hexBytesLabel.className = 'chk';
const hexBytesBox = document.createElement('input');
hexBytesBox.type = 'checkbox';
const hexBytesText = document.createElement('span');
hexBytesLabel.append(hexBytesBox, hexBytesText);

const searchBtn = mkBtn('', 'secondary');
const editBtn = mkBtn('', 'secondary');
const saveBtn = mkBtn('', 'secondary');
const copyHexBtn = mkBtn('', 'secondary');
const copyTextBtn = mkBtn('', 'secondary');
const wrapBtn = mkBtn('', 'secondary wrap', true);
const encodingLabel = document.createElement('span');
encodingLabel.className = 'enc-label';
const encodingSel = document.createElement('select');
encodingSel.className = 'encoding';
const statusEl = document.createElement('span');
statusEl.className = 'status';
const modeLabel = document.createElement('span');
modeLabel.className = 'mode';
const hintEl = document.createElement('span');
hintEl.className = 'status';
for (const el of [copyHexBtn, copyTextBtn, encodingLabel, modeLabel, hexBytesLabel]) {
  el.style.display = 'none';
}
toolbar.append(
  searchBtn,
  editBtn,
  saveBtn,
  copyHexBtn,
  copyTextBtn,
  wrapBtn,
  encodingLabel,
  encodingSel,
  statusEl,
  modeLabel,
);

function mkBtn(label: string, cls: string, toggle = false): HTMLButtonElement {
  const b = document.createElement('button');
  b.textContent = label;
  b.className = cls;
  if (toggle) b.dataset.on = '0';
  return b;
}

// ---- centered dialog (find / go to line) ----
const dialog = document.createElement('div');
dialog.className = 'dialog';
const dlgHead = document.createElement('div');
dlgHead.className = 'dlg-head';
const dlgTitle = document.createElement('span');
dlgTitle.className = 'dlg-title';
dlgHead.appendChild(dlgTitle);
const dlgBody = document.createElement('div');
dlgBody.className = 'dlg-body';
dlgBody.append(searchInput, caseBtn, hexBytesLabel, prevBtn, nextBtn, countLabel, gotoInput, goBtn, closeBtn, replaceRow);
dialog.append(dlgHead, dlgBody);
dialogLayer.appendChild(dialog);
makeDraggable(dlgHead, dialog);

let dialogMode: 'find' | 'goto' = 'find';

function openDialog(mode: 'find' | 'goto'): void {
  // Hex bytes resets when the dialog switches kind (find ↔ goto), matching
  // hexfile's fresh-dialog default; reopening the same kind keeps the choice.
  if (mode !== dialogMode) hexBytesBox.checked = false;
  dialogMode = mode;
  const isFind = mode === 'find';
  dlgTitle.textContent = isFind ? STR.search : binaryMode ? STR.gotoOffsetTitle : STR.gotoTitle;
  // Binary find has no case toggle (bytes compare exactly) and no replace row,
  // but gains the hexfile "Hex bytes" checkbox (T8a).
  const findVisible: HTMLElement[] = isFind
    ? binaryMode
      ? [searchInput, hexBytesLabel, prevBtn, nextBtn, countLabel]
      : [searchInput, caseBtn, prevBtn, nextBtn, countLabel, replaceRow]
    : [];
  for (const el of [searchInput, caseBtn, hexBytesLabel, prevBtn, nextBtn, countLabel, replaceRow]) {
    el.style.display = findVisible.includes(el) ? '' : 'none';
  }
  gotoInput.style.display = isFind ? 'none' : '';
  goBtn.style.display = isFind ? 'none' : '';
  centerDialog();
  dialogLayer.classList.add('open');
  if (isFind) {
    searchInput.focus();
    searchInput.select();
  } else {
    gotoInput.focus();
    gotoInput.select();
  }
}

function closeDialog(): void {
  dialogLayer.classList.remove('open');
  // hexfile rebuilds its dialog per open, so the checkbox starts unchecked
  // every time; mirror that default on our persistent dialog too.
  hexBytesBox.checked = false;
}

function centerDialog(): void {
  dialog.style.position = 'relative';
  dialog.style.left = '';
  dialog.style.top = '';
  dialog.style.transform = '';
  dialog.style.margin = '';
}

/** Pointer-drag any overlay element by its handle (left button only). */
function makeDraggable(handle: HTMLElement, box: HTMLElement): void {
  handle.addEventListener('pointerdown', (ev: PointerEvent) => {
    if (ev.button !== 0) return;
    const rect = box.getBoundingClientRect();
    box.style.position = 'fixed';
    box.style.left = `${rect.left}px`;
    box.style.top = `${rect.top}px`;
    box.style.transform = 'none';
    box.style.margin = '0';
    const startX = ev.clientX;
    const startY = ev.clientY;
    const left0 = rect.left;
    const top0 = rect.top;
    const move = (e: PointerEvent): void => {
      box.style.left = `${left0 + (e.clientX - startX)}px`;
      box.style.top = `${top0 + (e.clientY - startY)}px`;
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    ev.preventDefault();
  });
}

// ---- toast ----
function showToast(text: string, kind: 'info' | 'warn' | 'error' = 'info'): void {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  makeDraggable(el, el);
  toastLayer.appendChild(el);
  window.setTimeout(() => el.remove(), TOAST_MS);
}

function applyStrings(): void {
  searchInput.placeholder = binaryMode ? STR.hexSearchPlaceholder : STR.searchPlaceholder;
  replaceInput.placeholder = STR.replacePlaceholder;
  replaceBtn.textContent = STR.replace;
  replaceAllBtn.textContent = STR.replaceAll;
  caseBtn.textContent = STR.caseSensitive;
  nextBtn.textContent = STR.nextHit;
  prevBtn.textContent = STR.prevHit;
  closeBtn.textContent = STR.close;
  searchBtn.textContent = STR.search;
  editBtn.textContent = STR.edit;
  saveBtn.textContent = STR.save;
  copyHexBtn.textContent = STR.copyHex;
  copyTextBtn.textContent = STR.copyText;
  encodingLabel.textContent = STR.encoding;
  hexBytesText.textContent = STR.hexBytes;
  wrapBtn.textContent = STR.wrap;
  wrapBtn.style.display = binaryMode ? 'none' : ''; // hex rows never wrap
  goBtn.textContent = STR.go;
  gotoInput.placeholder = binaryMode ? STR.gotoOffsetPlaceholder : STR.gotoTitle;
  hintEl.textContent = binaryMode ? STR.editHintBinary : STR.editHint;
  renderEncoding();
  if (dialogLayer.classList.contains('open')) {
    dlgTitle.textContent = dialogMode === 'find' ? STR.search : binaryMode ? STR.gotoOffsetTitle : STR.gotoTitle;
  }
  updateToolbar();
}

// ---- toolbar wiring ----
let searchTimer = 0;
searchInput.addEventListener('input', () => {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => submitSearch(), 250);
});
searchInput.addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    window.clearTimeout(searchTimer);
    submitSearch();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeDialog();
  }
});

function submitSearch(): void {
  searchNeedle = searchInput.value;
  searchFinished = false;
  searchPct = -1;
  countLabel.textContent = '';
  // Binary mode marks the shared SearchMsg with the explicit hexMode flag
  // (BinarySearchExtras keeps the webview sender and host receiver in sync).
  const payload: SearchMsg & BinarySearchExtras = {
    type: 'search',
    needle: searchNeedle,
    caseSensitive: caseBtn.dataset.on === '1',
  };
  if (binaryMode) payload.hexMode = hexBytesBox.checked;
  vscode.postMessage(payload);
}

hexBytesBox.addEventListener('change', () => {
  if (searchInput.value) submitSearch();
});

caseBtn.addEventListener('click', () => {
  const on = caseBtn.dataset.on === '1';
  caseBtn.dataset.on = on ? '0' : '1';
  caseBtn.classList.toggle('on', !on);
  if (searchInput.value) submitSearch();
});
nextBtn.addEventListener('click', () => vscode.postMessage({ type: 'searchNext', fromOffset: topOffset() }));
prevBtn.addEventListener('click', () => vscode.postMessage({ type: 'searchPrev', fromOffset: topOffset() }));
closeBtn.addEventListener('click', () => closeDialog());

// ---- replace row (T2): replaces run in edit mode only (save requires it too) ----
function canReplace(): boolean {
  return editMode && searchFinished && hits.length > 0;
}

function updateReplaceUi(): void {
  const on = canReplace();
  replaceBtn.disabled = !on;
  replaceAllBtn.disabled = !on;
}

function submitReplaceOne(): void {
  if (!canReplace()) return;
  // No current hit yet → replace the first one; otherwise the marked hit.
  vscode.postMessage({ type: 'replaceOne', index: curHit >= 0 ? curHit : 0, replacement: replaceInput.value });
}

replaceBtn.addEventListener('click', () => submitReplaceOne());
replaceAllBtn.addEventListener('click', () => {
  if (canReplace()) vscode.postMessage({ type: 'replaceAll', replacement: replaceInput.value });
});
replaceInput.addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitReplaceOne();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeDialog();
  }
});
searchBtn.addEventListener('click', () => openDialog('find'));
editBtn.addEventListener('click', () => vscode.postMessage({ type: 'editToggle' }));
saveBtn.addEventListener('click', () => vscode.postMessage({ type: 'save' }));
copyHexBtn.addEventListener('click', () => vscode.postMessage({ type: 'copyRequest', format: 'hex' }));
copyTextBtn.addEventListener('click', () => vscode.postMessage({ type: 'copyRequest', format: 'text' }));
wrapBtn.addEventListener('click', () => vscode.postMessage({ type: 'setWordWrap', enabled: !wordWrap }));
encodingSel.addEventListener('change', () => {
  vscode.postMessage({ type: 'setEncoding', setting: encodingSel.value });
});

gotoInput.addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitGoto();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeDialog();
  }
});
goBtn.addEventListener('click', () => submitGoto());

function submitGoto(): void {
  const raw = gotoInput.value.trim();
  if (binaryMode) {
    // Binary mode jumps by byte offset: decimal, 0x-prefixed hex, K/M/G suffix.
    const off = parseOffsetInput(raw);
    if (off === null || off >= size) {
      showToast(`${STR.gotoOffsetTitle}: ${raw}`, 'warn');
      return;
    }
    anchorByte = off;
    focusByte = off;
    if (editMode) cursor = { byte: off, nibble: 0 };
    vscode.postMessage({ type: 'selectionChanged', anchor: anchorByte, focus: focusByte });
    vscode.postMessage({ type: 'gotoOffsetRequest', offset: off });
    closeDialog();
    return;
  }
  if (!/^\d+$/.test(raw)) {
    showToast(`${STR.gotoTitle}: ${raw}`, 'warn');
    return;
  }
  const line = parseInt(raw, 10);
  if (!Number.isFinite(line) || line < 1) {
    showToast(`${STR.gotoTitle}: ${raw}`, 'warn');
    return;
  }
  vscode.postMessage({ type: 'gotoLineRequest', line: line - 1 }); // 1-based input
  closeDialog();
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeContextMenu();
    if (editingLine >= 0) return; // row editor handles its own Esc
    if (dialogLayer.classList.contains('open')) closeDialog();
    return;
  }
  // Virtualized view: Ctrl+A can only ever select the rendered rows. Warn
  // instead of blocking — the selection is still the user's to make.
  if (editingLine < 0 && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
    const t = e.target as HTMLElement | null;
    // a text field (search / go-to) owns Ctrl+A; its selection is complete
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    showToast(binaryMode ? STR.selectAllWarnBinary : STR.selectAllWarn, 'warn');
    return;
  }
  if (binaryMode) handleBinaryKeydown(e);
});

// ---- binary keyboard (T5b) ----

/** Nibble/byte cursor movement (hexfile parity): in the hex zone Left/Right
 * step between high/low nibbles, in the ASCII zone they step bytes. */
function moveBinaryCursor(dir: 1 | -1, maxByte: number): void {
  if (lastZone === 'hex') {
    if (dir < 0) {
      if (cursor.nibble === 1) cursor = { byte: cursor.byte, nibble: 0 };
      else if (cursor.byte > 0) cursor = { byte: cursor.byte - 1, nibble: 1 };
    } else if (cursor.nibble === 0) {
      cursor = { byte: cursor.byte, nibble: 1 };
    } else if (cursor.byte < maxByte) {
      cursor = { byte: cursor.byte + 1, nibble: 0 };
    }
  } else {
    cursor = { byte: Math.max(0, Math.min(maxByte, cursor.byte + dir)), nibble: 0 };
  }
}

/**
 * Binary clipboard + editing keys. Ctrl+C always routes through the host
 * clipboard honoring the last-focused zone (hex → "DE AD", ascii → decoded
 * text); cut/paste are hard-gated on edit mode. Typing overwrites bytes in
 * edit mode (hex nibbles / printable ascii); arrows move the byte cursor.
 * Inputs, the dropdown and open dialogs own their keys first.
 */
function handleBinaryKeydown(e: KeyboardEvent): void {
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
  if (dialogLayer.classList.contains('open')) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') {
    e.preventDefault();
    // A coalesced drag selection can be one frame behind the pointer; flush it
    // before the host reads its selection snapshot for the copy.
    if (binarySelFlushDirty || binarySelFlushFrame !== 0) flushBinarySelection();
    vscode.postMessage({ type: 'copyRequest', format: lastZone === 'ascii' ? 'text' : 'hex' });
    return;
  }
  if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'x') {
    if (editMode) {
      e.preventDefault();
      if (binarySelFlushDirty || binarySelFlushFrame !== 0) flushBinarySelection();
      vscode.postMessage({ type: 'cutRequest' });
    }
    return;
  }
  if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'v') {
    if (editMode) {
      e.preventDefault();
      vscode.postMessage({ type: 'pasteRequest' });
    }
    return;
  }
  if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') {
    if (editMode) {
      e.preventDefault();
      vscode.postMessage({ type: 'undo' });
    }
    return;
  }
  if (mod || e.altKey || size <= 0) return;
  const maxByte = size - 1;
  if (editMode && lastZone === 'hex' && /^[0-9a-fA-F]$/.test(e.key)) {
    e.preventDefault();
    const cur = binaryCachedByte(cursor.byte);
    if (cur === undefined) return; // row not fetched yet; the request is in flight — retype
    const d = parseInt(e.key, 16);
    const nv = cursor.nibble === 0 ? (cur & 0x0f) | (d << 4) : (cur & 0xf0) | d;
    vscode.postMessage({ type: 'editByte', offset: cursor.byte, value: nv });
    applyLocalBinaryEdit(cursor.byte, nv);
    if (cursor.nibble === 0) cursor = { byte: cursor.byte, nibble: 1 };
    else if (cursor.byte < maxByte) cursor = { byte: cursor.byte + 1, nibble: 0 };
    render();
    return;
  }
  if (
    editMode &&
    lastZone === 'ascii' &&
    e.key.length === 1 &&
    e.key.charCodeAt(0) >= 0x20 &&
    e.key.charCodeAt(0) <= 0x7e
  ) {
    e.preventDefault();
    const v = e.key.charCodeAt(0);
    vscode.postMessage({ type: 'editByte', offset: cursor.byte, value: v });
    applyLocalBinaryEdit(cursor.byte, v);
    if (cursor.byte < maxByte) cursor = { byte: cursor.byte + 1, nibble: 0 };
    render();
    return;
  }
  if (editMode) {
    let handled = true;
    switch (e.key) {
      case 'ArrowLeft':
        moveBinaryCursor(-1, maxByte);
        break;
      case 'ArrowRight':
        moveBinaryCursor(1, maxByte);
        break;
      case 'ArrowUp':
        cursor = { byte: Math.max(0, cursor.byte - bytesPerRow), nibble: 0 };
        break;
      case 'ArrowDown':
        cursor = { byte: Math.min(maxByte, cursor.byte + bytesPerRow), nibble: 0 };
        break;
      case 'Home':
        cursor = { byte: cursor.byte - (cursor.byte % bytesPerRow), nibble: 0 };
        break;
      case 'End':
        cursor = {
          byte: Math.min(maxByte, cursor.byte - (cursor.byte % bytesPerRow) + bytesPerRow - 1),
          nibble: 0,
        };
        break;
      case 'Backspace': // overwrite mode: movement only, never changes length
        moveBinaryCursor(-1, maxByte);
        break;
      case 'Delete':
        moveBinaryCursor(1, maxByte);
        break;
      default:
        handled = false;
    }
    if (handled) {
      e.preventDefault(); // the byte cursor owns arrows/home/end/backspace/delete while editing
      anchorByte = cursor.byte;
      focusByte = cursor.byte;
      // Keyboard movement replaces the selection like a pointer click; keep
      // the host's hexSelection in sync or copy/cut/paste act on stale bytes.
      vscode.postMessage({ type: 'selectionChanged', anchor: anchorByte, focus: focusByte });
      ensureBinaryRowVisible(rowOfByte(cursor.byte, bytesPerRow));
      render();
    }
  }
}

// ---- encoding dropdown ----
function labelOf(id: EncodingSetting): string {
  const hit = encodingOptionsList.find((o) => o.id === id);
  return hit ? hit.label : id;
}

function renderEncoding(): void {
  encodingSel.textContent = '';
  for (const o of encodingOptionsList) {
    const opt = document.createElement('option');
    opt.value = o.id;
    opt.textContent = o.label;
    encodingSel.appendChild(opt);
  }
  encodingSel.value = encodingSetting;
  encodingSel.title = `${STR.encoding}: ${labelOf(encodingSetting)}`;
}

// ---- row metrics / horizontal scroll / word wrap ----
function measureCharWidth(): number {
  const m = document.createElement('span');
  m.style.cssText =
    'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;font:inherit;';
  m.textContent = 'M'.repeat(100);
  document.body.appendChild(m);
  const w = m.offsetWidth / 100;
  m.remove();
  return w > 0 ? w : 8;
}

/** Wrap column budget from the viewport. Wide CJK glyphs halve the effective
 * count; 0.75 keeps the budget honest while still fitting ASCII logs. */
function computeEffectiveChars(): number {
  const avail = Math.max(120, (scroller.clientWidth || 800) - 80);
  const charsPerLine = Math.max(10, Math.floor(avail / measureCharWidth()));
  return Math.max(8, Math.floor(charsPerLine * 0.75));
}

/**
 * CSS fallback row height only. Auto wrap sizing no longer lives here: each
 * wrap row carries its own inline height from the per-line prefix-sum layout
 * (rebuildWrapLayout / ingestWrapOffsets), so a short line never inherits the
 * file's longest line's box. --row-h still feeds the non-wrap grid and rows
 * before their inline height lands.
 */
function computeRowH(): number {
  if (!wordWrap) return unitRowH;
  // Manual wrapLines keeps the uniform budget: every row = wrapLines visual lines.
  if (wrapLines > 0) return unitRowH * Math.max(1, Math.min(100, wrapLines));
  return unitRowH;
}

// ---- per-line wrap layout (auto wrapLines, virtual branch) ----
function wrapPerLine(): boolean {
  return wordWrap && !fullWrap && wrapLines === 0;
}

/** Tail estimate: running average of known rows, seeded from the maxChars cap
 * until the first batch lands (the old uniform guess — refined, not frozen). */
function estVisFrom(sum: number, count: number): number {
  if (count > 0) return Math.max(1, Math.round(sum / count));
  return Math.max(1, visLinesOf(maxChars, effectiveChars));
}

function estVisLines(): number {
  return estVisFrom(visSum, visCount);
}

/** Row height of the estimated segment and unknown lines, in px. */
function estRowH(): number {
  return unitRowH * estVisLines();
}

/** Host pushLine slices to maxChars UTF-16 code units; the display-column
 * estimate caps at ≤2 columns per unit, bounded by the host 8 MB read cap. */
function maxDisplayBytes(): number {
  return maxDisplayBytesFor(maxChars);
}

/** Content bytes of line i from chained line-start offsets (-1 = unknown).
 * The file's final line measures against `size` instead of a next offset.
 * Bytes are capped at the conservative display-column budget so a giant
 * line's visual row height is bounded instead of hitting the 100-line ceiling. */
function lineBytesAt(i: number): number {
  const o = lineOffsets[i];
  if (o === undefined || o < 0) return -1;
  const next = lineOffsets[i + 1];
  if (next !== undefined && next >= 0 && next > o) {
    return displayedLineBytes(next - o, maxDisplayBytes());
  }
  if (i === totalLines - 1 && size > o) {
    return displayedLineBytes(size - o, maxDisplayBytes());
  }
  return -1;
}

/** Visual lines of line i: exact from its bytes, otherwise the tail estimate
 * (manual wrapLines never reaches here — wrapPerLine() gates the callers). */
function visLinesAt(i: number): number {
  const b = lineBytesAt(i);
  return b >= 0 ? visLinesOf(b, effectiveChars) : estVisLines();
}

/** Box height of line i in px (per-line in wrap, uniform grid otherwise). */
function rowBoxH(i: number): number {
  return wrapPerLine() ? unitRowH * visLinesAt(i) : rowH;
}

/** O(W) rebuild for metric changes (zoom / resize / mode switch): recompute
 * every visual-line count from the stored offsets, then the prefix sums. */
function rebuildWrapLayout(): void {
  effectiveChars = computeEffectiveChars();
  let sum = 0;
  let count = 0;
  let acc = 0;
  for (let i = 0; i < lineOffsets.length; i++) {
    rowTops[i] = acc;
    const b = lineBytesAt(i);
    const v = b >= 0 ? visLinesOf(b, effectiveChars) : estVisFrom(sum, count);
    acc += unitRowH * v;
    if (b >= 0) {
      sum += v;
      count++;
    }
  }
  visSum = sum;
  visCount = count;
}

/**
 * Incremental prefix update for a landed `lines` batch: store its offsets,
 * credit newly-known byte counts into the running sums, then rewrite the
 * shifted tops from the line above the batch onward. Sequential scrolling
 * only touches the just-landed window (the rewrite tail is the batch itself);
 * a refetch far behind pays one bounded pass, and the estimated tail beyond
 * the table shrinks or grows with the fresh average without any re-anchor.
 */
function ingestWrapOffsets(firstLine: number, offsets: number[]): void {
  const n = offsets.length;
  if (n <= 0 || !wrapPerLine() || firstLine >= WRAP_TRACK_MAX) return;
  const from = Math.max(0, firstLine - 1); // the line above gains its byte count
  const end = Math.min(firstLine + n, WRAP_TRACK_MAX);
  while (lineOffsets.length < end) lineOffsets.push(-1);
  // Byte-count deltas for the batch plus the line above it (its end offset is
  // this batch's first offset). Offsets already known are never regressed.
  for (let k = -1; k < n; k++) {
    const i = firstLine + k;
    if (i < from || i >= end) continue;
    const b0 = lineBytesAt(i);
    if (k >= 0) lineOffsets[i] = offsets[k];
    const b1 = lineBytesAt(i);
    const v0 = b0 >= 0 ? visLinesOf(b0, effectiveChars) : 0;
    const v1 = b1 >= 0 ? visLinesOf(b1, effectiveChars) : 0;
    if (v1 !== v0) {
      visSum += v1 - v0;
      if (b0 < 0 && b1 >= 0) visCount++;
      else if (b0 >= 0 && b1 < 0) visCount--;
    }
  }
  // Rewrite the shifted prefix tops; unknown lines use the fresh average. A
  // batch past the table (goto/search far ahead) seeds from the estimate
  // segment — seedWrapTops backfills [len, from) so no NaN/undefined hole.
  let acc = seedWrapTops(rowTops, from, estRowH());
  for (let i = from; i < lineOffsets.length; i++) {
    rowTops[i] = acc;
    const b = lineBytesAt(i);
    acc += unitRowH * (b >= 0 ? visLinesOf(b, effectiveChars) : estVisLines());
  }
}

/** Theme font size — only valid while userFontPx === 0 (an inline style shadows it). */
function themeFontPx(): number {
  const px = parseFloat(getComputedStyle(document.body).fontSize);
  return Number.isFinite(px) && px > 0 ? px : DEFAULT_FONT_PX;
}

/** Effective font size: the user's zoom, or the theme's editor font size. */
function currentFontPx(): number {
  return userFontPx > 0 ? userFontPx : themeFontPx();
}

/**
 * Single writer of the row metrics. --row-h is the virtual row box (multiplied
 * by visual lines in wrap mode); --unit-row-h is one visual line and drives
 * line-height. Keeping them separate stops wrap rows from spacing their own
 * wrapped lines by the multi-line row height.
 */
function applyRowMetrics(): void {
  const prevUnit = unitRowH;
  const prevEff = effectiveChars;
  const wasPerLine = wrapPerLine();
  // Column width depends on font metrics and the binary grid: mark it stale
  // here (resize/zoom/config/init all funnel through this writer).
  if (binaryMode) binaryWidthDirty = true;
  binaryGridGeomDirty = true;
  binaryGridGeom = undefined;
  binaryRowMap = undefined;
  // Binary rows live on their own 20/12 grid (fatal-item #6): the text 18/10
  // baseline never mixes into the hex layout.
  unitRowH = binaryMode ? hexUnitRowHeight(currentFontPx()) : unitRowHeight(currentFontPx());
  if (wrapPerLine()) {
    rebuildWrapLayout();
    // Flag re-anchoring only when a row's real height actually moved (zoom,
    // resize or the mode itself) — else the viewport already sits right.
    wrapLayoutChanged = unitRowH !== prevUnit || effectiveChars !== prevEff || !wasPerLine;
  } else {
    wrapLayoutChanged = false;
  }
  document.documentElement.style.setProperty('--unit-row-h', `${unitRowH}px`);
  rowH = computeRowH();
  document.documentElement.style.setProperty('--row-h', `${rowH}px`);
  document.body.classList.toggle('wrap', wordWrap);
}

/** Line → scrollTop, choosing the per-line wrap model or the uniform grid.
 * The wrap estimate segment rides on the same rowTops table as the render. */
function scrollToY(line: number, clientHeight?: number): number {
  if (wrapPerLine()) {
    return wrapLineToScroll(line, rowTops, estRowH(), totalLines, clientHeight ?? scroller.clientHeight, SPACER_MAX);
  }
  return lineToScroll(line, totalLines, spacerH, rowH, clientHeight ?? scroller.clientHeight);
}

/** scrollTop → first visible line, mirroring scrollToY. */
function lineAtY(y: number, clientHeight?: number): number {
  if (wrapPerLine()) {
    return wrapScrollToLine(y, rowTops, estRowH(), totalLines, clientHeight ?? scroller.clientHeight, SPACER_MAX);
  }
  return scrollToLine(y, totalLines, spacerH, rowH, clientHeight ?? scroller.clientHeight);
}

const FONT_PERSIST_MS = 400;
let fontPersistTimer = 0;

function cancelFontPersist(): void {
  window.clearTimeout(fontPersistTimer);
  fontPersistTimer = 0;
}

/** Wheel zoom is continuous: persist once the user stops, never per event. */
function scheduleFontPersist(): void {
  cancelFontPersist();
  fontPersistTimer = window.setTimeout(() => {
    vscode.postMessage({ type: 'setFontSize', size: userFontPx });
  }, FONT_PERSIST_MS);
}

/** Discrete zoom (keyboard step / reset) is final on arrival — no debounce. */
function persistFontNow(): void {
  cancelFontPersist();
  vscode.postMessage({ type: 'setFontSize', size: userFontPx });
}

interface FontAnchor {
  line: number;
  /** px from the top of `line` to the pointer. */
  offset: number;
  /** Pointer position inside the scroll container — kept fixed on screen. */
  cursorY: number;
}

/** Anchor under the pointer; undefined when the file is not indexed yet. */
function fontAnchorAt(clientY: number): FontAnchor | undefined {
  if (totalLines <= 0) return undefined;
  const rect = scroller.getBoundingClientRect();
  const cursorY = clientY - rect.top;
  const contentY = cursorY + scroller.scrollTop;
  const line = lineAtY(contentY);
  const offset = contentY - scrollToY(line);
  return { line, offset, cursorY };
}

/**
 * Apply a zoom level without losing the reader's place. Same order as the
 * resize handler (record → rebuild metrics → relayout → restore → paint):
 * a wheel zoom keeps the line under the cursor, a keyboard zoom keeps the top
 * line, and natural-flow wrap (fullWrap) can only preserve a scroll ratio.
 */
function applyFontSize(size: number, anchor?: FontAnchor): void {
  const prevUnit = unitRowH;
  const prevTop = scroller.scrollTop;
  const top = firstVisible();
  userFontPx = size > 0 ? clampFontPx(size) : 0;
  document.body.style.fontSize = userFontPx > 0 ? `${userFontPx}px` : '';
  applyRowMetrics();
  resetContentWidth();
  relayout();
  const rowScale = prevUnit > 0 ? unitRowH / prevUnit : 1;
  if (fullWrap) {
    restoreContentLeft();
    scroller.scrollTop = Math.round(prevTop * rowScale);
  } else if (anchor) {
    // The anchored offset was measured at the old unit row height; scale it
    // with the new row height so the same point inside the line stays under
    // the pointer.
    scroller.scrollTop = Math.max(0, scrollToY(anchor.line) + anchor.offset * rowScale - anchor.cursorY);
  } else {
    scroller.scrollTop = scrollToY(top);
  }
  render();
}

/** Reset the applied horizontal width for a fresh layout. The saved scrollLeft
 * is kept (pendingScrollLeft) and clamped/restored once the new width lands;
 * contentWidth itself is the historical maximum so a zoom/resize that only
 * measures currently rendered short rows cannot collapse the scroll range. */
function resetContentWidth(): void {
  if (pendingScrollLeft === null) pendingScrollLeft = scroller.scrollLeft;
  binaryWidthDirty = true;
  contentWidthApplied = 0;
  spacer.style.right = '0';
  spacer.style.width = '100%';
  rowsEl.style.right = '0';
  rowsEl.style.width = '100%';
}

/** Restore the horizontal position saved by resetContentWidth, clamped to the
 * now-laid-out scroll range. No-op when no reset is pending. */
function restoreContentLeft(): void {
  if (pendingScrollLeft === null) return;
  const saved = pendingScrollLeft;
  pendingScrollLeft = null;
  const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
  scroller.scrollLeft = Math.min(saved, maxLeft);
}

/** Grow (never shrink) the horizontal scroll range to the widest rendered
 * line, keeping historical maximum width across layouts. */
function applyContentWidth(): void {
  if (wordWrap) {
    resetContentWidth();
    restoreContentLeft();
    return;
  }
  let measured = 0;
  let measuredRows = 0;
  for (const [line, r] of rowEls) {
    // reload clears the line cache before the first frame: placeholder rows
    // carry no text yet, so measuring them would look like a 0-width layout
    // and consume pendingScrollLeft too early.
    if (!lineCache.has(line)) continue;
    measuredRows++;
    // scrollWidth == clientWidth means the current width already fits; only an
    // actual overflow earns the trailing padding (otherwise every render would
    // add 12px and the scrollbar would creep wider forever).
    const pad = r.ct.scrollWidth > r.ct.clientWidth ? 12 : 0;
    measured = Math.max(measured, r.ln.offsetWidth + r.ct.scrollWidth + pad);
  }
  if (measuredRows === 0) return; // keep pendingScrollLeft until content lands
  const target = Math.max(scroller.clientWidth, measured);
  if (target > contentWidth) contentWidth = target;
  if (contentWidth > 0 && contentWidthApplied !== contentWidth) {
    contentWidthApplied = contentWidth;
    spacer.style.right = 'auto';
    spacer.style.width = `${contentWidth}px`;
    rowsEl.style.right = 'auto';
    rowsEl.style.width = `${contentWidth}px`;
  }
  restoreContentLeft();
}

/**
 * One-shot horizontal width for the fixed-column binary grid (T9b). Every hex
 * row renders the same bytesPerRow slots, so one filled row is authoritative;
 * this runs only when a layout input changed (applyRowMetrics/resetContentWidth
 * on resize, zoom, bytesPerRow/bytesPerGroup/config), never on scroll frames.
 * Mirrors the text path's #spacer/#rows sizing so a grid wider than the
 * viewport keeps a working horizontal scrollbar.
 */
function applyBinaryContentWidth(): void {
  if (!binaryWidthDirty) return;
  let sample: { ln: HTMLElement; ct: HTMLElement } | undefined;
  for (const [, r] of rowEls) {
    if (r.ct.childElementCount > 0) {
      sample = r;
      break;
    }
  }
  if (!sample) return; // placeholders only so far — measure once rows land
  binaryWidthDirty = false;
  // A config hot-switch (bytesPerGroup/bytesPerRow) must keep the user's
  // horizontal position; zoom/font changes flow through resetContentWidth,
  // which parks the saved scrollLeft in pendingScrollLeft for us to restore.
  const savedLeft = pendingScrollLeft ?? scroller.scrollLeft;
  pendingScrollLeft = null;
  // Measure against a viewport-width grid so an old wider layout cannot leak
  // into scrollWidth (bytesPerRow 32→16 must shrink the scroll range too).
  // Narrowing the scroller here clamps scrollLeft to 0, so restore it below
  // within the freshly computed horizontal range.
  spacer.style.right = '0';
  spacer.style.width = '100%';
  rowsEl.style.right = '0';
  rowsEl.style.width = '100%';
  const pad = sample.ct.scrollWidth > sample.ct.clientWidth ? 12 : 0;
  const measured = sample.ln.offsetWidth + sample.ct.scrollWidth + pad;
  const target = Math.max(scroller.clientWidth, measured);
  contentWidth = target;
  contentWidthApplied = target > scroller.clientWidth ? target : 0;
  if (target > scroller.clientWidth) {
    spacer.style.right = 'auto';
    spacer.style.width = `${contentWidth}px`;
    rowsEl.style.right = 'auto';
    rowsEl.style.width = `${contentWidth}px`;
  }
  const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
  scroller.scrollLeft = Math.min(savedLeft, maxLeft);
}

// ---- natural-height wrap for small files ----
function updateFullWrapMode(): void {
  const next = shouldUseFullWrap(wordWrap, scanDone, totalLines, size);
  if (next !== fullWrap) {
    if (next) fullPendingTop = firstVisible();
    fullWrap = next;
    document.body.classList.toggle('fullwrap', fullWrap);
    resetCache();
    if (!fullWrap) {
      rowsEl.style.position = '';
      rowsEl.style.transform = '';
    }
  }
  if (fullWrap) {
    rowsEl.style.position = 'static';
    rowsEl.style.transform = 'none';
    spacer.style.height = '0px';
    if (!fullLinesReady) loadAllLines();
  }
}

function loadAllLines(): void {
  if (!fullWrap || fullLinesReady || fullLoading) return;
  if (fullNextLine >= totalLines) {
    fullLinesReady = true;
    renderFullWrap();
    return;
  }
  fullLoading = true;
  vscode.postMessage({
    type: 'reqLines',
    firstLine: fullNextLine,
    count: Math.min(500, totalLines - fullNextLine),
  });
}

function renderFullWrap(): void {
  if (!fullWrap || !fullLinesReady) return;
  const savedScrollTop = scroller.scrollTop;
  rowEls.clear();
  rowsEl.textContent = '';
  const frag = document.createDocumentFragment();
  for (let i = 0; i < totalLines; i++) {
    const entry = lineCache.get(i);
    if (!entry) continue;
    const root = document.createElement('div');
    root.className = 'row';
    const ln = document.createElement('span');
    ln.className = 'ln';
    const ct = document.createElement('span');
    ct.className = 'ct';
    root.append(ln, ct);
    const r = { root, ln, ct };
    fillRow(i, r, entry);
    wireRowEdit(i, r);
    rowEls.set(i, r);
    frag.appendChild(root);
  }
  rowsEl.appendChild(frag);
  rowsEl.style.position = 'static';
  rowsEl.style.transform = 'none';
  spacer.style.height = '0px';
  if (fullPendingTop !== null) {
    const r = rowEls.get(fullPendingTop);
    scroller.scrollTop = r ? r.root.offsetTop : 0;
    fullPendingTop = null;
  } else {
    scroller.scrollTop = savedScrollTop;
  }
  updateToolbar();
}

/**
 * searchDone / editMode toggle: refresh already-rendered rows in place (hit
 * highlight, editor wiring) instead of rebuilding the whole natural flow —
 * the incremental counterpart of the gotoOffset branch below. Only a mode
 * switch (virtual↔fullWrap) or a reload earns a full renderFullWrap() rebuild.
 */
function refreshFullWrapRows(): void {
  if (!fullWrap || !fullLinesReady) return;
  for (const [line, r] of rowEls) {
    wireRowEdit(line, r);
    fillRow(line, r, lineCache.get(line));
  }
}

function firstVisibleFull(): number {
  const top = scroller.scrollTop;
  const kids = rowsEl.children;
  if (kids.length === 0) return 0;
  let lo = 0;
  let hi = kids.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const el = kids[mid] as HTMLElement;
    if (el.offsetTop <= top) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function scrollToFullLine(line: number): void {
  const r = rowEls.get(line);
  if (r) scroller.scrollTop = r.root.offsetTop;
}

// ---- virtual scroll ----
function relayout(): void {
  if (fullWrap) {
    spacer.style.height = '0px';
    return;
  }
  // The wrap spacer reads the same rowTops table the renderer positions rows
  // with — estimate segment included — so scrollbar and rows never disagree.
  spacerH = wrapPerLine()
    ? wrapSpacerHeight(rowTops, estRowH(), totalLines, SPACER_MAX)
    : spacerHeight(totalLines, rowH, SPACER_MAX);
  spacer.style.height = `${spacerH}px`;
  render();
}

let rafPending = false;
scroller.addEventListener('scroll', () => {
  if (fullWrap) return; // natural flow: the browser already scrolled the rows
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    render();
  });
});

// Ctrl+wheel / trackpad pinch zooms the row font. preventDefault() must run
// for every ctrl-wheel event (otherwise Chromium page-zooms the whole webview),
// so the listener cannot be passive. The zoom is anchored at the line under
// the pointer.
let wheelAccum = 0;
scroller.addEventListener(
  'wheel',
  (e: WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey) return; // plain wheel keeps scrolling
    e.preventDefault();
    const delta = normalizeWheelDelta(e.deltaY, e.deltaMode, unitRowH, scroller.clientHeight);
    const r = accumulateWheel(wheelAccum, delta);
    wheelAccum = r.accum;
    if (r.step === 0) return; // below the touchpad-jitter threshold
    applyFontSize(nextFontPx(currentFontPx(), r.step), fullWrap ? undefined : fontAnchorAt(e.clientY));
    scheduleFontPersist();
  },
  { passive: false },
);

// A scrollable div only receives arrows / PageUp / PageDown / Home / End while
// focused; click-to-focus is what makes the viewer keyboard-scrollable.
scroller.addEventListener('mousedown', () => scroller.focus());

scroller.addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.key !== 'Home' && e.key !== 'End') return; // arrows/Page keys: native scroll
  if (binaryMode && editMode) return; // binary edit mode owns Home/End (row-start/end cursor)
  // fail-closed: the row editor owns the keyboard while editing, and a file
  // that is not indexed yet has no meaningful last line — leave both to the
  // browser instead of jumping into undefined territory.
  if (editingLine >= 0 || totalLines <= 0) return;
  e.preventDefault();
  const line = e.key === 'Home' ? 0 : totalLines - 1;
  if (fullWrap) {
    if (fullLinesReady) scrollToFullLine(line);
    return;
  }
  scroller.scrollTop = scrollToY(line);
  render();
});

window.addEventListener('resize', () => {
  const top = firstVisible();
  const prevRowH = rowH;
  applyRowMetrics();
  resetContentWidth();
  relayout();
  if (wrapLayoutChanged || rowH !== prevRowH) {
    scroller.scrollTop = scrollToY(top);
    render();
  }
  // fullWrap's relayout/render return before applyContentWidth, so the
  // pendingScrollLeft parked by resetContentWidth must be consumed here (else
  // it leaks into a later wrap-off restore).
  if (fullWrap) restoreContentLeft();
  wrapLayoutChanged = false;
});

function firstVisible(clientHeight?: number): number {
  if (fullWrap) return firstVisibleFull();
  return lineAtY(scroller.scrollTop, clientHeight);
}

/**
 * Render window [lo, hi): viewport plus the pixel overscan. The uniform grid
 * counts fixed-height rows; the wrap layout walks real row heights, so a
 * screen of tall rows never pulls in a screenful of short ones.
 */
function visibleRange(): { lo: number; hi: number } {
  const first = firstVisible();
  if (!wrapPerLine()) {
    const visible = Math.ceil((scroller.clientHeight || 400) / rowH) + 1;
    const os = overscanRows();
    return { lo: Math.max(0, first - os), hi: Math.min(totalLines, first + visible + os) };
  }
  const budget = (scroller.clientHeight || 400) + OVERSCAN_PX;
  let hi = first;
  let y = 0;
  while (hi < totalLines && y < budget) {
    y += rowBoxH(hi);
    hi++;
  }
  let lo = first;
  let back = 0;
  while (lo > 0 && back < OVERSCAN_PX) {
    lo--;
    back += rowBoxH(lo);
  }
  return { lo, hi };
}

function topOffset(): number {
  if (binaryMode) return rowCache.get(firstVisible())?.offset ?? 0;
  return lineCache.get(firstVisible())?.offset ?? 0;
}

/** Overscan margin in rows at the current visual row height (never below 1). */
function overscanRows(): number {
  return Math.max(1, Math.ceil(OVERSCAN_PX / rowH));
}

function render(): void {
  if (totalLines <= 0) {
    for (const [, r] of rowEls) r.root.remove();
    rowEls.clear();
    paintedSelLo = -1;
    paintedSelHi = -1;
    binaryRowMap = undefined;
    resetContentWidth();
    restoreContentLeft();
    updateStatus(); // keep the bottom bar truthful even for an empty view
    return;
  }
  if (fullWrap) {
    if (!fullLinesReady) loadAllLines();
    return;
  }
  if (binaryMode) {
    renderBinary();
    return;
  }
  const first = firstVisible();
  const { lo, hi } = visibleRange();

  for (const [line, r] of rowEls) {
    if (line < lo || line >= hi) {
      // Scrolling an active editor out of the viewport must commit, never
      // silently drop the edit (blur does not fire when the node is removed).
      if (editingLine === line) commitEdit();
      r.root.remove();
      rowEls.delete(line);
      if (editingLine === line) editingLine = -1;
    }
  }
  // Same source as the scroll mapping: the block's top is exactly where
  // scrollToY(first) puts the viewport (uniform grid included).
  rowsEl.style.transform = `translateY(${scrollToY(first)}px)`;

  let missing = false;
  const baseTop = wrapPerLine() ? topOfLine(first, rowTops, estRowH()) : 0;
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
      wireRowEdit(i, r);
    }
    if (wrapPerLine()) {
      // Per-line box from rowTops (relative to the viewport top row) — this is
      // what kills the short-line blank gaps of the uniform model.
      r.root.style.height = `${rowBoxH(i)}px`;
      r.root.style.top = `${topOfLine(i, rowTops, estRowH()) - baseTop}px`;
    } else {
      r.root.style.height = ''; // drop a stale per-line height after a mode switch
      r.root.style.top = `${(i - first) * rowH}px`;
    }
    fillRow(i, r, entry);
  }
  applyContentWidth();
  if (missing) {
    const key = `${lo}:${hi}`;
    if (inflightKey !== key) {
      inflightKey = key;
      vscode.postMessage({ type: 'reqLines', firstLine: lo, count: hi - lo });
    }
  }
}

// ---- binary (hex) mode rendering (T5b) ----

/**
 * Binary render: the uniform grid path with hex rows. Every row is exactly
 * bytesPerRow bytes at a constant hex row height, so firstVisible /
 * visibleRange / scrollToY stay on the uniform scroll mapping (no wrap prefix
 * sums here — text mode's wrap paths are untouched). Rows reuse the .row/.ln/
 * .ct skeleton: the sticky gutter shows the offset, .ct hosts the hex + ascii
 * cells; cell content is rebuilt per visible row (hexfile convention).
 */
function renderBinary(): void {
  const scrollTop = scroller.scrollTop;
  const clientH = scroller.clientHeight;
  const first = firstVisible(clientH);
  const baseY = scrollToY(first, clientH);
  binaryRowMap = { scrollTop, first, baseY, clientHeight: clientH };
  const { lo, hi } = visibleRange();
  for (const [line, r] of rowEls) {
    if (line < lo || line >= hi) {
      r.root.remove();
      rowEls.delete(line);
    }
  }
  // Same source as the scroll mapping: scrollToY(first) on the capped grid.
  rowsEl.style.transform = `translateY(${baseY}px)`;
  for (let i = lo; i < hi; i++) {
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
    }
    r.root.style.height = ''; // never inherit a stale per-line wrap height
    r.root.style.top = `${(i - first) * rowH}px`;
    fillBinaryRow(i, r);
  }
  applyBinaryContentWidth();
  if (binaryGridGeomDirty || !binaryGridGeom) refreshBinaryGridGeom();
  // Fetch only the first contiguous missing run (not the whole window): a
  // one-row scroll becomes a 1-row reqRows; disjoint gaps fill one run per
  // reply via the render the rows handler triggers. An in-flight request that
  // already covers the run's start is awaited instead of duplicated.
  const missingRun = firstMissingRowRun(lo, hi, hasBinaryRow);
  if (missingRun) sendBinaryRows(missingRun);
  // A full binary repaint (rows/scroll/reload) resets the painted baseline so
  // the next delta paint starts from what is actually in the DOM.
  const sel = binarySelectionRange();
  paintedSelLo = sel.lo;
  paintedSelHi = sel.hi;
  updateStatus();
}

/** Sends `reqRows` unless an in-flight request already covers its start, and
 * records the range so only the matching rows reply releases it (T9c). */
function sendBinaryRows(run: RowRun): void {
  const next = trackInflightRun(binaryInflight, run);
  if (!next) return;
  binaryInflight = next;
  lastBinaryReqRows = { firstRow: run.firstRow, count: run.count };
  binaryReqRowsSent++;
  vscode.postMessage({ type: 'reqRows', firstRow: run.firstRow, count: run.count });
}

/** A row counts as cached only when it belongs to the current grid; an entry
 * keyed under another bytesPerRow is stale data and must be refetched (T7). */
function hasBinaryRow(row: number): boolean {
  if (binaryRowCacheBpr !== bytesPerRow) return false;
  const entry = rowCache.get(row);
  return entry !== undefined && entry.offset === row * bytesPerRow;
}

function hex2(b: number): string {
  return b.toString(16).toUpperCase().padStart(2, '0');
}

function inBinarySelection(absByte: number): boolean {
  if (anchorByte < 0 || focusByte < 0) return false;
  return absByte >= Math.min(anchorByte, focusByte) && absByte <= Math.max(anchorByte, focusByte);
}

function binaryCellClass(absByte: number, isMod: boolean, zone: 'hex' | 'ascii'): string {
  let cls = zone === 'hex' ? 'cell' : 'acell';
  if (absByte >= 0) {
    if (inBinarySelection(absByte)) cls += ' sel';
    if (hitSet.has(absByte)) cls += ' hit';
  }
  if (isMod) cls += ' mod';
  // One cursor frame: the active nibble/byte lives in the last focused zone.
  if (editMode && absByte >= 0 && cursor.byte === absByte && zone === lastZone) cls += ' cur';
  return cls;
}

/**
 * One hex row: sticky gutter = hex offset, hex cells (2ch per byte, a wider
 * gap after every `bytesPerGroup` bytes), ascii cells (1ch per byte, one
 * decoded character per byte — continuation bytes stay blank). Placeholder
 * columns past a short tail row — and rows not fetched yet — pad with dimmed
 * empties so both columns stay aligned (hexfile rule). createElement/
 * textContent only.
 */
function fillBinaryRow(i: number, r: { root: HTMLElement; ln: HTMLElement; ct: HTMLElement }): void {
  const row = hasBinaryRow(i) ? rowCache.get(i) : undefined;
  const offset = i * bytesPerRow;
  r.ln.textContent = formatOffset(row ? row.offset : offset, offsetWidth);
  r.ct.textContent = '';
  if (!row) return;
  const hex = document.createElement('span');
  hex.className = 'hex';
  const ascii = document.createElement('span');
  ascii.className = 'ascii';
  for (let c = 0; c < bytesPerRow; c++) {
    const filled = c < row.bytes.length;
    const byteVal = filled ? row.bytes[c] : -1;
    const absByte = filled ? row.offset + c : -1;
    const isMod = filled && row.edited.includes(c);

    const cell = document.createElement('span');
    cell.className = filled ? binaryCellClass(absByte, isMod, 'hex') : 'cell empty';
    cell.textContent = filled ? hex2(byteVal) : '  ';
    if (filled) {
      cell.dataset.byte = String(absByte);
      cell.dataset.zone = 'hex';
    }
    if (hasGroupGap(c, bytesPerRow, bytesPerGroup)) cell.classList.add('gap');
    hex.appendChild(cell);

    const acell = document.createElement('span');
    acell.className = filled ? binaryCellClass(absByte, isMod, 'ascii') : 'acell empty';
    acell.textContent = filled ? row.text[c] : ' ';
    if (filled) {
      acell.dataset.byte = String(absByte);
      acell.dataset.zone = 'ascii';
    }
    ascii.appendChild(acell);
  }
  r.ct.append(hex, ascii);
}

/** Effective byte from the row cache (optimistic edits included); a missing
 * row triggers one fetch and returns undefined — the caller retries on the
 * re-render the rows reply triggers. */
function binaryCachedByte(absByte: number): number | undefined {
  const r = rowOfByte(absByte, bytesPerRow);
  const row = hasBinaryRow(r) ? rowCache.get(r) : undefined;
  if (!row) {
    sendBinaryRows({ firstRow: r, count: 1 });
    return undefined;
  }
  return row.bytes[absByte - row.offset];
}

/** Optimistic rowCache update: fast typing must not read the stale disk byte
 * before the host round-trip lands (hexfile convention). */
function applyLocalBinaryEdit(offset: number, value: number): void {
  const row = rowCache.get(rowOfByte(offset, bytesPerRow));
  if (!row) return;
  const c = offset - row.offset;
  if (c < 0 || c >= row.bytes.length) return;
  row.bytes[c] = value;
  if (!row.edited.includes(c)) row.edited.push(c);
  if (!dirtyFlag) {
    dirtyFlag = true;
    updateToolbar();
  }
}

/** Scroll a binary row into the viewport (cursor/keyboard navigation). */
function ensureBinaryRowVisible(r: number): void {
  const top = lineAtY(scroller.scrollTop);
  const visible = Math.max(1, Math.floor((scroller.clientHeight || 400) / rowH));
  if (r < top) scroller.scrollTop = scrollToY(r);
  else if (r >= top + visible) scroller.scrollTop = scrollToY(Math.max(0, r - visible + 1));
}

/** Drop cached binary rows overlapping [from, to]; render re-requests them. */
function invalidateBinaryRows(from: number, to: number): void {
  const lo = rowOfByte(from, bytesPerRow);
  const hi = rowOfByte(to, bytesPerRow);
  for (let r = lo; r <= hi; r++) rowCache.delete(r);
}

/** Size management for the binary row cache (same window rule as evictCache). */
function evictBinaryCache(): void {
  if (rowCache.size <= CACHE_EVICT_HI) return;
  const { lo, hi } = visibleRange();
  for (const key of rowCache.keys()) {
    if (rowCache.size <= CACHE_EVICT_LO) break;
    if (key >= lo && key < hi) continue;
    rowCache.delete(key);
  }
}

/** Inclusive painted-selection interval (-1/-1 when empty). */
function binarySelectionRange(): { lo: number; hi: number } {
  if (anchorByte < 0 || focusByte < 0) return { lo: -1, hi: -1 };
  return anchorByte <= focusByte ? { lo: anchorByte, hi: focusByte } : { lo: focusByte, hi: anchorByte };
}

function binarySelectionValid(lo: number, hi: number): boolean {
  return lo >= 0 && hi >= lo;
}

/**
 * Toggle `sel` only on rendered cells whose membership flipped between the
 * old and new inclusive byte ranges (T11c hot path: pointer moves never
 * rebuild rows). Unloaded rows repaint via binaryCellClass once data lands.
 */
function paintBinarySelection(oldLo: number, oldHi: number, newLo: number, newHi: number): void {
  const hadOld = binarySelectionValid(oldLo, oldHi);
  const hasNew = binarySelectionValid(newLo, newHi);
  if (!hadOld && !hasNew) return;
  for (const [line, r] of rowEls) {
    const rowStart = line * bytesPerRow;
    const rowEnd = rowStart + bytesPerRow - 1;
    const touchesOld = hadOld && oldHi >= rowStart && oldLo <= rowEnd;
    const touchesNew = hasNew && newHi >= rowStart && newLo <= rowEnd;
    if (!touchesOld && !touchesNew) continue;
    const spans = r.ct.children;
    for (let s = 0; s < spans.length; s++) {
      const cells = (spans[s] as HTMLElement).children;
      for (let c = 0; c < cells.length; c++) {
        const cell = cells[c] as HTMLElement;
        const raw = cell.dataset.byte;
        if (raw === undefined) continue;
        const b = Number(raw);
        if (!Number.isInteger(b)) continue;
        const was = hadOld && b >= oldLo && b <= oldHi;
        const now = hasNew && b >= newLo && b <= newHi;
        if (was !== now) cell.classList.toggle('sel', now);
      }
    }
  }
}

/** Flush the coalesced selection delta: at most one paint + one post per
 * animation frame, forced synchronously on pointerdown/pointerup/cancel. */
function flushBinarySelection(): void {
  const probeStart = __BIGFILE_PROBE__ && binarySelFlushProbe ? performance.now() : 0;
  if (binarySelFlushFrame) {
    cancelAnimationFrame(binarySelFlushFrame);
    binarySelFlushFrame = 0;
  }
  const next = binarySelectionRange();
  if (next.lo !== paintedSelLo || next.hi !== paintedSelHi) {
    paintBinarySelection(paintedSelLo, paintedSelHi, next.lo, next.hi);
    paintedSelLo = next.lo;
    paintedSelHi = next.hi;
  }
  if (binarySelFlushDirty) {
    binarySelFlushDirty = false;
    vscode.postMessage({ type: 'selectionChanged', anchor: anchorByte, focus: focusByte });
  }
  updateStatus();
  if (__BIGFILE_PROBE__ && binarySelFlushProbe) binarySelFlushProbe(performance.now() - probeStart);
}

function scheduleBinarySelectionFlush(): void {
  binarySelFlushDirty = true;
  if (binarySelFlushFrame) return;
  binarySelFlushFrame = requestAnimationFrame(() => {
    binarySelFlushFrame = 0;
    flushBinarySelection();
  });
}

/** End the pointer gesture: release capture, clear the drag flag and flush
 * any pending selection update before the next interaction can start. */
function stopBinaryDrag(): void {
  const wasDragging = dragging;
  dragging = false;
  const pid = binaryPointerId;
  const captured = binaryPointerCaptured;
  binaryPointerId = null;
  binaryPointerCaptured = false;
  if (pid !== null && captured && rowsEl.hasPointerCapture(pid)) rowsEl.releasePointerCapture(pid);
  if (wasDragging || binarySelFlushDirty || binarySelFlushFrame !== 0) {
    flushBinarySelection();
  }
}

/** Re-measure the hidden probe row + scroller client box for coordinate
 * hit-testing. Only called on layout changes (render when dirty / first use). */
function refreshBinaryGridGeom(): void {
  // Fail closed: drop any previous layout's geometry first so a failed refresh
  // (hidden webview, zero-size client box) can never leave stale dimensions.
  binaryGridGeom = undefined;
  binaryGridGeomDirty = true;
  if (!binaryMode || totalLines <= 0 || bytesPerRow <= 0) return;
  const probe = document.createElement('div');
  probe.className = 'row';
  probe.style.top = '0';
  probe.style.visibility = 'hidden';
  probe.style.pointerEvents = 'none';
  const ln = document.createElement('span');
  ln.className = 'ln';
  ln.textContent = formatOffset(0, offsetWidth);
  const ct = document.createElement('span');
  ct.className = 'ct';
  const hex = document.createElement('span');
  hex.className = 'hex';
  const ascii = document.createElement('span');
  ascii.className = 'ascii';
  for (let c = 0; c < bytesPerRow; c++) {
    const cell = document.createElement('span');
    cell.className = hasGroupGap(c, bytesPerRow, bytesPerGroup) ? 'cell gap' : 'cell';
    cell.textContent = '00';
    hex.appendChild(cell);
    const acell = document.createElement('span');
    acell.className = 'acell';
    acell.textContent = '0';
    ascii.appendChild(acell);
  }
  ct.append(hex, ascii);
  probe.append(ln, ct);
  rowsEl.appendChild(probe);
  try {
    const scRect = scroller.getBoundingClientRect();
    const clientW = scroller.clientWidth;
    const clientH = scroller.clientHeight;
    if (!(clientW > 0) || !(clientH > 0)) return; // hidden webview: retry next render
    const offset = -scRect.left + scroller.scrollLeft;
    const gutterWidth = ln.getBoundingClientRect().width;
    const cells: BinaryGridCellGeom[] = [];
    const collect = (span: HTMLElement, zone: 'hex' | 'ascii'): void => {
      const items = span.children;
      for (let col = 0; col < items.length; col++) {
        const r = items[col].getBoundingClientRect();
        const left = r.left + offset;
        const right = r.right + offset;
        cells.push({ zone, col, left, right, center: (left + right) / 2 });
      }
    };
    collect(hex, 'hex');
    collect(ascii, 'ascii');
    binaryGridGeom = {
      left: scRect.left,
      top: scRect.top,
      width: clientW,
      height: clientH,
      gutterWidth: gutterWidth > 0 ? gutterWidth : 0,
      cells,
    };
    binaryGridGeomDirty = false;
  } finally {
    probe.remove();
  }
}

// ---- binary selection (T5b/T11c): coordinate hit-testing in byte space ----

/** Move the rendered `.cur` frame to the edit cursor's active zone/byte
 * without calling render(): removes `.cur` from displayed cells and adds it
 * to the target visible cell, iterating only `rowEls`. Rows that are not
 * rendered yet pick the class up through binaryCellClass when their data lands. */
function syncBinaryCursorCell(): void {
  for (const [, r] of rowEls) {
    const spans = r.ct.children;
    for (let s = 0; s < spans.length; s++) {
      const cells = (spans[s] as HTMLElement).children;
      for (let c = 0; c < cells.length; c++) {
        const cell = cells[c] as HTMLElement;
        if (cell.classList.contains('cur')) cell.classList.remove('cur');
      }
    }
  }
  if (!editMode || cursor.byte < 0) return;
  const rowIdx = Math.floor(cursor.byte / bytesPerRow);
  const row = rowEls.get(rowIdx);
  if (!row) return;
  const zoneSpan = row.ct.children[lastZone === 'hex' ? 0 : 1] as HTMLElement | undefined;
  if (!zoneSpan) return;
  const col = cursor.byte - rowIdx * bytesPerRow;
  const cell = zoneSpan.children[col] as HTMLElement | undefined;
  if (cell && cell.dataset.byte !== undefined) cell.classList.add('cur');
}

/** Row mapping for `scrollTop`: reuse the mapping written by renderBinary.
 * A miss happens when scrollTop changed before the next render; then derive
 * from the same-source firstVisible/scrollToY functions using the last known
 * clientHeight (one layout read only when no render mapping exists) and cache
 * it, so the rest of the gesture reads no layout. */
function binaryVisibleRowMap(scrollTop: number): BinaryRowMap {
  const cached = binaryRowMap;
  if (cached && cached.scrollTop === scrollTop) return cached;
  const clientH = cached ? cached.clientHeight : scroller.clientHeight;
  const first = firstVisible(clientH);
  const map: BinaryRowMap = {
    scrollTop,
    first,
    baseY: scrollToY(first, clientH),
    clientHeight: clientH,
  };
  binaryRowMap = map;
  return map;
}

function binaryByteFromEvent(
  e: MouseEvent,
  allowNearest: boolean,
  clampOutside: boolean,
): { byte: number; zone: 'hex' | 'ascii' } | undefined {
  if (!binaryMode || totalLines <= 0 || size <= 0) return undefined;
  if (binaryGridGeomDirty || !binaryGridGeom) refreshBinaryGridGeom();
  const geom = binaryGridGeom;
  if (!geom || geom.cells.length === 0) return undefined;
  const relX = e.clientX - geom.left;
  const relY = e.clientY - geom.top;
  if (!clampOutside && (relX < 0 || relX > geom.width || relY < 0 || relY > geom.height)) {
    return undefined; // keep scrollbar / outside clicks native
  }
  const scrollTop = scroller.scrollTop;
  const rawContentY = scrollTop + relY;
  if (!clampOutside && rawContentY >= totalLines * rowH) {
    return undefined; // blank below the last row: no byte and no focus steal
  }
  const map = binaryVisibleRowMap(scrollTop);
  const maxRelY = Math.max(0, geom.height - BINARY_EDGE_INSET_PX);
  const clampedRelY = clampOutside ? Math.max(0, Math.min(maxRelY, relY)) : Math.max(0, relY);
  const rowAt = (rel: number): number => {
    const raw = map.first + Math.floor((scrollTop + rel - map.baseY) / rowH);
    return Math.max(0, Math.min(totalLines - 1, raw));
  };
  let row = rowAt(clampedRelY);
  if (clampOutside) {
    const topRow = rowAt(0);
    const bottomRow = rowAt(maxRelY);
    row = Math.max(topRow, Math.min(bottomRow, row));
  }
  const contentX = relX + scroller.scrollLeft;
  // Sticky gutter keeps the offset column pinned above scrolled content.
  // Pointer hits there map to the row's first hex column, never the occluded
  // cell under it; contextmenu only hits real cell x intervals (blank -> the
  // selection-only blank branch in the caller).
  if (relX >= 0 && relX < geom.gutterWidth) {
    if (!allowNearest) return undefined;
    return { byte: Math.min(size - 1, Math.max(0, row * bytesPerRow)), zone: 'hex' };
  }
  let hit: BinaryGridCellGeom | undefined;
  let nearest = geom.cells[0];
  let nearestDist = Infinity;
  for (const c of geom.cells) {
    if (contentX >= c.left && contentX <= c.right) {
      hit = c;
      break;
    }
    if (allowNearest) {
      const d = Math.abs(contentX - c.center);
      if (d < nearestDist) {
        nearestDist = d;
        nearest = c;
      }
    }
  }
  if (!hit) {
    if (!allowNearest) return undefined;
    hit = nearest;
  }
  const byte = Math.min(size - 1, Math.max(0, row * bytesPerRow + hit.col));
  return { byte, zone: hit.zone };
}

rowsEl.addEventListener('pointerdown', (e: PointerEvent) => {
  if (!binaryMode || e.button !== 0) return; // right/middle never moves the selection
  if (binaryPointerId !== null) return; // ignore secondary pointers mid-gesture
  const hit = binaryByteFromEvent(e, true, false);
  if (!hit) return;
  // Content hit (cells, gaps, ascii margin, gutter): own the gesture so the
  // browser does not start native text selection/drag.
  e.preventDefault();
  scroller.focus(); // preventDefault suppresses the compatibility mousedown focus
  binaryPointerId = e.pointerId;
  try {
    rowsEl.setPointerCapture(e.pointerId);
    binaryPointerCaptured = true;
  } catch (err) {
    // Synthetic events (tests) and stale pointer ids have no active pointer;
    // window listeners still deliver the gesture.
    const name = err instanceof DOMException ? err.name : '';
    if (name !== 'NotFoundError' && name !== 'InvalidPointerId' && name !== 'InvalidStateError') throw err;
  }
  lastZone = hit.zone;
  if (editMode) {
    cursor = { byte: hit.byte, nibble: 0 };
    syncBinaryCursorCell();
  }
  if (!e.shiftKey || anchorByte < 0) anchorByte = hit.byte;
  focusByte = hit.byte;
  dragging = true;
  binarySelFlushDirty = true;
  flushBinarySelection();
});

window.addEventListener('pointermove', (e: PointerEvent) => {
  if (!binaryMode || !dragging) return;
  if (binaryPointerId !== null && e.pointerId !== binaryPointerId) return;
  // Lost pointerup / released button: reset instead of letting a phantom
  // pointer drag keep moving the selection.
  if (e.buttons === 0) {
    stopBinaryDrag();
    return;
  }
  const hit = binaryByteFromEvent(e, true, true);
  if (!hit || hit.byte === focusByte) return;
  focusByte = hit.byte;
  lastZone = hit.zone;
  scheduleBinarySelectionFlush();
});

window.addEventListener('pointerup', (e: PointerEvent) => {
  if (!binaryMode) return;
  if (binaryPointerId !== null && e.pointerId !== binaryPointerId) return;
  if (dragging || binarySelFlushDirty || binarySelFlushFrame !== 0) stopBinaryDrag();
});

window.addEventListener('pointercancel', (e: PointerEvent) => {
  if (!binaryMode) return;
  if (binaryPointerId !== null && e.pointerId !== binaryPointerId) return;
  stopBinaryDrag();
});

window.addEventListener('blur', () => {
  if (binaryMode) stopBinaryDrag();
});

rowsEl.addEventListener('lostpointercapture', (e: PointerEvent) => {
  if (!binaryMode || !dragging) return;
  if (binaryPointerId !== null && e.pointerId !== binaryPointerId) return;
  stopBinaryDrag();
});

// ---- binary context menu (T8b): hexfile parity mapped via data-byte/data-zone ----

let ctxMenu: HTMLDivElement | undefined;

function closeContextMenu(): void {
  if (ctxMenu !== undefined) ctxMenu.style.display = 'none';
}

function ensureContextMenu(): HTMLDivElement {
  if (ctxMenu !== undefined) return ctxMenu;
  const el = document.createElement('div');
  el.id = 'ctxmenu';
  document.body.appendChild(el);
  ctxMenu = el;
  return el;
}

function openContextMenu(x: number, y: number): void {
  const menu = ensureContextMenu();
  menu.textContent = '';
  const addItem = (text: string, action: () => void): void => {
    const item = document.createElement('div');
    item.className = 'mi';
    item.textContent = text;
    item.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeContextMenu();
      action();
    });
    menu.appendChild(item);
  };
  // Copy entries are always present; cut/paste exist only in edit mode.
  addItem(STR.copyContent, () => vscode.postMessage({ type: 'copyRequest', format: 'text' }));
  addItem(STR.copyByteString, () => vscode.postMessage({ type: 'copyRequest', format: 'hex' }));
  if (editMode) {
    addItem(STR.cut, () => vscode.postMessage({ type: 'cutRequest' }));
    addItem(STR.paste, () => vscode.postMessage({ type: 'pasteRequest' }));
  }
  menu.style.display = 'block';
  // Measure after display, then clamp so the menu never leaves the viewport.
  const w = menu.offsetWidth || 160;
  const h = menu.offsetHeight || 96;
  menu.style.left = `${Math.max(0, Math.min(x, window.innerWidth - w - 4))}px`;
  menu.style.top = `${Math.max(0, Math.min(y, window.innerHeight - h - 4))}px`;
}

scroller.addEventListener('contextmenu', (e: MouseEvent) => {
  if (!binaryMode) return; // text mode keeps the native menu
  if (dragging) stopBinaryDrag();
  e.preventDefault(); // never the native menu — ours is drawn in the webview
  if (size <= 0) return;
  const hit = binaryByteFromEvent(e, false, false);
  if (!hit) {
    // Empty area: only offer the menu when there is a selection to act on.
    if (anchorByte >= 0 && focusByte >= 0) openContextMenu(e.clientX, e.clientY);
    return;
  }
  lastZone = hit.zone;
  if (!inBinarySelection(hit.byte)) {
    // Right-click outside the selection collapses it to the clicked byte;
    // inside the selection it is preserved (copy acts on the whole selection).
    anchorByte = hit.byte;
    focusByte = hit.byte;
    if (editMode) {
      cursor = { byte: hit.byte, nibble: 0 };
      syncBinaryCursorCell();
    }
    vscode.postMessage({ type: 'selectionChanged', anchor: anchorByte, focus: focusByte });
    render();
  } else if (editMode) {
    // Inside the selection only lastZone changes; move the single .cur frame to
    // the newly active zone without collapsing the preserved selection.
    syncBinaryCursorCell();
  }
  openContextMenu(e.clientX, e.clientY);
});

// Click outside the menu or a scroll closes the menu.
document.addEventListener(
  'pointerdown',
  (e) => {
    if (ctxMenu === undefined || ctxMenu.style.display === 'none') return;
    const t = e.target as Node | null;
    if (t !== null && ctxMenu.contains(t)) return;
    closeContextMenu();
  },
  true,
);
scroller.addEventListener('scroll', closeContextMenu);

// ---- syntax tokens ----
function tokensFor(line: number, text: string): Token[] | null {
  if (!syntaxHighlight || language === 'plain') return null;
  const cached = tokenCache.get(line);
  if (cached && cached.text === text) return cached.tokens;
  const tokens = highlightLine(text, language);
  tokenCache.set(line, { text, tokens });
  if (tokenCache.size > TOKEN_CACHE_LIMIT) tokenCache.clear();
  return tokens;
}

function resetTokenCache(): void {
  tokenCache.clear();
}

/** Row content — createElement/textContent only; untrusted data never hits innerHTML. */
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

  const mark = pendingMark && pendingMark.line === i ? pendingMark : null;
  const text = entry.text;
  let suffix: string | null = null;
  if (entry.total > text.length) suffix = STR.moreFmt.replace('{n}', String(entry.total - text.length));
  else if (entry.total < 0 && text.length >= maxChars) suffix = '…';

  const tokens = tokensFor(i, text);
  if (tokens && tokens.length > 0) renderRichText(r.ct, text, tokens, mark);
  else renderPlainText(r.ct, text, mark);

  if (suffix) {
    const sfx = document.createElement('span');
    sfx.textContent = suffix;
    sfx.style.opacity = '0.7';
    r.ct.appendChild(sfx);
  }
}

function renderPlainText(ct: HTMLElement, text: string, mark: Mark | null): void {
  ct.textContent = '';
  if (mark && mark.end > mark.start && mark.start <= text.length) {
    const s = Math.max(0, Math.min(mark.start, text.length));
    const e = Math.max(s, Math.min(mark.end, text.length));
    ct.appendChild(document.createTextNode(text.slice(0, s)));
    const m = document.createElement('mark');
    m.textContent = text.slice(s, e);
    ct.appendChild(m);
    ct.appendChild(document.createTextNode(text.slice(e)));
  } else {
    ct.textContent = text;
  }
}

/** Emits token spans split at search-mark boundaries (one pass, no overlap). */
function renderRichText(ct: HTMLElement, text: string, tokens: Token[], mark: Mark | null): void {
  ct.textContent = '';
  let mStart = -1;
  let mEnd = -1;
  if (mark && mark.end > mark.start) {
    mStart = Math.max(0, Math.min(mark.start, text.length));
    mEnd = Math.max(mStart, Math.min(mark.end, text.length));
  }
  const cuts: number[] = [0, text.length];
  for (const t of tokens) {
    if (t.start > 0 && t.start < text.length) cuts.push(t.start);
    if (t.end > 0 && t.end < text.length) cuts.push(t.end);
  }
  if (mStart >= 0) cuts.push(mStart, mEnd);
  const bounds = [...new Set(cuts)].sort((a, b) => a - b);
  let ti = 0;
  for (let k = 0; k + 1 < bounds.length; k++) {
    const s = bounds[k];
    const e = bounds[k + 1];
    if (e <= s) continue;
    while (ti < tokens.length && tokens[ti].end <= s) ti++;
    const cls = ti < tokens.length && tokens[ti].start <= s && tokens[ti].end >= e ? tokens[ti].cls : null;
    const slice = text.slice(s, e);
    if (cls === null) ct.appendChild(document.createTextNode(slice));
    else {
      const sp = document.createElement('span');
      sp.className = cls;
      sp.textContent = slice;
      ct.appendChild(sp);
    }
  }
  // mark overlay: wrap the exact range by rebuilding it as <mark> segments
  if (mStart >= 0 && mEnd > mStart) wrapRangeInMark(ct, mStart, mEnd);
}

/**
 * Re-wraps [start, end) of an already tokenized cell in <mark> elements,
 * preserving the token spans that intersect the range. Runs only for the one
 * row that carries the active search hit.
 */
function wrapRangeInMark(ct: HTMLElement, start: number, end: number): void {
  const kids = Array.from(ct.childNodes);
  const frag = document.createDocumentFragment();
  let pos = 0;
  for (const node of kids) {
    const len = (node.textContent ?? '').length;
    const nodeStart = pos;
    const nodeEnd = pos + len;
    pos = nodeEnd;
    if (len === 0) continue;
    if (nodeEnd <= start || nodeStart >= end) {
      frag.appendChild(node);
      continue;
    }
    const inside = Math.max(start, nodeStart) - nodeStart;
    const insideEnd = Math.min(end, nodeEnd) - nodeStart;
    const content = node.textContent ?? '';
    if (inside > 0) frag.appendChild(document.createTextNode(content.slice(0, inside)));
    const m = document.createElement('mark');
    const mid = content.slice(inside, insideEnd);
    if (node.nodeType === Node.ELEMENT_NODE) {
      const sp = (node as HTMLElement).cloneNode(false) as HTMLElement;
      sp.textContent = mid;
      m.appendChild(sp);
    } else {
      m.appendChild(document.createTextNode(mid));
    }
    frag.appendChild(m);
    if (insideEnd < len) frag.appendChild(document.createTextNode(content.slice(insideEnd)));
  }
  ct.textContent = '';
  ct.appendChild(frag);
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
// Rows are wired once per element (WeakSet guard): every creation/refresh path
// calls this unconditionally and re-runs stay free of stacked click listeners.
const editWired = new WeakSet<HTMLElement>();

function wireRowEdit(i: number, r: { root: HTMLElement; ln: HTMLElement; ct: HTMLElement }): void {
  if (editWired.has(r.ct)) return;
  editWired.add(r.ct);
  r.ct.addEventListener('click', () => {
    if (!editMode || editingLine === i) return;
    beginEdit(i, r.ct);
  });
}

function beginEdit(i: number, ct: HTMLElement): void {
  commitEdit();
  const entry = lineCache.get(i);
  if (!entry) return;
  // Never write back a display-truncated line: entry.text is only the visible
  // slice and committing it would delete the rest of the real line.
  if (entry.total < 0 || entry.total > entry.text.length) {
    showToast(STR.editTruncated, 'warn');
    return;
  }
  // Strip token spans and the "…(+n more)" truncation suffix: the editor must
  // hold the raw line text, and the commit reads textContent back verbatim.
  ct.textContent = entry.text;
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
  fillRow(line, r, cached); // restore original text (tokens included)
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
function fmtInt(n: number): string {
  return n.toLocaleString('en-US');
}

function updateCount(): void {
  if (hits.length > 0) {
    const i = curHit >= 0 ? curHit + 1 : 0;
    countLabel.textContent = STR.hitsOfFmt.replace('{i}', String(i)).replace('{n}', fmtInt(hits.length)) + (hitsTruncated ? '+' : '');
  } else {
    countLabel.textContent = searchNeedle.length > 0 && searchFinished ? STR.noHits : '';
  }
  updateReplaceUi();
}

type SpanClass = 'k' | 'v' | 'off' | 'sel' | 'dirty';

interface SpanSegment {
  text: string;
  cls?: SpanClass;
}

/** Structured status text via textContent-assigned spans only (never innerHTML). */
function setSegmentText(el: HTMLElement, segments: readonly SpanSegment[]): void {
  el.textContent = '';
  for (const seg of segments) {
    if (!seg.cls) {
      el.appendChild(document.createTextNode(seg.text));
      continue;
    }
    const span = document.createElement('span');
    span.className = seg.cls;
    span.textContent = seg.text;
    el.appendChild(span);
  }
}

/** In-place segment patch: only nodes whose kind/class/text changed are
 * rewritten/replaced (T11c drag status updates touch only changed spans). */
function syncSegmentText(el: HTMLElement, segments: readonly SpanSegment[]): void {
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const existing = el.childNodes[i];
    if (seg.cls) {
      if (
        existing &&
        existing.nodeType === Node.ELEMENT_NODE &&
        (existing as HTMLElement).tagName === 'SPAN' &&
        (existing as HTMLElement).className === seg.cls
      ) {
        const span = existing as HTMLElement;
        if (span.textContent !== seg.text) span.textContent = seg.text;
        continue;
      }
      const span = document.createElement('span');
      span.className = seg.cls;
      span.textContent = seg.text;
      if (existing) el.replaceChild(span, existing);
      else el.appendChild(span);
    } else {
      if (existing && existing.nodeType === Node.TEXT_NODE) {
        if ((existing as Text).data !== seg.text) (existing as Text).data = seg.text;
        continue;
      }
      const node = document.createTextNode(seg.text);
      if (existing) el.replaceChild(node, existing);
      else el.appendChild(node);
    }
  }
  while (el.childNodes.length > segments.length) {
    const last = el.lastChild;
    if (!last) break;
    el.removeChild(last);
  }
}

const STATUS_CLASS: Record<'label' | 'value' | 'offset' | 'selection', 'k' | 'v' | 'off' | 'sel'> = {
  label: 'k',
  value: 'v',
  offset: 'off',
  selection: 'sel',
};

function updateStatus(): void {
  if (!binaryMode) {
    if (lastStatusText !== '') {
      lastStatusText = '';
      statusBar.textContent = '';
    }
    return;
  }
  const encOption = encodingOptionsList.find((o) => o.id === encodingSetting);
  const curByte = focusByte >= 0 ? focusByte : cursor.byte;
  const row =
    totalRows > 0 && size > 0
      ? Math.min(totalRows, Math.floor(Math.min(Math.max(0, curByte), size - 1) / bytesPerRow) + 1)
      : 0;
  // Hot path (renderBinary runs every scroll frame): compare the raw inputs
  // first so unchanged frames skip segment/string allocation and span rebuild.
  const key = [
    size,
    encoding,
    encodingSetting,
    encOption ? encOption.label : '',
    anchorByte,
    focusByte,
    cursor.byte,
    totalRows,
    row,
    STR.size,
    STR.encoding,
    STR.offset,
    STR.selection,
    STR.bytes,
    STR.row,
  ].join('\u0000');
  if (key === lastStatusText) return;
  lastStatusText = key;
  const statusSegments = formatBinaryStatusSegments(
    {
      size,
      encoding,
      encodingSetting,
      encodingLabel: encOption ? encOption.label : undefined,
      anchorByte,
      focusByte,
      cursorByte: cursor.byte,
      totalRows,
      row,
    },
    {
      size: STR.size,
      encoding: STR.encoding,
      offset: STR.offset,
      selection: STR.selection,
      bytes: STR.bytes,
      row: STR.row,
    },
  );
  syncSegmentText(
    statusBar,
    statusSegments.map((s) => (s.kind === 'plain' ? { text: s.text } : { text: s.text, cls: STATUS_CLASS[s.kind] })),
  );
}

function updateToolbar(): void {
  if (binaryMode) binaryGridGeomDirty = true;
  saveBtn.classList.toggle('dirty', dirtyFlag);
  editBtn.classList.toggle('on', editMode);
  if (!binaryMode) wrapBtn.classList.toggle('on', wordWrap);
  copyHexBtn.style.display = binaryMode ? '' : 'none';
  copyTextBtn.style.display = binaryMode ? '' : 'none';
  encodingLabel.style.display = binaryMode ? '' : 'none';
  modeLabel.style.display = binaryMode && editMode ? '' : 'none';
  statusEl.style.display = binaryMode ? 'none' : '';
  if (binaryMode && editMode) modeLabel.textContent = dirtyFlag ? `${STR.editing} · ${STR.unsaved}` : STR.editing;
  else modeLabel.textContent = '';
  modeLabel.classList.toggle('dirty', binaryMode && editMode && dirtyFlag);
  const base = binaryMode
    ? [
        STR.binaryLabel,
        formatFileSize(size),
        STR.rowsFmt.replace('{n}', fmtInt(totalRows)),
        labelOf(encoding as EncodingSetting),
      ]
    : [formatFileSize(size), STR.linesFmt.replace('{n}', fmtInt(totalLines)), labelOf(encoding as EncodingSetting)];
  const segments: SpanSegment[] = [];
  const add = (text: string, cls: SpanClass = 'v'): void => {
    if (segments.length > 0) segments.push({ text: ' · ' });
    segments.push({ text, cls });
  };
  for (const part of base) add(part, 'v');
  if (!binaryMode && !scanDone) add(STR.indexingFmt.replace('{p}', String(indexPct)), 'v');
  if (searchPct >= 0) add(STR.searchingFmt.replace('{p}', String(searchPct)), 'sel');
  if (editMode) {
    add(STR.editing, 'v');
    if (dirtyFlag) add(STR.unsaved, 'dirty');
  }
  setSegmentText(statusEl, segments);
  updateCount();
  updateStatus();
}

function resetCache(): void {
  // A config/reload that tears down the rows must not silently drop an edit.
  if (editingLine >= 0) commitEdit();
  // Natural-flow wrap rebuilds the whole DOM: keep the current top line.
  if (fullWrap && fullPendingTop === null) fullPendingTop = firstVisible();
  lineCache.clear();
  tokenCache.clear();
  rowCache.clear(); // binary rows re-fetch with pending edits overlaid
  for (const [, r] of rowEls) r.root.remove();
  rowEls.clear();
  editingLine = -1;
  fullLinesReady = false;
  fullNextLine = 0;
  fullLoading = false;
  // A reload/config clears the cache but the viewport key is unchanged; without
  // resetting it render() would think a request is still in flight and never
  // refetch the visible rows.
  inflightKey = '';
  binaryInflight = [];
  binaryRowCacheBpr = bytesPerRow;
  binaryWidthDirty = true;
}

/**
 * Size management for the line cache, run when a batch lands — never a whole
 * reset. resetCache() stays reserved for real teardowns (config/reload/mode
 * switch) that invalidate the data itself; this only trims size while keeping
 * the viewport ± overscan window, so a full cache can no longer blank the
 * rows on screen. Evicted lines are re-requested when scrolled back into view;
 * DOM row containers keep following the window via render() as before.
 */
function evictCache(): void {
  if (lineCache.size <= CACHE_EVICT_HI) return;
  const { lo, hi } = visibleRange();
  // Map iteration is insertion-ordered (≈ line order), so the oldest entries
  // leave first; entries inside the window are never touched.
  for (const key of lineCache.keys()) {
    if (lineCache.size <= CACHE_EVICT_LO) break;
    if (key >= lo && key < hi) continue;
    lineCache.delete(key);
    tokenCache.delete(key);
  }
}

function applyTabSize(n: number): void {
  const v = Number.isFinite(n) && n > 0 ? Math.floor(n) : 4;
  tabSize = v;
  document.documentElement.style.setProperty('--tab-size', String(v));
}

// ---- host messages ----
window.addEventListener('message', (ev: MessageEvent) => {
  const m = ev.data as HostToWebviewMsg | BinaryHostToWebviewMsg;
  switch (m.type) {
    case 'init': {
      stopBinaryDrag(); // reset any drag/coalesced flush state across mode switch/reload
      const ex = m as HostToWebviewMsg & {
        mode?: 'text' | 'binary';
        bytesPerRow?: number;
        bytesPerGroup?: number;
      };
      STR = m.strings as WebviewStringsEx;
      binaryMode = ex.mode === 'binary';
      document.body.classList.toggle('binary', binaryMode);
      bytesPerRow = ex.bytesPerRow && ex.bytesPerRow > 0 ? ex.bytesPerRow : 16;
      bytesPerGroup = parseBytesPerGroup(ex.bytesPerGroup);
      size = m.size;
      encoding = m.encoding;
      encodingSetting = m.encodingSetting;
      if (m.encodingOptions && m.encodingOptions.length > 0) encodingOptionsList = m.encodingOptions;
      applyTabSize(m.tabSize);
      syntaxHighlight = m.syntaxHighlight;
      language = m.language;
      wordWrap = binaryMode ? false : m.wordWrap === true;
      wrapLines = binaryMode ? 0 : (m.wrapLines ?? 0);
      totalLines = m.totalLines;
      scanDone = m.scanDone;
      maxChars = m.maxLineDisplayChars;
      editMode = m.editMode;
      dirtyFlag = m.dirty;
      searchPct = -1;
      if (binaryMode) {
        totalRows = totalRowsFor(size, bytesPerRow);
        totalLines = totalRows; // hex rows drive the uniform scroll grid
        offsetWidth = offsetWidthFor(size);
        anchorByte = -1;
        focusByte = -1;
        cursor = { byte: 0, nibble: 0 };
        lastZone = 'hex';
        binaryRowMap = undefined;
        rowCache.clear();
        binaryRowCacheBpr = bytesPerRow;
        binaryInflight = [];
        lastBinaryReqRows = null;
        binaryReqRowsSent = 0;
        hitSet.clear();
        hits = [];
        hitsTruncated = false;
        searchFinished = false;
        fullWrap = false;
      }
      resetTokenCache();
      applyStrings();
      applyRowMetrics();
      resetContentWidth();
      if (!binaryMode) updateFullWrapMode();
      relayout();
      applyFontSize(m.fontSize); // persisted zoom lands before the first paint
      break;
    }
    case 'fontSize':
      // Host-driven (keyboard zoom or another panel): authoritative, so drop a
      // pending wheel debounce instead of writing a stale size back.
      cancelFontPersist();
      applyFontSize(m.size);
      break;
    case 'fontSizeStep':
      // Relative step: only the webview knows the theme font size baseline.
      applyFontSize(nextFontPx(currentFontPx(), m.dir));
      persistFontNow();
      break;
    case 'config': {
      const ex = m as HostToWebviewMsg & { bytesPerRow?: number; bytesPerGroup?: number };
      document.body.classList.toggle('binary', binaryMode);
      const prevWrapState = wrapStateOf(wordWrap, wrapLines, fullWrap);
      let top = firstVisible(); // old rowH/spacerH — the line the user is looking at
      const oldBytesPerRow = bytesPerRow;
      const prevRowH = rowH;
      maxChars = m.maxLineDisplayChars;
      applyTabSize(m.tabSize);
      syntaxHighlight = m.syntaxHighlight;
      language = m.language;
      wordWrap = binaryMode ? false : m.wordWrap === true;
      wrapLines = binaryMode ? 0 : (m.wrapLines ?? 0);
      if (binaryMode) bytesPerGroup = parseBytesPerGroup(ex.bytesPerGroup);
      if (binaryMode && ex.bytesPerRow && ex.bytesPerRow > 0 && ex.bytesPerRow !== bytesPerRow) {
        // Re-grid every row: totalRows moves, so the row cache and the scroll
        // mapping both rebuild. Re-anchor on the same BYTE offset — the old
        // grid's row number means different bytes on the new grid (16→32
        // halves it), scrolling to the old index would jump ±2× a viewport.
        bytesPerRow = ex.bytesPerRow;
        totalRows = totalRowsFor(size, bytesPerRow);
        totalLines = totalRows;
        offsetWidth = offsetWidthFor(size);
        top = reanchorRow(top, oldBytesPerRow, bytesPerRow, totalRows);
      }
      applyRowMetrics();
      resetCache();
      applyStrings();
      if (binaryMode) {
        relayout();
        scroller.scrollTop = scrollToY(top);
        render();
        break;
      }
      updateFullWrapMode();
      const wrapChanged = wrapStateChanged(prevWrapState, wrapStateOf(wordWrap, wrapLines, fullWrap));
      if (wrapChanged) resetContentWidth();
      if (fullWrap) {
        // Natural flow re-anchors on the pre-toggle top line — but only while
        // rows exist or no anchor is already pending: an empty loading DOM
        // makes firstVisibleFull() return 0 and would clobber a queued anchor.
        if (rowsEl.children.length > 0 || fullPendingTop === null) fullPendingTop = top;
        restoreContentLeft();
        wrapLayoutChanged = false;
        break;
      }
      if (wrapChanged || wrapLayoutChanged || rowH !== prevRowH) {
        relayout();
        scroller.scrollTop = scrollToY(top);
        render();
      } else {
        render();
      }
      wrapLayoutChanged = false;
      break;
    }
    case 'lines': {
      if (binaryMode) break; // binary mode talks in `rows` batches only
      inflightKey = '';
      totalLines = m.totalLines;
      scanDone = m.scanDone;
      for (let i = 0; i < m.lines.length; i++) {
        lineCache.set(m.firstLine + i, { text: m.lines[i], total: m.totals[i], offset: m.offsets[i] });
      }
      // Feed the per-line wrap layout before any relayout/render so spacer,
      // scroll mapping and row tops all see the same refreshed prefix sums.
      ingestWrapOffsets(m.firstLine, m.offsets);
      if (fullWrap) {
        if (m.firstLine === fullNextLine) {
          fullLoading = false;
          fullNextLine = m.firstLine + m.lines.length;
        }
        if (fullNextLine < totalLines) loadAllLines();
        else {
          fullLinesReady = true;
          renderFullWrap();
        }
        updateToolbar();
        break;
      }
      if (lineCache.size > CACHE_EVICT_HI) evictCache();
      updateFullWrapMode();
      if (!fullWrap) {
        render();
        updateToolbar();
      }
      break;
    }
    case 'scanProgress':
      // Scan growth lands in the estimate segment: the spacer extends, the
      // materialized prefix never re-layouts — nothing re-anchors here, so
      // progressive discovery cannot jump the viewport.
      totalLines = m.totalLines;
      indexPct = m.totalBytes > 0 ? Math.floor((m.bytesDone / m.totalBytes) * 100) : 0;
      relayout();
      updateToolbar();
      break;
    case 'searchProgress':
      searchPct = m.totalBytes > 0 ? Math.floor((m.bytesDone / m.totalBytes) * 100) : 0;
      updateToolbar();
      break;
    case 'searchDone': {
      hits = m.hits;
      hitsTruncated = m.truncated;
      curHit = -1;
      searchPct = -1;
      searchFinished = true;
      if (binaryMode) {
        // Byte-domain highlight: every byte of every hit lights up. An
        // in-place save keeps file length — hit offsets stay valid across
        // reloads, so the set is only rebuilt here.
        hitSet.clear();
        for (const h of hits) {
          const end = Math.min(h.offset + h.length, size);
          for (let b = h.offset; b < end; b++) hitSet.add(b);
        }
        updateToolbar();
        render();
        break;
      }
      pendingMark = null;
      updateToolbar();
      if (fullWrap) refreshFullWrapRows();
      else render();
      break;
    }
    case 'rows': {
      if (m.bytesPerRow !== bytesPerRow) {
        // Stale batch: the grid changed while this read was in flight — its
        // offsets would key wrong rows under the new bpr and `has()` would
        // hide the gap forever. Drop it without touching the current grid's
        // in-flight entries; render() re-requests on the new grid.
        render();
        break;
      }
      binaryInflight = releaseInflightRuns(binaryInflight, m.firstRow, m.rows.length);
      totalRows = m.totalRows;
      totalLines = totalRows;
      size = m.size;
      offsetWidth = offsetWidthFor(size);
      scanDone = true;
      binaryRowCacheBpr = bytesPerRow;
      for (const row of m.rows) rowCache.set(rowOfByte(row.offset, bytesPerRow), row);
      evictBinaryCache();
      render(); // status/toolbar refresh via renderBinary/updateStatus caching
      break;
    }
    case 'selectionSet':
      // Host-initiated selection (paste): mirror it, cursor rides along.
      anchorByte = m.anchor;
      focusByte = m.focus;
      if (editMode) cursor = { byte: m.anchor, nibble: 0 };
      render();
      break;
    case 'bytesEdited':
      // Host-side bulk edit (cut/paste): drop the covered rows; render
      // re-requests them with the edits already overlaid.
      invalidateBinaryRows(m.from, m.to);
      render();
      break;
    case 'gotoOffset': {
      if (binaryMode) {
        curHit = m.index;
        pendingMark = null; // no decoded text marks in byte space
        scroller.scrollTop = scrollToY(m.line); // m.line is the hex row
        render();
        updateToolbar();
        break;
      }
      const oldLine = pendingMark?.line;
      curHit = m.index;
      pendingMark = { line: m.line, start: m.charStart, end: m.charEnd };
      if (fullWrap) {
        if (fullLinesReady) {
          if (oldLine !== undefined && oldLine !== m.line) {
            const r = rowEls.get(oldLine);
            if (r) fillRow(oldLine, r, lineCache.get(oldLine));
          }
          const r = rowEls.get(m.line);
          if (r) fillRow(m.line, r, lineCache.get(m.line));
          scrollToFullLine(m.line);
        }
        updateToolbar();
        break;
      }
      scroller.scrollTop = scrollToY(m.line);
      vscode.postMessage({ type: 'reqLinesAtOffset', offset: m.offset, count: 60 });
      updateToolbar();
      break;
    }
    case 'gotoLine':
      closeDialog();
      pendingMark = null;
      if (fullWrap) {
        if (fullLinesReady) scrollToFullLine(m.line);
        break;
      }
      scroller.scrollTop = scrollToY(m.line);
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
      if (fullWrap) refreshFullWrapRows();
      else render();
      break;
    case 'dirty':
      dirtyFlag = m.dirty;
      updateToolbar();
      break;
    case 'lineUpdated': {
      const prev = lineCache.get(m.line);
      lineCache.set(m.line, { text: m.text, total: m.total, offset: prev?.offset ?? 0 });
      tokenCache.delete(m.line);
      // Variable-length host edit (replace / line edit): every later byte
      // offset moved by byteDelta. Shift the wrap table so spans (and row
      // heights) stay true, then recompute the shifted prefix from the edited
      // line down — the line's own start offset is unchanged by definition.
      let relaidOut = false;
      const ex = m as typeof m & { byteDelta?: number };
      if (wrapPerLine() && typeof ex.byteDelta === 'number' && ex.byteDelta !== 0 && lineOffsets[m.line] >= 0) {
        for (let i = m.line + 1; i < lineOffsets.length; i++) {
          if (lineOffsets[i] >= 0) lineOffsets[i] += ex.byteDelta;
        }
        let acc = m.line > 0 ? rowTops[m.line - 1] : 0;
        for (let i = m.line; i < rowTops.length; i++) {
          rowTops[i] = acc;
          const b = lineBytesAt(i);
          acc += unitRowH * (b >= 0 ? visLinesOf(b, effectiveChars) : estVisLines());
        }
        relayout(); // spacer + render ride the corrected heights
        relaidOut = true;
      }
      if (fullWrap) {
        const r = rowEls.get(m.line);
        if (r) fillRow(m.line, r, lineCache.get(m.line));
      } else if (!relaidOut) {
        render();
      }
      break;
    }
    case 'saveDone':
      if (m.ok) {
        dirtyFlag = false;
        searchPct = -1;
        showToast(STR.saved, 'info');
      } else {
        showToast(m.error ?? STR.save, 'error');
      }
      updateToolbar();
      break;
    case 'reload': {
      // Reloads (save/encoding/disk change) replace the file under the gesture:
      // end any drag, release capture and drop mappings tied to old bytes.
      stopBinaryDrag();
      binaryRowMap = undefined;
      const ex = m as HostToWebviewMsg & { bytesPerRow?: number; bytesPerGroup?: number };
      reloadCount++;
      document.body.classList.toggle('binary', binaryMode);
      const prevWrapState = wrapStateOf(wordWrap, wrapLines, fullWrap);
      const top = firstVisible();
      size = m.size;
      encoding = m.encoding;
      encodingSetting = m.encodingSetting;
      if (m.encodingOptions && m.encodingOptions.length > 0) encodingOptionsList = m.encodingOptions;
      applyTabSize(m.tabSize);
      syntaxHighlight = m.syntaxHighlight;
      language = m.language;
      wordWrap = binaryMode ? false : m.wordWrap === true;
      wrapLines = binaryMode ? 0 : (m.wrapLines ?? 0);
      scanDone = m.scanDone;
      if (binaryMode) {
        // Overwrite-only save keeps the file length, so row count, offsets and
        // the search hits all stay valid — only the bytes under them changed.
        if (ex.bytesPerGroup !== undefined) bytesPerGroup = parseBytesPerGroup(ex.bytesPerGroup);
        if (ex.bytesPerRow && ex.bytesPerRow > 0) bytesPerRow = ex.bytesPerRow;
        totalRows = totalRowsFor(size, bytesPerRow);
        totalLines = totalRows;
        offsetWidth = offsetWidthFor(size);
        binaryGridGeom = undefined;
        binaryGridGeomDirty = true;
        binaryInflight = [];
        lastBinaryReqRows = null;
        binaryReqRowsSent = 0;
      } else {
        totalLines = m.totalLines;
        pendingMark = null;
        curHit = -1;
        hits = [];
        hitsTruncated = false;
        searchFinished = false;
      }
      // The file changed on disk: the per-line wrap layout goes with the cache.
      lineOffsets = [];
      rowTops = [];
      visSum = 0;
      visCount = 0;
      applyRowMetrics();
      // A reload re-measures the current file: drop the historical maximum
      // width so a file truncated on disk cannot keep its old blank tail.
      contentWidth = 0;
      resetContentWidth();
      resetCache();
      applyStrings();
      if (binaryMode) {
        relayout();
        break;
      }
      updateFullWrapMode();
      const wrapChanged = wrapStateChanged(prevWrapState, wrapStateOf(wordWrap, wrapLines, fullWrap));
      if (fullWrap) {
        if (rowsEl.children.length > 0 || fullPendingTop === null) fullPendingTop = top;
        restoreContentLeft();
        loadAllLines();
      } else {
        relayout();
        if (wrapChanged) {
          scroller.scrollTop = scrollToY(top);
          render();
        }
      }
      break;
    }
    case 'toast':
      showToast(m.text, m.kind);
      break;
    case 'openSearch':
      openDialog('find');
      break;
    case 'openGoto':
      openDialog('goto');
      break;
    case 'doSearchNext':
      vscode.postMessage({ type: 'searchNext', fromOffset: topOffset() });
      break;
    case 'doSearchPrev':
      vscode.postMessage({ type: 'searchPrev', fromOffset: topOffset() });
      break;
    case 'probeWebview': {
      const req = m as ProbeWebviewMsg;
      if (typeof req.setScrollLeft === 'number' && Number.isFinite(req.setScrollLeft)) {
        scroller.scrollLeft = Math.max(0, req.setScrollLeft);
      }
      const firstRowIdx = firstVisible();
      const topRow = rowEls.get(firstRowIdx);
      let rowContentWidth = 0;
      if (binaryMode && topRow) {
        const hex = topRow.ct.querySelector('.hex') as HTMLElement | null;
        const ascii = topRow.ct.querySelector('.ascii') as HTMLElement | null;
        if (hex && ascii) {
          const asciiMargin = parseFloat(getComputedStyle(ascii).marginLeft) || 0;
          rowContentWidth = topRow.ln.offsetWidth + hex.offsetWidth + asciiMargin + ascii.offsetWidth;
        }
      }
      const visible = binaryMode ? visibleRange() : { lo: 0, hi: 0 };
      let visibleMissingRows = 0;
      if (binaryMode) {
        for (let row = visible.lo; row < visible.hi && row < totalLines; row++) {
          if (!hasBinaryRow(row)) visibleMissingRows++;
        }
      }
      const probe: WebviewProbeMsg = {
        type: 'webviewProbe',
        bodyClass: document.body.className,
        statusText: statusBar.textContent ?? '',
        binary: binaryMode,
        topByte: binaryMode && totalRows > 0 ? (rowCache.get(firstRowIdx)?.offset ?? firstRowIdx * bytesPerRow) : -1,
        firstRowGapCount: binaryMode && topRow ? topRow.ct.querySelectorAll('.cell.gap').length : 0,
        rowContentWidth,
        scrollWidth: scroller.scrollWidth,
        clientWidth: scroller.clientWidth,
        clientHeight: scroller.clientHeight,
        scrollTop: scroller.scrollTop,
        scrollLeft: scroller.scrollLeft,
        firstLine: firstRowIdx,
        firstRowTop: topRow ? topRow.root.getBoundingClientRect().top : 0,
        scrollerTop: scroller.getBoundingClientRect().top,
        rowHeight: topRow ? topRow.root.getBoundingClientRect().height : 0,
        toolbarText: toolbar.textContent ?? '',
        visibleLo: visible.lo,
        visibleHi: visible.hi,
        visibleMissingRows,
        reloadCount,
        lastReqRowsFirstRow: lastBinaryReqRows ? lastBinaryReqRows.firstRow : -1,
        lastReqRowsCount: lastBinaryReqRows ? lastBinaryReqRows.count : 0,
        reqRowsSent: binaryReqRowsSent,
      };
      vscode.postMessage(probe);
      break;
    }
  }
});

vscode.postMessage({ type: 'ready' });

// Test-only binary selection probe (T11c): compiled out of production bundles.
if (__BIGFILE_PROBE__) {
// ---- binary (hex) selection integration probe (T11c, test-only) ----
// Tests drive the live webview through `binaryTestAction` messages. The hooks
// install on the first action only; counters stay inactive unless a synthetic
// pointer event is being dispatched, so normal operation pays nothing.
interface BinaryProbeCounts {
  created: number;
  rowTextWrites: number;
  rowAppends: number;
  classAdd: number;
  classRemove: number;
  classToggle: number;
  classNameSet: number;
  readClientHeight: number;
  readClientWidth: number;
  readOffsetWidth: number;
  readOffsetHeight: number;
  readScrollWidth: number;
  readScrollHeight: number;
  readGbr: number;
}

function emptyBinaryProbeCounts(): BinaryProbeCounts {
  return {
    created: 0,
    rowTextWrites: 0,
    rowAppends: 0,
    classAdd: 0,
    classRemove: 0,
    classToggle: 0,
    classNameSet: 0,
    readClientHeight: 0,
    readClientWidth: 0,
    readOffsetWidth: 0,
    readOffsetHeight: 0,
    readScrollWidth: 0,
    readScrollHeight: 0,
    readGbr: 0,
  };
}

let binaryProbeActive = false;
let binaryProbeCounts = emptyBinaryProbeCounts();
let binaryProbeHooksInstalled = false;
interface BinaryProbeFlushEvent {
  time: number;
  ms: number;
}
let binaryProbeFlushEvents: BinaryProbeFlushEvent[] = [];
const BINARY_PROBE_ROW_OFFSET = 2;
const BINARY_PROBE_ROW_FRACTION = 0.3;
const BINARY_PROBE_OUTSIDE_OFFSET = 80;
/** Visual x inset inside the sticky gutter for probe clicks (px). */
const BINARY_PROBE_GUTTER_X = 8;
/** Inset from the scroller right edge for blank-area probe clicks (px). */
const BINARY_PROBE_BLANK_RIGHT_INSET = 8;
/** Offset past a cell right edge to land inside its gap (px). */
const BINARY_PROBE_CELL_GAP_OFFSET = 2;
/** Offset left of the ascii span to land in its margin (px). */
const BINARY_PROBE_ASCII_MARGIN_OFFSET = 6;
/** Loading-row click placement margins inside the visible box (px). */
const BINARY_PROBE_LOADING_RIGHT_INSET = 20;
const BINARY_PROBE_LOADING_X = 260;

function ensureBinaryProbeHooks(): void {
  if (binaryProbeHooksInstalled) return;
  binaryProbeHooksInstalled = true;
  binarySelFlushProbe = (durationMs: number): void => {
    binaryProbeFlushEvents.push({ time: performance.now(), ms: durationMs });
  };
  const ce = document.createElement.bind(document);
  document.createElement = ((tag: string, options?: ElementCreationOptions): HTMLElement => {
    if (binaryProbeActive) binaryProbeCounts.created++;
    return ce(tag, options);
  }) as typeof document.createElement;
  const proto = Element.prototype;
  const wrapGetter = (name: string, key: keyof BinaryProbeCounts): void => {
    const d = Object.getOwnPropertyDescriptor(proto, name);
    if (!d || !d.get) return;
    const get = d.get;
    Object.defineProperty(proto, name, {
      configurable: true,
      enumerable: d.enumerable ?? false,
      get(this: Element): unknown {
        if (binaryProbeActive) binaryProbeCounts[key]++;
        return get.call(this);
      },
    });
  };
  wrapGetter('clientHeight', 'readClientHeight');
  wrapGetter('clientWidth', 'readClientWidth');
  wrapGetter('offsetWidth', 'readOffsetWidth');
  wrapGetter('offsetHeight', 'readOffsetHeight');
  wrapGetter('scrollWidth', 'readScrollWidth');
  wrapGetter('scrollHeight', 'readScrollHeight');
  const gbr = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function (this: Element): DOMRect {
    if (binaryProbeActive) binaryProbeCounts.readGbr++;
    return gbr.call(this);
  };
  const td = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
  if (td && td.get && td.set) {
    const tset = td.set;
    Object.defineProperty(Node.prototype, 'textContent', {
      configurable: true,
      enumerable: td.enumerable ?? false,
      get: td.get,
      set(this: Node, v: string | null): void {
        if (binaryProbeActive) {
          if (rowsEl.contains(this)) binaryProbeCounts.rowTextWrites++;
        }
        tset.call(this, v);
      },
    });
  }
  const cd = Object.getOwnPropertyDescriptor(proto, 'className');
  if (cd && cd.get && cd.set) {
    const cset = cd.set;
    Object.defineProperty(proto, 'className', {
      configurable: true,
      enumerable: cd.enumerable ?? false,
      get: cd.get,
      set(this: Element, v: string): void {
        if (binaryProbeActive) binaryProbeCounts.classNameSet++;
        cset.call(this, v);
      },
    });
  }
  const clAdd = DOMTokenList.prototype.add;
  DOMTokenList.prototype.add = function (this: DOMTokenList, ...tokens: string[]): void {
    if (binaryProbeActive) binaryProbeCounts.classAdd++;
    clAdd.apply(this, tokens);
  };
  const clRemove = DOMTokenList.prototype.remove;
  DOMTokenList.prototype.remove = function (this: DOMTokenList, ...tokens: string[]): void {
    if (binaryProbeActive) binaryProbeCounts.classRemove++;
    clRemove.apply(this, tokens);
  };
  const clToggle = DOMTokenList.prototype.toggle;
  DOMTokenList.prototype.toggle = function (this: DOMTokenList, token: string, force?: boolean): boolean {
    if (binaryProbeActive) binaryProbeCounts.classToggle++;
    return force === undefined ? clToggle.call(this, token) : clToggle.call(this, token, force);
  };
  const append = Node.prototype.appendChild;
  Node.prototype.appendChild = function <T extends Node>(this: Node, node: T): T {
    if (binaryProbeActive && rowsEl.contains(this)) binaryProbeCounts.rowAppends++;
    return append.call(this, node) as T;
  } as typeof Node.prototype.appendChild;
}

function binaryProbeSleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function binaryProbeParamNumber(params: Record<string, unknown> | undefined, key: string, fallback: number): number {
  const v = params ? params[key] : undefined;
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function binaryProbeParamString(params: Record<string, unknown> | undefined, key: string, fallback: string): string {
  const v = params ? params[key] : undefined;
  return typeof v === 'string' ? v : fallback;
}

function binaryProbeParamBool(params: Record<string, unknown> | undefined, key: string, fallback: boolean): boolean {
  const v = params ? params[key] : undefined;
  return typeof v === 'boolean' ? v : fallback;
}

interface BinaryProbeDispatch {
  dur: number;
  counts: BinaryProbeCounts;
  prevented: boolean;
}

function binaryProbeDispatch(
  type: string,
  target: EventTarget,
  x: number,
  y: number,
  buttons: number,
  button: number,
  shiftKey: boolean,
): BinaryProbeDispatch {
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    button,
    buttons,
    clientX: x,
    clientY: y,
    shiftKey,
    view: window,
  });
  binaryProbeCounts = emptyBinaryProbeCounts();
  binaryProbeActive = true;
  const t0 = performance.now();
  try {
    target.dispatchEvent(ev);
  } finally {
    binaryProbeActive = false;
  }
  const dur = performance.now() - t0;
  return { dur, counts: { ...binaryProbeCounts }, prevented: ev.defaultPrevented };
}

function binaryProbeMergeCounts(agg: BinaryProbeCounts, c: BinaryProbeCounts): void {
  for (const k of Object.keys(agg) as (keyof BinaryProbeCounts)[]) agg[k] += c[k];
}

function binaryProbeStats(durations: number[]): Record<string, number> {
  if (durations.length === 0) return { n: 0, sum: 0, avg: 0, p50: 0, p95: 0, max: 0 };
  const sorted = durations.slice().sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const at = (p: number): number => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
  return {
    n: sorted.length,
    sum: +sum.toFixed(3),
    avg: +(sum / sorted.length).toFixed(3),
    p50: +at(0.5).toFixed(3),
    p95: +at(0.95).toFixed(3),
    max: +sorted[sorted.length - 1].toFixed(3),
  };
}

interface BinaryProbeTimedDispatch {
  start: number;
  end: number;
  dur: number;
}

interface BinaryProbeTiming {
  combinedStats: Record<string, number>;
  flushStats: Record<string, number>;
  frameIntervalStats: Record<string, number>;
  /** Flush events that ran outside any dispatch (rAF coalesced flushes). */
  asyncFlushCount: number;
}

/** Per-step cost = dispatchEvent duration plus any rAF flush that ran after
 * it (sync flushes already live inside the dispatch duration). */
function binaryProbeTimingSummary(
  records: BinaryProbeTimedDispatch[],
  events: BinaryProbeFlushEvent[],
): BinaryProbeTiming {
  const combined = records.map((r) => r.dur);
  const frameTimes: number[] = [];
  let asyncFlushCount = 0;
  for (const ev of events) {
    let sync = false;
    for (const r of records) {
      if (ev.time >= r.start && ev.time <= r.end) {
        sync = true;
        break;
      }
    }
    if (sync) continue;
    asyncFlushCount++;
    let owner = -1;
    for (let i = 0; i < records.length; i++) {
      if (records[i].end <= ev.time) owner = i;
    }
    if (owner >= 0) combined[owner] += ev.ms;
    frameTimes.push(ev.time);
  }
  const intervals: number[] = [];
  for (let i = 1; i < frameTimes.length; i++) intervals.push(frameTimes[i] - frameTimes[i - 1]);
  return {
    combinedStats: binaryProbeStats(combined),
    flushStats: binaryProbeStats(events.map((e) => e.ms)),
    frameIntervalStats: binaryProbeStats(intervals),
    asyncFlushCount,
  };
}

function binaryProbeSnapshot(): Record<string, unknown> {
  const cells = rowsEl.querySelectorAll('.cell, .acell');
  let filled = 0;
  let sel = 0;
  for (const c of Array.from(cells) as HTMLElement[]) {
    if (c.dataset.byte !== undefined) filled++;
    if (c.classList.contains('sel')) sel++;
  }
  const curCells = Array.from(rowsEl.querySelectorAll('.cell.cur, .acell.cur')) as HTMLElement[];
  const curBytes: number[] = [];
  const curZones: string[] = [];
  for (const c of curCells) {
    if (c.dataset.byte !== undefined) curBytes.push(Number(c.dataset.byte));
    curZones.push(c.dataset.zone ?? '');
  }
  return {
    anchorByte,
    focusByte,
    dragging,
    editMode,
    curCount: curBytes.length,
    curBytes,
    curZones,
    rowCount: rowEls.size,
    cellCount: cells.length,
    filledCellCount: filled,
    selCount: sel,
    scrollTop: scroller.scrollTop,
    scrollLeft: scroller.scrollLeft,
    rowH,
    bytesPerRow,
    totalRows,
    size,
    statusText: statusBar.textContent ?? '',
  };
}

function binaryProbeTargetAt(x: number, y: number): Element {
  return document.elementFromPoint(x, y) || scroller;
}

function binaryProbeCellForByte(byte: number, zone: 'hex' | 'ascii'): HTMLElement | null {
  return rowsEl.querySelector(`[data-byte="${byte}"][data-zone="${zone}"]`) as HTMLElement | null;
}

function binaryProbePointOf(el: Element): { x: number; y: number; r: DOMRect } {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, r };
}

function binaryProbeVisibleRows(): { el: HTMLElement; r: DOMRect }[] {
  const scR = scroller.getBoundingClientRect();
  return (Array.from(rowsEl.children) as HTMLElement[])
    .filter((el) => el.classList.contains('row'))
    .map((el) => ({ el, r: el.getBoundingClientRect() }))
    .filter((x) => x.r.height > 0 && x.r.top + x.r.height / 2 > scR.top + 2 && x.r.top + x.r.height / 2 < scR.bottom - 2)
    .sort((a, b) => a.r.top - b.r.top);
}

function binaryProbeIntersectingRows(): { el: HTMLElement; r: DOMRect }[] {
  const scR = scroller.getBoundingClientRect();
  const scBottom = scR.top + scroller.clientHeight;
  return (Array.from(rowsEl.children) as HTMLElement[])
    .filter((el) => el.classList.contains('row'))
    .map((el) => ({ el, r: el.getBoundingClientRect() }))
    .filter((x) => x.r.height > 0 && x.r.top < scBottom && x.r.bottom > scR.top)
    .sort((a, b) => a.r.top - b.r.top);
}

function binaryProbeFirstHexCell(rowEl: Element): HTMLElement | null {
  const cells = Array.from(rowEl.querySelectorAll('.cell')) as HTMLElement[];
  return cells.find((el) => el.dataset.byte !== undefined && el.dataset.zone === 'hex') ?? null;
}

function binaryProbeTag(el: Element | null): string {
  if (!el) return 'null';
  const cls = typeof el.className === 'string' && el.className ? `.${el.className.split(/\s+/).filter(Boolean).join('.')}` : '';
  const b = (el as HTMLElement).dataset ? (el as HTMLElement).dataset.byte : undefined;
  return `${el.tagName}${el.id ? `#${el.id}` : ''}${cls}${b !== undefined ? `[${b}]` : ''}`;
}

async function binaryProbeWaitTopCells(): Promise<void> {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const rows = binaryProbeVisibleRows();
    if (rows.length > 0 && binaryProbeFirstHexCell(rows[0].el) !== null) return;
    await binaryProbeSleep(20);
  }
  throw new Error('binary probe: top visible rows did not load cells');
}

async function binaryProbeResetTop(): Promise<Record<string, unknown>> {
  anchorByte = -1;
  focusByte = -1;
  dragging = false;
  scroller.scrollTop = 0;
  render();
  await binaryProbeWaitTopCells();
  render();
  return binaryProbeSnapshot();
}

async function binaryProbeClick(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const kind = binaryProbeParamString(params, 'target', 'byte');
  const zone: 'hex' | 'ascii' = binaryProbeParamString(params, 'zone', 'hex') === 'ascii' ? 'ascii' : 'hex';
  let x = 0;
  let y = 0;
  if (kind === 'byte') {
    const byte = binaryProbeParamNumber(params, 'byte', 0);
    const el = binaryProbeCellForByte(byte, zone);
    if (!el) throw new Error(`binary probe: no cell for byte ${byte} (${zone})`);
    const pt = binaryProbePointOf(el);
    x = pt.x;
    y = pt.y;
  } else if (kind === 'cellGap' || kind === 'groupGap') {
    const byte = binaryProbeParamNumber(params, 'byte', kind === 'cellGap' ? bytesPerRow - 1 : 0);
    const el = binaryProbeCellForByte(byte, 'hex');
    if (!el) throw new Error(`binary probe: no hex cell for gap byte ${byte}`);
    const r = el.getBoundingClientRect();
    x = r.right + BINARY_PROBE_CELL_GAP_OFFSET;
    y = r.top + r.height / 2;
  } else if (kind === 'asciiMargin' || kind === 'gutter') {
    const rowIndex = Math.max(0, Math.floor(binaryProbeParamNumber(params, 'rowIndex', 2)));
    const rows = binaryProbeVisibleRows();
    const row = rows[Math.min(rowIndex, rows.length - 1)];
    if (!row) throw new Error('binary probe: no visible row for gap click');
    y = row.r.top + row.r.height / 2;
    if (kind === 'gutter') {
      x = row.r.left + BINARY_PROBE_GUTTER_X;
    } else {
      const ascii = row.el.querySelector('.ascii') as HTMLElement | null;
      if (!ascii) throw new Error('binary probe: row has no ascii span');
      x = ascii.getBoundingClientRect().left - BINARY_PROBE_ASCII_MARGIN_OFFSET;
    }
  } else {
    throw new Error(`binary probe: unknown click target ${kind}`);
  }
  x = Math.round(x * 10) / 10;
  y = Math.round(y * 10) / 10;
  const target = binaryProbeTargetAt(x, y);
  const before = binaryProbeSnapshot();
  const down = binaryProbeDispatch('pointerdown', target, x, y, 1, 0, binaryProbeParamBool(params, 'shiftKey', false));
  const afterDown = binaryProbeSnapshot();
  const up = binaryProbeDispatch('pointerup', binaryProbeTargetAt(x, y), x, y, 0, 0, false);
  const afterUp = binaryProbeSnapshot();
  return {
    point: { x, y },
    hitTarget: binaryProbeTag(target),
    hitByte: target instanceof HTMLElement && target.dataset.byte !== undefined ? Number(target.dataset.byte) : null,
    before,
    afterDown,
    afterUp,
    downPrevented: down.prevented,
    downCounts: down.counts,
    downDur: down.dur,
    upCounts: up.counts,
  };
}

async function binaryProbeGapClicks(): Promise<Record<string, unknown>[]> {
  const bpr = bytesPerRow;
  const lastCol = bpr - 1;
  const rowIndex = BINARY_PROBE_ROW_OFFSET;
  const specs: { name: string; expectedByte: number; params: Record<string, unknown> }[] = [
    { name: 'cellGap', expectedByte: lastCol, params: { target: 'cellGap', byte: lastCol } },
    { name: 'groupGap', expectedByte: 0, params: { target: 'groupGap', byte: 0 } },
    { name: 'asciiMargin', expectedByte: rowIndex * bpr, params: { target: 'asciiMargin', rowIndex } },
    { name: 'gutter', expectedByte: rowIndex * bpr, params: { target: 'gutter', rowIndex } },
  ];
  const out: Record<string, unknown>[] = [];
  for (const spec of specs) {
    await binaryProbeResetTop();
    const r = await binaryProbeClick(spec.params);
    out.push({ name: spec.name, expectedByte: spec.expectedByte, ...r });
  }
  return out;
}

async function binaryProbeDragLarge(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  await binaryProbeResetTop();
  const totalSteps = Math.max(1, Math.floor(binaryProbeParamNumber(params, 'steps', 120)));
  const sweepSteps = Math.max(1, Math.min(totalSteps, Math.floor(binaryProbeParamNumber(params, 'sweepSteps', 20))));
  const intervalMs = Math.max(0, binaryProbeParamNumber(params, 'intervalMs', 8));
  const rowsPerScroll = Math.max(1, Math.floor(binaryProbeParamNumber(params, 'rowsPerScroll', 1)));
  const rows = binaryProbeVisibleRows();
  if (rows.length < 2) throw new Error('binary probe: not enough visible rows');
  const topCell = binaryProbeFirstHexCell(rows[0].el);
  const bottomCell = binaryProbeFirstHexCell(rows[rows.length - 1].el);
  if (!topCell || !bottomCell) throw new Error('binary probe: top/bottom hex cells missing');
  const startPt = binaryProbePointOf(topCell);
  const endPt = binaryProbePointOf(bottomCell);
  const pre = binaryProbeSnapshot();
  const durations: number[] = [];
  const records: BinaryProbeTimedDispatch[] = [];
  const agg = emptyBinaryProbeCounts();
  binaryProbeFlushEvents = [];
  const dispatch = (type: string, target: EventTarget, x: number, y: number, buttons: number, button: number): void => {
    const start = performance.now();
    const res = binaryProbeDispatch(type, target, x, y, buttons, button, false);
    const end = performance.now();
    records.push({ start, end, dur: res.dur });
    durations.push(res.dur);
    binaryProbeMergeCounts(agg, res.counts);
  };
  let x = startPt.x;
  let y = startPt.y;
  dispatch('pointerdown', binaryProbeTargetAt(x, y), x, y, 1, 0);
  let rowsScrolled = 0;
  for (let i = 1; i <= totalSteps; i++) {
    if (i <= sweepSteps) {
      const t = i / sweepSteps;
      x = startPt.x + (endPt.x - startPt.x) * t;
      y = startPt.y + (endPt.y - startPt.y) * t;
    } else {
      scroller.scrollTop = scroller.scrollTop + rowsPerScroll * rowH;
      rowsScrolled += rowsPerScroll;
      render();
      x = endPt.x;
      y = endPt.y;
    }
    if (intervalMs > 0) await binaryProbeSleep(intervalMs);
    x = Math.round(x * 10) / 10;
    y = Math.round(y * 10) / 10;
    dispatch('pointermove', binaryProbeTargetAt(x, y), x, y, 1, 0);
  }
  dispatch('pointerup', binaryProbeTargetAt(x, y), x, y, 0, 0);
  const timing = binaryProbeTimingSummary(records, binaryProbeFlushEvents);
  const post = binaryProbeSnapshot();
  const a = anchorByte;
  const f = focusByte;
  return {
    steps: totalSteps,
    sweepSteps,
    intervalMs,
    rowsScrolled,
    fromByte: Number(topCell.dataset.byte),
    toByte: Number(bottomCell.dataset.byte),
    pre,
    post,
    selBytes: a >= 0 && f >= 0 ? Math.abs(f - a) + 1 : 0,
    stepStats: binaryProbeStats(durations),
    combinedStats: timing.combinedStats,
    flushStats: timing.flushStats,
    frameIntervalStats: timing.frameIntervalStats,
    asyncFlushCount: timing.asyncFlushCount,
    totalCounts: agg,
    perStepAvg: Object.fromEntries(
      (Object.keys(agg) as (keyof BinaryProbeCounts)[]).map((k) => [k, +(agg[k] / (totalSteps + 1)).toFixed(2)]),
    ),
  };
}

async function binaryProbeDragBatch(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  await binaryProbeResetTop();
  const steps = Math.max(1, Math.floor(binaryProbeParamNumber(params, 'steps', 120)));
  const rows = binaryProbeVisibleRows();
  if (rows.length < 2) throw new Error('binary probe: not enough visible rows');
  const topCell = binaryProbeFirstHexCell(rows[0].el);
  const bottomCell = binaryProbeFirstHexCell(rows[rows.length - 1].el);
  if (!topCell || !bottomCell) throw new Error('binary probe: top/bottom hex cells missing');
  const startPt = binaryProbePointOf(topCell);
  const endPt = binaryProbePointOf(bottomCell);
  const durations: number[] = [];
  const records: BinaryProbeTimedDispatch[] = [];
  const agg = emptyBinaryProbeCounts();
  binaryProbeFlushEvents = [];
  const dispatch = (type: string, target: EventTarget, x: number, y: number, buttons: number, button: number): void => {
    const start = performance.now();
    const res = binaryProbeDispatch(type, target, x, y, buttons, button, false);
    const end = performance.now();
    records.push({ start, end, dur: res.dur });
    durations.push(res.dur);
    binaryProbeMergeCounts(agg, res.counts);
  };
  let x = startPt.x;
  let y = startPt.y;
  dispatch('pointerdown', binaryProbeTargetAt(x, y), x, y, 1, 0);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    x = Math.round((startPt.x + (endPt.x - startPt.x) * t) * 10) / 10;
    y = Math.round((startPt.y + (endPt.y - startPt.y) * t) * 10) / 10;
    dispatch('pointermove', binaryProbeTargetAt(x, y), x, y, 1, 0);
  }
  dispatch('pointerup', binaryProbeTargetAt(x, y), x, y, 0, 0);
  const timing = binaryProbeTimingSummary(records, binaryProbeFlushEvents);
  const post = binaryProbeSnapshot();
  const a = anchorByte;
  const f = focusByte;
  return {
    steps,
    fromByte: Number(topCell.dataset.byte),
    toByte: Number(bottomCell.dataset.byte),
    post,
    selBytes: a >= 0 && f >= 0 ? Math.abs(f - a) + 1 : 0,
    stepStats: binaryProbeStats(durations),
    combinedStats: timing.combinedStats,
    flushStats: timing.flushStats,
    frameIntervalStats: timing.frameIntervalStats,
    asyncFlushCount: timing.asyncFlushCount,
    totalCounts: agg,
  };
}

async function binaryProbeLoadingClick(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  await binaryProbeResetTop();
  const targetRow = Math.max(0, Math.min(totalLines - 10, Math.floor(binaryProbeParamNumber(params, 'targetRow', 3000))));
  scroller.scrollTop = scrollToY(targetRow);
  render();
  const scRect = scroller.getBoundingClientRect();
  const x = Math.round((scRect.left + Math.min(scRect.width - BINARY_PROBE_LOADING_RIGHT_INSET, BINARY_PROBE_LOADING_X)) * 10) / 10;
  const y = Math.round((scRect.top + rowH * (BINARY_PROBE_ROW_OFFSET + BINARY_PROBE_ROW_FRACTION)) * 10) / 10;
  const target = binaryProbeTargetAt(x, y);
  const before = binaryProbeSnapshot();
  const down = binaryProbeDispatch('pointerdown', target, x, y, 1, 0, false);
  const afterDown = binaryProbeSnapshot();
  const up = binaryProbeDispatch('pointerup', binaryProbeTargetAt(x, y), x, y, 0, 0, false);
  const anchorAfterClick = anchorByte;
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (rowsEl.querySelector('.cell[data-byte]') !== null) break;
    await binaryProbeSleep(20);
  }
  const afterLoad = binaryProbeSnapshot();
  let painted = false;
  if (anchorAfterClick >= 0) {
    const cells = Array.from(rowsEl.querySelectorAll(`[data-byte="${anchorAfterClick}"]`)) as HTMLElement[];
    painted = cells.some((el) => el.classList.contains('sel'));
  }
  return {
    point: { x, y },
    targetRow,
    expectedRow: targetRow + BINARY_PROBE_ROW_OFFSET,
    before,
    afterDown,
    afterLoad,
    anchorAfterClick,
    painted,
    hitTarget: binaryProbeTag(target),
    hitByte: target instanceof HTMLElement && target.dataset.byte !== undefined ? Number(target.dataset.byte) : null,
    downPrevented: down.prevented,
    downCounts: down.counts,
    upCounts: up.counts,
  };
}

async function binaryProbeBoundsDrag(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  await binaryProbeResetTop();
  const targetRow = Math.max(0, Math.min(totalLines - 60, Math.floor(binaryProbeParamNumber(params, 'targetRow', 10))));
  scroller.scrollTop = scrollToY(targetRow);
  render();
  const deadline = Date.now() + 2500;
  let rows = binaryProbeIntersectingRows();
  while (Date.now() < deadline) {
    rows = binaryProbeIntersectingRows();
    if (rows.length >= 2) {
      const topCell = binaryProbeFirstHexCell(rows[0].el);
      const bottomFirst = binaryProbeFirstHexCell(rows[rows.length - 1].el);
      if (topCell && bottomFirst) break;
    }
    await binaryProbeSleep(20);
  }
  rows = binaryProbeIntersectingRows();
  if (rows.length < 2) throw new Error('binary probe: no intersecting rows for bounds drag');
  const scR = scroller.getBoundingClientRect();
  const topCell = binaryProbeFirstHexCell(rows[0].el);
  const bottomRow = rows[rows.length - 1];
  const bottomFirst = binaryProbeFirstHexCell(bottomRow.el);
  const acells = (Array.from(bottomRow.el.querySelectorAll('.acell')) as HTMLElement[]).filter(
    (el) => el.dataset.byte !== undefined,
  );
  const bottomLast = acells.length > 0 ? acells[acells.length - 1] : null;
  if (!topCell || !bottomFirst || !bottomLast) throw new Error('binary probe: bounds cells missing');
  const startPt = binaryProbePointOf(topCell);
  const expected = {
    topFirst: Number(topCell.dataset.byte),
    bottomFirst: Number(bottomFirst.dataset.byte),
    bottomLast: Number(bottomLast.dataset.byte),
  };
  const down = binaryProbeDispatch('pointerdown', binaryProbeTargetAt(startPt.x, startPt.y), startPt.x, startPt.y, 1, 0, false);
  const afterDown = binaryProbeSnapshot();
  const aboveX = scR.left - BINARY_PROBE_OUTSIDE_OFFSET;
  const aboveY = scR.top - BINARY_PROBE_OUTSIDE_OFFSET;
  const mAbove = binaryProbeDispatch('pointermove', scroller, aboveX, aboveY, 1, 0, false);
  const afterAbove = binaryProbeSnapshot();
  const belowLeftX = scR.left - BINARY_PROBE_OUTSIDE_OFFSET;
  const belowY = scR.top + scroller.clientHeight + BINARY_PROBE_OUTSIDE_OFFSET;
  const mBelowLeft = binaryProbeDispatch('pointermove', scroller, belowLeftX, belowY, 1, 0, false);
  const afterBelowLeft = binaryProbeSnapshot();
  const belowRightX = scR.left + scroller.clientWidth + BINARY_PROBE_OUTSIDE_OFFSET;
  const mBelowRight = binaryProbeDispatch('pointermove', scroller, belowRightX, belowY, 1, 0, false);
  const afterBelowRight = binaryProbeSnapshot();
  const up = binaryProbeDispatch('pointerup', scroller, belowRightX, belowY, 0, 0, false);
  const post = binaryProbeSnapshot();
  return {
    targetRow,
    expected,
    afterDown,
    afterAbove,
    afterBelowLeft,
    afterBelowRight,
    post,
    downPrevented: down.prevented,
    counts: { down: down.counts, above: mAbove.counts, belowLeft: mBelowLeft.counts, belowRight: mBelowRight.counts, up: up.counts },
  };
}

async function binaryProbeStuckDrag(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  await binaryProbeResetTop();
  const base = Math.max(0, Math.floor(binaryProbeParamNumber(params, 'byteA', 0)));
  const c1 = binaryProbeCellForByte(base, 'hex');
  const c2 = binaryProbeCellForByte(base + bytesPerRow, 'hex');
  const c3 = binaryProbeCellForByte(base + 2 * bytesPerRow, 'hex');
  if (!c1 || !c2 || !c3) throw new Error('binary probe: stuck-drag cells missing');
  const p1 = binaryProbePointOf(c1);
  const p2 = binaryProbePointOf(c2);
  const p3 = binaryProbePointOf(c3);
  const d = binaryProbeDispatch('pointerdown', binaryProbeTargetAt(p1.x, p1.y), p1.x, p1.y, 1, 0, false);
  const s1 = binaryProbeSnapshot();
  const m1 = binaryProbeDispatch('pointermove', binaryProbeTargetAt(p2.x, p2.y), p2.x, p2.y, 1, 0, false);
  const s2 = binaryProbeSnapshot();
  const m0 = binaryProbeDispatch('pointermove', binaryProbeTargetAt(p3.x, p3.y), p3.x, p3.y, 0, 0, false);
  const s3 = binaryProbeSnapshot();
  const u = binaryProbeDispatch('pointerup', binaryProbeTargetAt(p3.x, p3.y), p3.x, p3.y, 0, 0, false);
  const s4 = binaryProbeSnapshot();
  const mAfter = binaryProbeDispatch('pointermove', binaryProbeTargetAt(p2.x, p2.y), p2.x, p2.y, 0, 0, false);
  const s5 = binaryProbeSnapshot();
  return {
    afterDown: s1,
    afterMoveBtn1: { ...s2, counts: m1.counts },
    afterMoveBtn0_noUp: { ...s3, counts: m0.counts },
    afterUp: s4,
    afterUpThenMoveBtn0: { ...s5, counts: mAfter.counts },
    counts: { down: d.counts, move1: m1.counts, move0: m0.counts, up: u.counts, afterUpMove: mAfter.counts },
  };
}

async function binaryProbeContextmenu(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const kind = binaryProbeParamString(params, 'target', 'byte');
  const zone: 'hex' | 'ascii' = binaryProbeParamString(params, 'zone', 'hex') === 'ascii' ? 'ascii' : 'hex';
  const scR = scroller.getBoundingClientRect();
  let x = 0;
  let y = 0;
  if (kind === 'byte') {
    const byte = binaryProbeParamNumber(params, 'byte', 0);
    const el = binaryProbeCellForByte(byte, zone);
    if (!el) throw new Error(`binary probe: no cell for contextmenu byte ${byte}`);
    const pt = binaryProbePointOf(el);
    x = pt.x;
    y = pt.y;
  } else if (kind === 'gutter' || kind === 'rightBlank' || kind === 'belowContent') {
    const rows = binaryProbeVisibleRows();
    const row = rows[0];
    if (!row) throw new Error('binary probe: no visible row for contextmenu');
    y = row.r.top + row.r.height / 2;
    if (kind === 'gutter') {
      x = scR.left + BINARY_PROBE_GUTTER_X;
    } else if (kind === 'rightBlank') {
      x = scR.left + scroller.clientWidth - BINARY_PROBE_BLANK_RIGHT_INSET;
    } else {
      const cell = binaryProbeFirstHexCell(row.el);
      if (!cell) throw new Error('binary probe: no hex cell for below-content contextmenu');
      x = binaryProbePointOf(cell).x;
      y = scR.top + totalLines * rowH + rowH;
      if (y >= scR.top + scroller.clientHeight) {
        throw new Error('binary probe: viewport has no blank below content');
      }
    }
  } else {
    throw new Error(`binary probe: unknown contextmenu target ${kind}`);
  }
  x = Math.round(x * 10) / 10;
  y = Math.round(y * 10) / 10;
  const hitTarget = binaryProbeTargetAt(x, y);
  const before = binaryProbeSnapshot();
  const ev = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    composed: true,
    button: 2,
    buttons: 0,
    clientX: x,
    clientY: y,
    view: window,
  });
  hitTarget.dispatchEvent(ev);
  const after = binaryProbeSnapshot();
  const menuVisible = ctxMenu !== undefined && ctxMenu.style.display !== 'none';
  const prevented = ev.defaultPrevented;
  closeContextMenu();
  return {
    point: { x, y },
    hitTarget: binaryProbeTag(hitTarget),
    before,
    after,
    menuVisible,
    prevented,
  };
}

async function binaryProbeBlankClick(): Promise<Record<string, unknown>> {
  const scR = scroller.getBoundingClientRect();
  const rows = binaryProbeVisibleRows();
  const row = rows[0];
  if (!row) throw new Error('binary probe: no visible row for blank click');
  const cell = binaryProbeFirstHexCell(row.el);
  if (!cell) throw new Error('binary probe: no hex cell for blank click');
  const pt = binaryProbePointOf(cell);
  const x = Math.round(pt.x * 10) / 10;
  const y = Math.round((scR.top + totalLines * rowH + rowH) * 10) / 10;
  if (y >= scR.top + scroller.clientHeight) {
    throw new Error('binary probe: viewport has no blank below content');
  }
  const active = document.activeElement as HTMLElement | null;
  if (active && active !== document.body && typeof active.blur === 'function') active.blur();
  const realTarget = binaryProbeTargetAt(x, y);
  const before = binaryProbeSnapshot();
  // Dispatch through rowsEl so the pointerdown guard itself is exercised even
  // though the blank point normally resolves to the scroller background.
  const down = binaryProbeDispatch('pointerdown', rowsEl, x, y, 1, 0, false);
  const afterDown = binaryProbeSnapshot();
  const activeAfter = document.activeElement as HTMLElement | null;
  const activeAfterId = activeAfter ? activeAfter.id || activeAfter.tagName : '';
  const up = binaryProbeDispatch('pointerup', rowsEl, x, y, 0, 0, false);
  const afterUp = binaryProbeSnapshot();
  return {
    point: { x, y },
    hitTarget: binaryProbeTag(realTarget),
    before,
    afterDown,
    afterUp,
    downPrevented: down.prevented,
    activeAfterId,
  };
}

async function binaryProbeStickyGutter(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  await binaryProbeResetTop();
  const requestedScrollLeft = Math.max(0, binaryProbeParamNumber(params, 'scrollLeft', 300));
  const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
  scroller.scrollLeft = Math.min(requestedScrollLeft, maxLeft);
  const scrollLeft = scroller.scrollLeft;
  const scR = scroller.getBoundingClientRect();
  const rows = binaryProbeVisibleRows();
  const row = rows[0];
  if (!row) throw new Error('binary probe: no visible row for sticky gutter');
  const firstCell = binaryProbeFirstHexCell(row.el);
  if (!firstCell) throw new Error('binary probe: no first hex cell for sticky gutter');
  const expectedByte = Number(firstCell.dataset.byte);
  const x = Math.round((scR.left + BINARY_PROBE_GUTTER_X) * 10) / 10;
  const y = Math.round((row.r.top + row.r.height / 2) * 10) / 10;
  const target = binaryProbeTargetAt(x, y);
  const down = binaryProbeDispatch('pointerdown', target, x, y, 1, 0, false);
  const afterDown = binaryProbeSnapshot();
  const up = binaryProbeDispatch('pointerup', binaryProbeTargetAt(x, y), x, y, 0, 0, false);
  const afterUp = binaryProbeSnapshot();
  scroller.scrollLeft = 0;
  return {
    requestedScrollLeft,
    scrollLeft,
    maxLeft,
    expectedByte,
    point: { x, y },
    hitTarget: binaryProbeTag(target),
    downPrevented: down.prevented,
    afterDown,
    afterUp,
  };
}

window.addEventListener('message', (ev: MessageEvent) => {
  const req = ev.data as Partial<BinaryTestActionMsg> | undefined;
  if (!req || req.type !== 'binaryTestAction' || typeof req.id !== 'number' || typeof req.action !== 'string') {
    return;
  }
  const id = req.id;
  const action = req.action;
  const params = req.params;
  ensureBinaryProbeHooks();
  void (async () => {
    try {
      let data: unknown;
      switch (action) {
        case 'state':
          data = binaryProbeSnapshot();
          break;
        case 'reset':
          data = await binaryProbeResetTop();
          break;
        case 'click':
          data = await binaryProbeClick(params ?? {});
          break;
        case 'gapClicks':
          data = await binaryProbeGapClicks();
          break;
        case 'dragLarge':
          data = await binaryProbeDragLarge(params ?? {});
          break;
        case 'dragBatch':
          data = await binaryProbeDragBatch(params ?? {});
          break;
        case 'loadingClick':
          data = await binaryProbeLoadingClick(params ?? {});
          break;
        case 'boundsDrag':
          data = await binaryProbeBoundsDrag(params ?? {});
          break;
        case 'stuckDrag':
          data = await binaryProbeStuckDrag(params ?? {});
          break;
        case 'contextmenu':
          data = await binaryProbeContextmenu(params ?? {});
          break;
        case 'blankClick':
          data = await binaryProbeBlankClick();
          break;
        case 'stickyGutter':
          data = await binaryProbeStickyGutter(params ?? {});
          break;
        default:
          throw new Error(`unknown binary probe action ${action}`);
      }
      const reply: BinaryTestResultMsg = { type: 'binaryTestResult', id, ok: true, data };
      vscode.postMessage(reply);
    } catch (err) {
      const reply: BinaryTestResultMsg = {
        type: 'binaryTestResult',
        id,
        ok: false,
        error: err instanceof Error ? err.stack ?? err.message : String(err),
      };
      vscode.postMessage(reply);
    }
  })();
});
}
