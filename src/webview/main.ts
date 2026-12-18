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
  contentBytesOf,
  DEFAULT_BYTES_PER_CHAR,
  DEFAULT_COLS_PER_CHAR,
  MAX_DISPLAY_COLS_PER_CHAR,
  WALK_BYTE_CAP,
  displayLengthOfLine,
  lineAtNatural,
  lineToScroll,
  MAX_LINE_DISPLAY_CHARS_DEFAULT,
  pickEvictionLines,
  scrollToLine,
  shouldUseFullWrap,
  spacerHeight,
  textColumns,
  topOfLine,
  visLinesOf,
  wrapLineToScroll,
  wrapLineCount,
  wrapScrollToLine,
  wrapSpacerHeight,
  wrapStateChanged,
  wrapStateOf,
} from './scrollMath.js';
import { createScrollTracker } from './scrollInteract.js';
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
  byteOffsetOfRow,
  firstMissingRowRun,
  hasGroupGap,
  lineForByteOffset,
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
import { MAX_SLICE_CHARS } from '../sliceLimits.js';
import type {
  WebviewStrings,
  HostToWebviewMsg,
  SearchMsg,
  SearchHitJson,
  EncodingOptionJson,
  EncodingSetting,
  LinesMsg,
  ToggleModeMsg,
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
  switchToHex: string;
  switchToText: string;
  switchToHexTitle: string;
  switchToTextTitle: string;
  modeSwitchLocating: string;
  modeSwitchIndexEstimate: string;
  modeSwitchLocateFailed: string;
  sliceSelTooLarge: string;
};

const ROW_H = 18;
/** Overscan margin in pixels — converted to rows against the current row
 * height, so wrap mode's tall rows shrink the margin instead of overshooting. */
const OVERSCAN_PX = 300;
const SPACER_MAX = 1 << 20;
/** Wrap-layout spacer cap: high enough for a 16 MB single-line row (~3M px)
 * to stay in the native scroll regime so its tail is reachable (R6); still
 * below Chromium's ~33.5M px scroll limit. Kept large (30M rather than 8M) so
 * a compressed multi-million-line file keeps enough scrollTop resolution for
 * a comfortable mouse-wheel step (~3 lines per notch, see WHEEL_LINES_PER_NOTCH). */
const WRAP_SPACER_MAX = 30 << 20;
/** Character budget for cached line text: long entries leave first (R6). */
const LINE_CACHE_CHAR_LIMIT = 12 * 1024 * 1024;
/** Sliced-line window request sizing (chars; keeps DOM text bounded). The
 * first batch is sized from the viewport (see initialSliceCharsBudget); later
 * windows carry a small visual-line margin so scrolling never shows a blank
 * strip at the band edge. */
const SLICE_MARGIN_CHARS = 512;
const SLICE_MARGIN_VIS_LINES = 4;
const INITIAL_SLICE_MARGIN_CHARS = 256;
/** Cap on out-of-window rows retained for a live text selection. Normally a
 * selection spans a handful of rows and every row stays in the DOM so native
 * copy keeps its text; a drag auto-scroll across a compressed-layout file
 * (millions of lines) otherwise accumulates thousands of retained rows and
 * stalls frames at 33-200 ms (measured with real mouse input on a 9 GB ISO).
 * Above the cap older out-of-window rows are dropped and copy uses the host
 * copyRangeText path (exact file text) instead of the DOM selection. */
const SELECTION_RETAIN_MAX_ROWS = 256;
/** True while a selection-retained row sits parked off-screen (kept in the
 * DOM for its selection text, skipped by per-frame render/measure/geometry). */
function isParkedRow(line: number): boolean {
  return rowEls.get(line)?.root.dataset.parked === '1';
}
/** Minimum rows asked for on the first screen even before the reveal resize. */
const FIRST_SCREEN_MIN_ROWS = 55;
/** Retry delay after a failed lines/slice reply (never permanent blank). */
const LINES_RETRY_MS = 250;
/** Horizontal content width cap for very long lines in nowrap mode. Keeps the
 * spacer below Chromium's ~33.5M px limit; beyond it scrollLeft maps
 * proportionally onto the full line so the tail stays reachable. */
const HSCROLL_MAX_CONTENT_PX = 32 * 1024 * 1024;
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
/** Layout fallbacks / limits (named so measurements are auditable). */
const MIN_CONTENT_WIDTH_FALLBACK_PX = 120;
const DEFAULT_GUTTER_PX = 66;
const ASCII_WIDTH_FALLBACK_PX = 8;
const WIDE_WIDTH_RATIO_MIN = 1;
const WIDE_WIDTH_RATIO_MAX = 2.5;
const WIDE_WIDTH_RATIO_FALLBACK = 2;
const MIN_CHARS_PER_LINE = 10;
const MIN_EFFECTIVE_CHARS = 8;
const WRAP_MEASURE_DEBOUNCE_MS = 100;
const SAMPLE_CHAR_BUDGET = 4096;
const SAMPLE_RATIO_REBUILD_THRESHOLD = 0.02;
/** Lines requested for a mode-switch initial locate / post-scan correction. */
const LOCATE_LINES_BATCH = 60;
/** Degradation counters for formerly-empty catches (observable in probe). */
const degradationCounts = {
  wrapMeasure: 0,
  charOffset: 0,
  selectionRestore: 0,
  pointerCapture: 0,
};

interface LineEntry {
  text: string;
  total: number; // full char count, -1 = unknown (line beyond fetch cap)
  offset: number; // original byte offset of the line start
  /** Cached/measured display columns; evicted together with this entry. */
  cols?: number;
  /** Measured rendered visual lines for this loaded line (valid for layout). */
  measuredLines?: number;
  /** Pre-measure estimator result captured before DOM measurement. */
  preMeasureVis?: number;
  /** Unlimited display (R6): line is longer than the delivered text slice;
   * only the visible window is materialized in the DOM. */
  sliced?: boolean;
  sliceStart?: number;
  sliceEnd?: number;
  contentBytes?: number;
  sliceRev?: number;
  /** Prefix-derived display columns per character (clamped 0.25..4). */
  colsPerChar?: number;
  /** Average content bytes per char used for total/layout estimates. */
  bytesPerChar?: number;
  /** True while `total` is a correctable byte-ratio estimate (multibyte). */
  totalEstimated?: boolean;
  /** Visual line of the slice's first char (wrap layout placement). */
  sliceTopVis?: number;
  /** Measured visual lines of the last applied slice (correction/coverage). */
  sliceMeasuredLines?: number;
  /** sliceRev the measurement belongs to. */
  sliceMeasuredRev?: number;
  /** Empirical chars per visual line measured from the last slice. */
  sliceCharsPerVis?: number;
  /** Measured total visual lines for a tail slice (bottom-aligned row box). */
  tailVis?: number;
  /** Exact byte offset of the NEXT line's start (span walk, slice replies):
   * hit windows end at the true line end instead of a padded terminator
   * (T12b P1-12). Kept off lineOffsets — a lone write would punch holes into
   * the wrap layout's prefix-sum tables. */
  nextOffset?: number;
  /** Memoized textColumns(entry.text)/length for entrySliceStats: textColumns
   * iterates the slice codepoint-by-codepoint and entrySliceStats runs several
   * times per rendered sliced row (renderCore hot path, D3), so the scan is
   * done once per slice text + layout metrics. */
  sliceColsCache?: { text: string; wide: number; tab: number; value: number };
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
  editTruncated: 'This line exceeds the display limit — editing it would drop the rest. Increase viewbigfile.maxLineDisplayChars or edit it in the built-in editor.',
  editSliced: 'This line is shown in slices — editing it here would drop the rest. Use the built-in editor to change it.',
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
  switchToHex: 'Hex view',
  switchToText: 'Text view',
  switchToHexTitle: 'Switch to hex view',
  switchToTextTitle: 'Switch to text view',
  modeSwitchLocating: 'Locating…',
  modeSwitchIndexEstimate: 'indexing — position is estimated',
  modeSwitchLocateFailed: 'Could not locate the current position — scroll a moment and try again',
  sliceSelTooLarge: 'Selection spans more than one display window (262,144 chars) — its far end is not rendered.',
};

let totalLines = 0;
let scanDone = false;
let spacerH = ROW_H;
/** Height actually written to #spacer.style.height (null before first write):
 * updateSpacerHeight must compare this, not the logical spacerH, so a fullWrap
 * zero-height spacer never suppresses the later virtual-height write. */
let spacerDomH: number | null = null;
/** True while the current position came from an estimated mode-switch offset. */
let modeSwitchEstimated = false;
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
let maxChars = 0;
/** Cached viewport metrics (resize/zoom/toolbar-wrap refresh): render must not
 * read clientHeight/clientWidth per frame (T12b K2-a). */
let viewportH = 400;
let viewportW = 800;
/** Cached scroller document rect geometry (refreshed with viewport metrics). */
let viewportClientLeft = 0;
let viewportClientTop = 0;
/** True once the host init message landed (block pre-init resize renders). */
let initReceived = false;
/** Data generation: bumped on every resetCache so stale slice/lines replies
 * from an older encoding/config/mode epoch are ignored. */
let dataGen = 0;
/** In-flight reqLines ranges (dedupe identical/covered windows, K1-c). */
let pendingTextReqs: { lo: number; hi: number }[] = [];
/** True once the very first lines window was requested (init gate). */
let initialLinesRequested = false;
/** Text slices for long lines: pending requests and request ids (R6). */
let sliceSeq = 0;
const sliceInflight = new Map<
  number,
  { id: number; start: number; end: number; startVis: number; gen: number }
>();
/** Loop brake (T12b P1-4): per line, the last identical slice window asked for
 * and how often. A selection wider than MAX_SLICE_CHARS can never be covered
 * by one reply — without a cap the request/drop/re-render cycle would spin
 * forever; after SLICE_REPEAT_REQUEST_LIMIT identical requests we stop and
 * toast instead of re-asking. */
const SLICE_REPEAT_REQUEST_LIMIT = 3;
const sliceRepeat = new Map<number, { start: number; end: number; count: number; toasted: boolean }>();
/** Per line, how many slice replies were dropped because they could not cover
 * the live selection; past SLICE_SEL_DROP_LIMIT the reply is applied anyway
 * (viewport keeps updating; the oversized selection is released with a toast).
 * Ordering vs the request brake (sliceRepeat): the brake fires FIRST on a
 * stable window (3rd identical request is swallowed before any reply drops),
 * so this apply-anyway path is only reachable when the window ALTERNATES
 * (e.g. viewport and selection pull in different directions). Both limits
 * must stay below any plausible retry cadence or the loop can reopen. */
const SLICE_SEL_DROP_LIMIT = 2;
const sliceSelDrops = new Map<number, number>();
/** Probe-visible count of applied lineSlice replies (test synchronization). */
let sliceRepliesApplied = 0;
/** Retry timer after a failed lines/slice reply (cleared on reset). */
let linesRetryTimer = 0;
/** True once any sliced (partial) long line was delivered: enables the mixed
 * wrap layout so sliced rows keep full virtual height even when wrapLines>0. */
let hasSlicedLines = false;
/** Total cached line text chars across lineCache (bounded, R6). */
let lineCacheChars = 0;
/** Optional render timing hook (set only by the test probe block). */
let renderProfiler:
  | {
      begin(): number;
      end(token: number, ms: number): void;
      /** Test-only renderCore stage boundary (D3 breakdown); undefined in prod. */
      mark?(id: number): void;
      /** Test-only per-render row counter (D3 breakdown); undefined in prod. */
      count?(id: number): void;
    }
  | undefined;
/** Optional post-render hook (test probe first-paint timeline); undefined in prod. */
let probeRenderHook: ((renderMs: number) => void) | undefined;
/** Pending search-hit reveal inside a sliced line (gotoOffset undisplayed tail). */
let pendingHitReveal: { line: number; start: number; end: number; gen: number } | null = null;
/** Worst-case estimated display columns over all loaded lines, used to give
 * nowrap mode the full horizontal scroll range on the first render (no growth
 * by repeatedly scrolling right, T12b item 3). */
let maxKnownLineCols = 0;
function noteEntryWidth(entry: LineEntry): void {
  let cols: number;
  if (entry.sliced) {
    cols = entrySliceStats(entry).totalCols;
  } else {
    cols = textColumns(entry.text + entrySuffixText(entry), wideColsPerChar, tabSize);
  }
  if (Number.isFinite(cols) && cols > maxKnownLineCols) maxKnownLineCols = cols;
}

/** Cached gutter width (px) used for nowrap full-line width estimates. */
let gutterWidthPx = DEFAULT_GUTTER_PX;
/** Scroll top used by the current render (gotoLine switches it to the target
 * before writing scroller.scrollTop, so the lines request is posted before a
 * layout flush on a still-unpainted large row — T12b K1/K2). */
let renderScrollTopOverride: number | null = null;
let renderScrollLeftCache: number | null = null;
function effectiveScrollTop(): number {
  return renderScrollTopOverride !== null ? renderScrollTopOverride : scroller.scrollTop;
}
function effectiveScrollLeft(): number {
  return renderScrollLeftCache !== null ? renderScrollLeftCache : scroller.scrollLeft;
}
/** Geometry of the last virtual render (used by pointer hit-testing without
 * re-reading layout, T12b K2-b). */
interface RenderGeom {
  first: number;
  baseTop: number;
  translateY: number;
  lo: number;
  hi: number;
}
let lastRenderGeom: RenderGeom | null = null;
/** Fine wheel position: viewport top is `fineIntra` natural screen px below
 * the top of `fineLine`. null = derive from scroller.scrollTop. scrollTop is an
 * integer bounded by the ~33.5M px spacer, so in a large compressed file one
 * scrollTop px is hundreds of rows; the wheel tracks the exact screen-pixel
 * position here and only writes the nearest scrollTop for the scrollbar. */
let fineLine: number | null = null;
let fineIntra = 0;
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
/** Sampled UTF-16 code units / text columns on loaded lines (wrap estimator). */
let wrapSampleBytes = 0;
let wrapSampleChars = 0;
let wrapSampleCols = 0;
/** Full rowTops rebuilds caused by a sample-statistics shift (probe metric). */
let statsRebuilds = 0;
/** Sample ratios baked into the materialized rowTops table (updated only
 * when sampling moves materially >2%, so small window churn does not reflow). */
let layoutSampleBytesPerChar = DEFAULT_BYTES_PER_CHAR;
let layoutSampleColsPerChar = DEFAULT_COLS_PER_CHAR;
const lineSamples = new Map<number, { bytes: number; chars: number; cols: number }>();
/** Live ASCII cell width in px, measured with the font metrics. */
let asciiCellPx = ASCII_WIDTH_FALLBACK_PX;
/** Live font glyph widths: one ASCII cell and one wide CJK cell in columns. */
let wideColsPerChar = WIDE_WIDTH_RATIO_FALLBACK;
/** Lines whose measured rendered height exceeds the estimated box. */
const visOverrides = new Map<number, number>();
let wrapMeasureTimer = 0;
/** Force the next render to measure every rendered row's real columns/height. */
let wrapMeasureAll = true;
let wrapMeasureInProgress = false;
const pendingWrapMeasureLines = new Set<number>();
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
  fineLine: number | null;
  fineIntra: number;
}
let binaryRowMap: BinaryRowMap | undefined;
/** Test-only hook (T11c probe): reports each selection flush duration in ms
 * for frame-cost accounting. Undefined in normal operation. */
let binarySelFlushProbe: ((durationMs: number) => void) | undefined;

const lineCache = new Map<number, LineEntry>();
const tokenCache = new Map<number, { text: string; tokens: Token[] }>();
const rowEls = new Map<number, { root: HTMLElement; ln: HTMLElement; ct: HTMLElement }>();
/** Reverse root → line map for selection/order logic (text rows only). */
const rowLineByRoot = new WeakMap<Element, number>();
/** Last rendered content signature per row root (scroll-frame skip guard). */
interface RowRenderSig {
  missing: boolean;
  text: string;
  total: number;
  offset: number;
  hit: boolean;
  markKey: string;
  editing: boolean;
  editorOpen: boolean;
  syntax: string;
  encoding: string;
  reloadCount: number;
  sliced: boolean;
  sliceStart: number;
  sliceEnd: number;
  sliceRev: number;
}
const rowRenderSig = new WeakMap<HTMLElement, RowRenderSig>();
/** Text-selection drag/layout deferral (content width + scrollLeft wait for pointerup). */
let textDragActive = false;
let textDragWidthDeferred = false;
let textDragResetDeferred = false;
let textDragPointerId: number | null = null;
let textDragFlushTimer = 0;
interface PendingWrapNav {
  line: number;
  gen: number;
  frac: number;
}
let interactionGen = 0;
function bumpInteractionGen(): void {
  interactionGen++;
}
let pendingReloadWrapAnchor: PendingWrapNav | null = null;
/** Far gotoLine/gotoOffset target not yet materialized in rowTops: re-anchor
 * once the batch that materializes its slot lands (estimate drift guard). */
let pendingWrapJumpLine: PendingWrapNav | null = null;
/** Mode-switch location: byte offset carried by init; resolved from the first
 * lines batch that proves the containing line, then verified once after the
 * background scan finishes while the user has not interacted (interactionGen). */
interface PendingInitialLocate {
  offset: number;
  gen: number;
  located: boolean;
  correcting: boolean;
  /** True when positioned from a scanning-index estimate (needs post-scan correction). */
  estimated: boolean;
}
let pendingInitialLocate: PendingInitialLocate | null = null;
/** Waiting for the host to resolve a top-line start offset (uncached row). */
interface PendingModeLocate {
  target: 'text' | 'binary';
  line: number;
}
let pendingModeLocate: PendingModeLocate | null = null;
let pendingSelRestore: SavedSel | null = null;
/** performance.now() of the last pendingSelRestore save: a native collapse
 * right after a slice rebuild is the restore mechanism working, not the user
 * clearing the selection — the selectionchange sweep only drops stale saves
 * after this grace window (T12b P1-15). */
let pendingSelRestoreSavedAt = -1;
const PENDING_SEL_GRACE_MS = 300;
let probeReadyAt = -1;
let probeInitAt = -1;
let probeFirstLinesAt = -1;
/** User-initiated scroll/goto supersedes any queued wrap re-anchor. */
function invalidatePendingWrapNavigation(): void {
  bumpInteractionGen();
  pendingReloadWrapAnchor = null;
  pendingWrapJumpLine = null;
  const hadPending = pendingInitialLocate !== null || pendingModeLocate !== null || modeSwitchEstimated;
  pendingInitialLocate = null;
  pendingModeLocate = null;
  modeSwitchEstimated = false;
  if (hadPending) updateToolbar();
}
const USER_SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
]);
let appliedMaxChars = -1;
/** Binary row data: fetched slices with pending edits already applied. */
const rowCache = new Map<number, BinaryRowJson>();
/** Per-row render signature (K3 anti-flicker): fillBinaryRow rebuilds a row's
 * cells only when this signature changes; identical content keeps its DOM. */
const binaryRowSigs = new Map<number, string>();
/** Optimistic-edit counter per cached row object: applyLocalBinaryEdit mutates
 * bytes in place, so object identity alone cannot detect the change. */
const binaryRowVers = new WeakMap<BinaryRowJson, number>();
/** Bumped on every hitSet mutation: per-row signatures must invalidate when
 * search highlights appear/disappear without a data change. */
let hitSetVersion = 0;

// ---- DOM skeleton (host HTML provides the placeholder divs) ----
const toolbar = document.getElementById('toolbar') as HTMLElement;
const scroller = document.getElementById('scroller') as HTMLElement;
const spacer = document.getElementById('spacer') as HTMLElement;
const rowsEl = document.getElementById('rows') as HTMLElement;
const statusBar = document.getElementById('status') as HTMLElement;
const dialogLayer = document.getElementById('dialogLayer') as HTMLElement;
const toastLayer = document.getElementById('toastLayer') as HTMLElement;
/** Classifies DOM scroll events as programmatic (expected) or user-initiated. */
const scrollTracker = createScrollTracker(scroller.scrollTop, scroller.scrollLeft);
/** Probe-visible count of scroll events classified as user-initiated. */
let userScrollCount = 0;
function setScrollerTop(value: number): void {
  if (!Number.isFinite(value)) return;
  // Any explicit navigation/restore leaves fine wheel mode: scrollTop becomes
  // the source of truth again.
  clearFinePos();
  const beforeTop = scroller.scrollTop;
  const beforeLeft = scroller.scrollLeft;
  scroller.scrollTop = Math.max(0, value);
  const afterTop = scroller.scrollTop;
  const afterLeft = scroller.scrollLeft;
  if (Math.abs(afterTop - beforeTop) > 0.01 || Math.abs(afterLeft - beforeLeft) > 0.01) {
    scrollTracker.markProgrammatic(afterTop, afterLeft);
  }
}
function setScrollerLeft(value: number): void {
  if (!Number.isFinite(value)) return;
  const beforeTop = scroller.scrollTop;
  const beforeLeft = scroller.scrollLeft;
  scroller.scrollLeft = Math.max(0, value);
  const afterTop = scroller.scrollTop;
  const afterLeft = scroller.scrollLeft;
  if (Math.abs(afterTop - beforeTop) > 0.01 || Math.abs(afterLeft - beforeLeft) > 0.01) {
    scrollTracker.markProgrammatic(afterTop, afterLeft);
  }
}

/** Refresh cached viewport metrics (only called outside render: init, resize,
 * zoom/font/config, toolbar updates, ResizeObserver). */
function refreshViewportMetrics(): void {
  const h = scroller.clientHeight;
  const w = scroller.clientWidth;
  if (h > 0) viewportH = h;
  if (w > 0) viewportW = w;
  const r = scroller.getBoundingClientRect();
  viewportClientLeft = r.left;
  viewportClientTop = r.top;
}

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

const modeToggleBtn = mkBtn('', 'secondary mode-toggle');
const searchBtn = mkBtn('', 'secondary');
const editBtn = mkBtn('', 'secondary cat-edit');
const saveBtn = mkBtn('', 'secondary cat-edit');
const copyHexBtn = mkBtn('', 'secondary cat-copy');
const copyTextBtn = mkBtn('', 'secondary cat-copy');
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
/** Group separators (K8): thin vertical rules between toolbar button groups. */
function mkSep(): HTMLSpanElement {
  const s = document.createElement('span');
  s.className = 'sep';
  return s;
}
const sepAfterMode = mkSep(); // mode toggle | everything else
const sepAfterView = mkSep(); // view tools | edit/save
const sepAfterEdit = mkSep(); // edit/save | copy (binary only)
const sepAfterCopy = mkSep(); // copy | encoding (binary only)
toolbar.append(
  modeToggleBtn,
  sepAfterMode,
  searchBtn,
  wrapBtn,
  sepAfterView,
  editBtn,
  saveBtn,
  sepAfterEdit,
  copyHexBtn,
  copyTextBtn,
  sepAfterCopy,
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
  modeToggleBtn.disabled = pendingModeLocate !== null;
  modeToggleBtn.textContent = pendingModeLocate
    ? STR.modeSwitchLocating
    : binaryMode
      ? STR.switchToText
      : STR.switchToHex;
  modeToggleBtn.title = pendingModeLocate
    ? STR.modeSwitchLocating
    : binaryMode
      ? STR.switchToTextTitle
      : STR.switchToHexTitle;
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
/** Top visible row's start byte offset: hex row × bytesPerRow, or the top
 * text line's start when known (loaded cache wins, then the wrap offset table).
 * `null` means unknown — fast scroll ahead of the fetched batch / before any
 * wrap offsets exist — and must be resolved via the host before switching. */
function topByteOffsetForSwitch(): number | null {
  const first = Math.max(0, firstVisible());
  if (binaryMode) return byteOffsetOfRow(first, bytesPerRow);
  const cached = lineCache.get(first)?.offset;
  if (typeof cached === 'number' && Number.isFinite(cached) && cached >= 0) return cached;
  const tracked = first < lineOffsets.length ? lineOffsets[first] : -1;
  return tracked >= 0 ? tracked : null;
}

/** Byte offset inside the top text line when the viewport cuts through it in
 * wrap mode (0 when the line starts at the viewport top / non-wrapped mode). */
function topLineInnerByteOffset(line: number): number {
  if (binaryMode) return 0;
  const top = fineLine !== null ? naturalTopOfLine(fineLine) + fineIntra : scroller.scrollTop;
  let lineTop: number;
  let lineHeight: number;
  if (fullWrap) {
    const r = rowEls.get(line);
    if (!r) return 0;
    lineTop = r.root.offsetTop;
    lineHeight = r.root.offsetHeight;
  } else {
    if (!wrapPerLine() || line < 0 || line >= rowTops.length) return 0;
    lineTop = rowTops[line];
    const nextTop = line + 1 < rowTops.length ? rowTops[line + 1] : undefined;
    lineHeight =
      nextTop !== undefined && nextTop > lineTop
        ? nextTop - lineTop
        : Math.max(unitRowH, visLinesAt(line) * unitRowH);
  }
  if (!(lineHeight > 0)) return 0;
  const into = top - lineTop;
  if (!(into > 0.5) || into >= lineHeight) return 0;
  const entry = lineCache.get(line);
  if (!entry) return 0;
  const tableOff = line < lineOffsets.length ? lineOffsets[line] : -1;
  const nextOff = line + 1 < lineOffsets.length ? lineOffsets[line + 1] : -1;
  let lineBytes = tableOff >= 0 && nextOff > tableOff ? nextOff - tableOff : -1;
  if (!(lineBytes > 0)) {
    lineBytes = entry.total >= 0 ? Math.max(entry.total, entry.text.length) : entry.text.length;
  }
  if (!(lineBytes > 0)) return 0;
  const approx = Math.floor((into / lineHeight) * lineBytes);
  return Math.max(0, Math.min(lineBytes - 1, approx));
}

function sendModeToggle(
  target: 'text' | 'binary',
  topLine: number,
  topByteOffset: number,
  innerOffset: number,
  exact = true,
): void {
  const msg: ToggleModeMsg = {
    type: 'toggleMode',
    target,
    topByteOffset,
    dirty: dirtyFlag,
    topLine,
    topLineInnerOffset: innerOffset,
    ...(exact ? {} : { topByteOffsetExact: false }),
  };
  vscode.postMessage(msg);
}

/** Toolbar button + host command entry: commit any open inline edit first so
 * the host sees it, then report target/top line/offset via toggleMode. If the
 * top line's start offset is not known yet, ask the host for it by line number
 * and keep a locating hint on the button; never send a made-up 0. */
function requestModeSwitch(target: 'text' | 'binary'): void {
  const wasEditing = editingLine >= 0;
  if (wasEditing) commitEdit();
  const line = Math.max(0, firstVisible());
  const offset = topByteOffsetForSwitch();
  if (offset === null) {
    pendingModeLocate = { target, line };
    updateToolbar();
    vscode.postMessage({ type: 'lineOffsetRequest', line, mode: binaryMode ? 'binary' : 'text' });
    return;
  }
  pendingModeLocate = null;
  sendModeToggle(target, line, offset, topLineInnerByteOffset(line), true);
}

/** True when a batch's offsets prove `offset` starts inside line `idx` of the
 * batch (not merely beyond the last known line of a partial window). A single
 * trailing line needs EOF evidence (scan done + last line + offset < size). */
function batchContainsOffset(msg: LinesMsg, idx: number, offset: number): boolean {
  if (idx < 0 || idx >= msg.offsets.length) return false;
  const start = msg.offsets[idx];
  if (!(typeof start === 'number' && Number.isFinite(start) && start >= 0 && start <= offset)) return false;
  if (idx < msg.offsets.length - 1) {
    const next = msg.offsets[idx + 1];
    return typeof next === 'number' && Number.isFinite(next) && next > offset;
  }
  const line = msg.firstLine + idx;
  return (
    msg.scanDone &&
    line >= msg.totalLines - 1 &&
    typeof size === 'number' &&
    Number.isFinite(size) &&
    offset < size
  );
}

function requestInitialCorrection(p: PendingInitialLocate): void {
  p.correcting = true;
  const msg: Record<string, unknown> = {
    type: 'reqLinesAtOffset',
    offset: p.offset,
    count: LOCATE_LINES_BATCH,
    initialLocate: true,
    mode: 'text',
  };
  appendSliceCharsFields(msg);
  vscode.postMessage(msg);
}

/** Position the viewport on a located line (programmatic write, wrap anchor). */
function scrollToLocatedLine(line: number, gen: number): void {
  updateSpacerHeight();
  setScrollerTop(scrollToY(line));
  pendingReloadWrapAnchor = null;
  pendingWrapJumpLine =
    wrapPerLine() && line < WRAP_TRACK_MAX && line >= rowTops.length
      ? { line, gen, frac: 0 }
      : null;
}

/** Binary-search the restored text viewport offset in a processed lines batch. */
function advancePendingInitialLocate(msg: LinesMsg): void {
  const p = pendingInitialLocate;
  if (!p) return;
  if (p.gen !== interactionGen) {
    pendingInitialLocate = null;
    return;
  }
  if (p.correcting) {
    // Correction reply covers the offset's line: verify containment by offsets.
    const idx = lineForByteOffset(msg.offsets, p.offset);
    if (!batchContainsOffset(msg, idx, p.offset)) return;
    // Clear the estimate label BEFORE scrolling: the toolbar may reflow when
    // the label disappears, and scrollToY reads clientHeight — scrolling
    // first would land with the old viewport height and drift after reflow.
    pendingInitialLocate = null;
    modeSwitchEstimated = false;
    updateToolbar();
    scrollToLocatedLine(msg.firstLine + idx, p.gen);
    return;
  }
  if (p.estimated) return; // positioned from estimate; wait for scanDone correction
  if (p.located) return;
  const idx = lineForByteOffset(msg.offsets, p.offset);
  if (!batchContainsOffset(msg, idx, p.offset)) return;
  const line = msg.firstLine + idx;
  p.located = true;
  p.estimated = false;
  scrollToLocatedLine(line, p.gen);
  // Exact line from real offsets: no redundant post-scan correction.
  pendingInitialLocate = null;
  modeSwitchEstimated = false;
}

/** All lines are cached in fullWrap: binary-search the line containing offset. */
function fullWrapLineForOffset(offset: number): number {
  let lo = 0;
  let hi = Math.max(0, totalLines - 1);
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const entry = lineCache.get(mid);
    if (entry && entry.offset <= offset) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found < 0 ? 0 : found;
}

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
modeToggleBtn.addEventListener('click', () => requestModeSwitch(binaryMode ? 'text' : 'binary'));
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
    vscode.postMessage({ type: 'gotoOffsetRequest', offset: off, mode: 'binary' });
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
    return;
  }
  // Read-only browsing cursor (K6): arrows move it exactly like the edit-mode
  // byte cursor, but never touch data, dirty state or the live selection.
  let roHandled = true;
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
    default:
      roHandled = false;
  }
  if (roHandled) {
    e.preventDefault(); // the cursor owns the arrows; ensureBinaryRowVisible scrolls instead
    ensureBinaryRowVisible(rowOfByte(cursor.byte, bytesPerRow));
    render();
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
/** Measure the live monospace font: one ASCII cell and one wide CJK glyph. */
function measureCharMetrics(): { ascii: number; wide: number } {
  const m = document.createElement('span');
  m.style.cssText =
    'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;font:inherit;';
  document.body.appendChild(m);
  m.textContent = 'M'.repeat(100);
  const ascii = m.offsetWidth / 100;
  m.textContent = '汉'.repeat(100);
  const wide = m.offsetWidth / 100;
  m.remove();
  const a = ascii > 0 ? ascii : ASCII_WIDTH_FALLBACK_PX;
  asciiCellPx = a;
  return { ascii: a, wide: wide > 0 ? wide : a * WIDE_WIDTH_RATIO_FALLBACK };
}

/** Wrap column budget from the rendered .ct width (the gutter .ln is already
 * excluded by the flex row). Falls back to viewport minus a measured gutter
 * before the first row exists. Loaded rows later replace the estimate with
 * measured rendered columns, so no fixed safety multiplier is applied here. */
function computeEffectiveChars(): number {
  const metrics = measureCharMetrics();
  wideColsPerChar = Math.max(
    WIDE_WIDTH_RATIO_MIN,
    Math.min(WIDE_WIDTH_RATIO_MAX, metrics.wide / metrics.ascii),
  );
  asciiCellPx = metrics.ascii;
  let ctW = 0;
  let gutter = 0;
  for (const [, r] of rowEls) {
    if (ctW <= 0) ctW = r.ct.clientWidth;
    if (gutter <= 0) gutter = r.ln.getBoundingClientRect().width || r.ln.offsetWidth;
  }
  const scW = scroller.clientWidth || 800;
  if (!(ctW > 0) || ctW > scW) {
    ctW = Math.max(
      MIN_CONTENT_WIDTH_FALLBACK_PX,
      scW - (gutter > 0 ? gutter : DEFAULT_GUTTER_PX),
    );
  }
  const charsPerLine = Math.max(MIN_CHARS_PER_LINE, Math.floor(ctW / metrics.ascii));
  return Math.max(MIN_EFFECTIVE_CHARS, charsPerLine);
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
/** Manual wrapLines keeps uniform fixed-row drawing, except when the file
 * contains sliced long lines: those rows always get their full virtual wrap
 * height so their tail stays reachable (T12b item 4). */
function wrapPerLine(): boolean {
  return wordWrap && !fullWrap && (wrapLines === 0 || hasSlicedLines);
}

/** Display columns available per visual line (same column unit everywhere). */
function maxWrapDisplayCols(): number {
  const factor = Math.max(
    MAX_DISPLAY_COLS_PER_CHAR,
    wideColsPerChar,
    layoutSampleColsPerChar,
  );
  return maxChars > 0 ? maxChars * factor : Number.POSITIVE_INFINITY;
}

function visForDisplayCols(displayCols: number): number {
  return visLinesOf(displayCols, effectiveChars, maxChars, maxWrapDisplayCols());
}

/** Tail estimate: single unknown-line estimator shared by rebuild and suffix
 * paths. Uses the running sample average (running during rebuild, global
 * otherwise) and falls back to the maxChars display budget until samples land. */
function unknownVisEstimate(): number {
  if (wrapLines > 0) return Math.max(1, Math.min(100, wrapLines));
  if (visCount > 0) return Math.max(1, Math.round(visSum / visCount));
  return Math.max(1, visForDisplayCols(maxDisplayLength()));
}

/** Row height of the estimated segment and unknown lines, in px. */
function estRowH(): number {
  return unitRowH * unknownVisEstimate();
}

/** Display-column budget of a fully loaded line (host truncates to maxChars
 * code units, shown at the encoding's sampled display width). */
function maxDisplayLength(): number {
  // Unknown-line fallback estimate: unlimited display still uses the legacy
  // nominal budget so unseen lines never allocate giant boxes (first screen
  // keeps requesting a full viewport of rows, and tail estimates stay sane).
  const estimateCap = maxChars === 0 ? MAX_LINE_DISPLAY_CHARS_DEFAULT : maxChars;
  return displayLengthOfLine(
    WALK_BYTE_CAP,
    estimateCap,
    encoding,
    sampleBytesPerChar(),
    sampleColsPerChar(),
  );
}

function sampleBytesPerChar(): number {
  return layoutSampleBytesPerChar;
}

function sampleColsPerChar(): number {
  return layoutSampleColsPerChar;
}

type CharEncodingFamily = 'single' | 'utf16' | 'multibyte';

function encodingFamily(): CharEncodingFamily {
  if (encoding === 'windows-1252' || encoding === 'iso-8859-1' || encoding === 'ascii') {
    return 'single';
  }
  if (encoding === 'utf16le' || encoding === 'utf16be') return 'utf16';
  return 'multibyte';
}

interface SliceStats {
  totalChars: number;
  totalCols: number;
  colsPerChar: number;
  bytesPerChar: number;
}

/** Consistent char/column/byte estimates for a sliced entry. Fixed-width codecs
 * derive exact char counts from contentBytes; multibyte codecs use the host's
 * correctable total estimate and the delivered prefix's measured glyph width
 * (removes the ~1.5× UTF-8 heuristic bias). */
function entrySliceStats(entry: LineEntry): SliceStats {
  const fam = encodingFamily();
  const bytes = Math.max(0, entry.contentBytes ?? 0);
  let colsPerChar = entry.colsPerChar;
  if (entry.text.length > 0) {
    // Memoize textColumns on the entry: it scans the slice codepoint-by-codepoint
    // and entrySliceStats runs several times per sliced row per render.
    const cache = entry.sliceColsCache;
    let measuredCols: number;
    if (cache && cache.text === entry.text && cache.wide === wideColsPerChar && cache.tab === tabSize) {
      measuredCols = cache.value;
    } else {
      const measured = textColumns(entry.text, wideColsPerChar, tabSize) / entry.text.length;
      measuredCols = Number.isFinite(measured) && measured > 0 ? Math.max(0.25, Math.min(4, measured)) : 0;
      entry.sliceColsCache = { text: entry.text, wide: wideColsPerChar, tab: tabSize, value: measuredCols };
    }
    if (measuredCols > 0) colsPerChar = measuredCols;
  }
  if (colsPerChar === undefined) {
    colsPerChar =
      fam === 'single'
        ? 1
        : fam === 'utf16'
          ? Math.max(1, Math.min(2, wideColsPerChar || 2))
          : Math.max(1, Math.min(2, sampleColsPerChar()));
  }
  let totalChars: number;
  if (fam === 'single') {
    totalChars = bytes > 0 ? bytes : Math.max(0, entry.total);
  } else if (fam === 'utf16') {
    totalChars = Math.floor(bytes / 2);
    if (totalChars <= 0 && entry.total > 0) totalChars = entry.total;
  } else if (entry.total >= 0) {
    totalChars = entry.total;
  } else if (bytes > 0 && entry.text.length > 0) {
    const bpc = Math.max(0.25, entry.bytesPerChar ?? sampleBytesPerChar());
    totalChars = Math.max(entry.text.length, Math.round(bytes / bpc));
  } else {
    totalChars = Math.max(0, entry.total);
  }
  if (!(totalChars > 0)) totalChars = Math.max(1, entry.text.length);
  const bytesPerChar =
    bytes > 0 && totalChars > 0
      ? bytes / totalChars
      : entry.bytesPerChar ?? (fam === 'single' ? 1 : fam === 'utf16' ? 2 : sampleBytesPerChar());
  return {
    totalChars,
    totalCols: Math.max(0, totalChars * colsPerChar),
    colsPerChar,
    bytesPerChar,
  };
}

/** Measured width of the rendered line-number gutter (0 = no row yet). */
function measureGutterWidthPx(): number {
  for (const [, r] of rowEls) {
    const w = r.ln.getBoundingClientRect().width || r.ln.offsetWidth;
    if (w > 0) return w;
  }
  return 0;
}

/** Freeze the prefix-derived glyph/byte stats onto an entry (called when a
 * slice batch/reply lands, never per render). */
function refreshEntrySliceStats(entry: LineEntry): void {
  if (!entry.sliced) return;
  const st = entrySliceStats(entry);
  entry.colsPerChar = st.colsPerChar;
  entry.bytesPerChar = st.bytesPerChar;
  delete entry.cols;
}

function entryTotalVis(entry: LineEntry): number {
  if (entry.tailVis !== undefined && entry.tailVis > 0) return Math.max(1, entry.tailVis);
  const st = entrySliceStats(entry);
  return Math.max(1, visForDisplayCols(st.totalCols));
}

/** Suffix rendered after truncated lines (same text fillRow appends). */
function entrySuffixText(entry: LineEntry): string {
  if (entry.sliced || maxChars === 0) return '';
  if (entry.total > entry.text.length) {
    return STR.moreFmt.replace('{n}', String(entry.total - entry.text.length));
  }
  if (entry.total < 0 && entry.text.length >= maxChars) return '…';
  return '';
}

/** Display columns of a loaded line's text (cached on the lineCache entry so
 * eviction drops it; measured DOM columns replace the nominal estimate). */
function displayedColumnsOfEntry(i: number, entry: LineEntry): number {
  if (entry.cols !== undefined) return entry.cols;
  if (entry.sliced) {
    const cols = entrySliceStats(entry).totalCols;
    entry.cols = cols;
    return cols;
  }
  const cols = textColumns(entry.text + entrySuffixText(entry), wideColsPerChar, tabSize);
  entry.cols = cols;
  return cols;
}

function invalidateEntryColumns(): void {
  for (const entry of lineCache.values()) {
    delete entry.cols;
    delete entry.measuredLines;
    delete entry.preMeasureVis;
    // Sliced-line placement is derived from the column budget too: keeping
    // sliceTopVis/tailVis/sliceMeasured* from the previous layout puts long
    // lines at stale offsets and lets sliceCoversVisibleBand short-circuit on
    // a measurement that no longer matches (T12b P1-9).
    delete entry.sliceTopVis;
    delete entry.sliceMeasuredLines;
    delete entry.sliceMeasuredRev;
    delete entry.sliceCharsPerVis;
    delete entry.tailVis;
  }
}

/** Raw bytes from line i's start to the next line start (or EOF), -1 unknown. */
function rawSpanBytesAt(i: number): number {
  const o = lineOffsets[i];
  if (o === undefined || o < 0) return -1;
  const next = lineOffsets[i + 1];
  if (next !== undefined && next >= 0 && next > o) return next - o;
  if (i === totalLines - 1 && size > o) return size - o;
  return -1;
}

/** Estimated display columns of line i: exact from loaded text when present,
 * otherwise encoding-aware from the raw byte span (terminator excluded). */
function lineDisplayLengthAt(i: number): number {
  const entry = lineCache.get(i);
  if (entry) return displayedColumnsOfEntry(i, entry);
  const span = rawSpanBytesAt(i);
  if (span < 0) return -1;
  return displayLengthOfLine(span, maxChars, encoding, sampleBytesPerChar(), sampleColsPerChar());
}

function visWithOverride(i: number, base: number): number {
  const ov = visOverrides.get(i);
  return ov !== undefined && ov > base ? ov : base;
}

/** One-way pre-measure estimator for a loaded row (greedy word-wrap columns). */
function estimatedVisForEntry(entry: LineEntry): number {
  if (entry.preMeasureVis !== undefined) return entry.preMeasureVis;
  const lines = Math.max(
    1,
    wrapLineCount(entry.text + entrySuffixText(entry), effectiveChars, wideColsPerChar, tabSize),
  );
  // Keep the pre-measure estimate conservative: real glyph metrics/font
  // fallback can need one extra visual line for multi-line rows.
  entry.preMeasureVis = lines > 1 ? lines + 1 : lines;
  return entry.preMeasureVis;
}

/** Base visual lines for line i before the one-way override: measured rendered
 * lines when the line was rendered, otherwise the column/encoding estimator. */
function baseVisForLine(i: number): number {
  const entry = lineCache.get(i);
  if (entry?.sliced) return entryTotalVis(entry);
  if (wrapLines > 0) return Math.max(1, Math.min(100, wrapLines));
  if (entry?.measuredLines !== undefined) return Math.max(1, entry.measuredLines);
  if (entry) return estimatedVisForEntry(entry);
  const len = lineDisplayLengthAt(i);
  return len >= 0 ? visForDisplayCols(len) : unknownVisEstimate();
}

function currentVisEstimate(i: number): number {
  return visWithOverride(i, baseVisForLine(i));
}

/** Visual lines allocated to line i from the SAME rowTops table the scroll
 * mapping reads (rowBoxH is the table's slot height, never a separate guess). */
function visLinesAt(i: number): number {
  return Math.max(1, Math.round(rowBoxH(i) / unitRowH));
}

/** Box height of line i in px: the rowTops slot difference in per-line wrap.
 * The last tracked line has no stored next top, so its slot height comes from
 * the same estimator that built rowTops. Lines beyond WRAP_TRACK_MAX still
 * honor the independent per-line override table. */
function rowBoxH(i: number): number {
  if (!wrapPerLine()) return rowH;
  if (i >= 0 && i + 1 < rowTops.length) {
    return Math.max(unitRowH, rowTops[i + 1] - rowTops[i]);
  }
  if (i >= 0 && i < rowTops.length) {
    return Math.max(unitRowH, unitRowH * currentVisEstimate(i));
  }
  if (i >= 0) {
    const base = baseVisForLine(i);
    const v = visWithOverride(i, base);
    if (v >= 1) return Math.max(unitRowH, unitRowH * v);
  }
  return Math.max(unitRowH, estRowH());
}

/** True when a queued navigation/correction could be clobbered by a layout
 * scroll clamp; only then is reading scroller scroll positions worth the
 * forced layout in updateSpacerHeight. */
function hasPendingPendingNavigation(): boolean {
  return (
    pendingReloadWrapAnchor !== null ||
    pendingWrapJumpLine !== null ||
    pendingInitialLocate !== null ||
    pendingModeLocate !== null
  );
}

/** Write the fullWrap zero-height spacer and keep both height trackers in
 * sync (the CSS !important hides it, but leaving stale spacerH behind made a
 * later wrap-off updateSpacerHeight think the virtual height was unchanged). */
function setSpacerZero(): void {
  spacerH = 0;
  spacerDomH = 0;
  spacer.style.height = '0px';
}

function updateSpacerHeight(): void {
  if (fullWrap) return;
  const nextH = wrapPerLine()
    ? wrapSpacerHeight(rowTops, estRowH(), totalLines, WRAP_SPACER_MAX, lastLineSlotPx())
    : spacerHeight(totalLines, rowH, SPACER_MAX);
  // Compare the height actually written to the DOM (not only the logical
  // spacerH) so a fullWrap zero-height spacer cannot mask a needed rewrite.
  if (nextH === spacerDomH) return; // avoids forcing layout on unchanged scans
  const track = hasPendingPendingNavigation();
  const beforeTop = track ? scroller.scrollTop : 0;
  const beforeLeft = track ? scroller.scrollLeft : 0;
  spacerH = nextH;
  spacerDomH = nextH;
  spacer.style.height = `${spacerH}px`;
  if (!track) return;
  // Shrinking the spacer (e.g. the scan refining totalLines) makes the DOM
  // clamp scrollTop; that layout-induced move is programmatic, not a user
  // scroll, so it must not invalidate a pending post-scan correction.
  const afterTop = scroller.scrollTop;
  const afterLeft = scroller.scrollLeft;
  if (Math.abs(afterTop - beforeTop) > 0.01 || Math.abs(afterLeft - beforeLeft) > 0.01) {
    scrollTracker.markProgrammatic(afterTop, afterLeft);
  }
}

/** Rebuild every rowTops entry from lineOffsets + current estimates. */
function rebuildWrapTopsFromState(): void {
  visSum = 0;
  visCount = 0;
  let acc = 0;
  for (let i = 0; i < lineOffsets.length; i++) {
    rowTops[i] = acc;
    const len = lineDisplayLengthAt(i);
    const base = baseVisForLine(i);
    const v = visWithOverride(i, base);
    acc += unitRowH * v;
    const entry = lineCache.get(i);
    if (len >= 0 && !entry?.sliced) {
      visSum += v;
      visCount++;
    }
  }
  rowTops.length = lineOffsets.length;
}

/** O(W) rebuild for metric changes (zoom / resize / mode switch): recompute
 * every visual-line count from the stored offsets, then the prefix sums. */
function rebuildWrapLayout(): void {
  effectiveChars = computeEffectiveChars();
  visOverrides.clear();
  invalidateEntryColumns();
  wrapMeasureAll = true;
  rebuildWrapTopsFromState();
}

/** Evict the oldest sample to keep the adaptive sample window bounded. */
function evictOldestLineSample(): void {
  const first = lineSamples.keys().next();
  if (first.done) return;
  const old = lineSamples.get(first.value);
  if (!old) return;
  wrapSampleBytes -= old.bytes;
  wrapSampleChars -= old.chars;
  wrapSampleCols -= old.cols;
  lineSamples.delete(first.value);
}

/** Update adaptive byte/char + columns/char samples for one loaded line.
 * The sample window rolls with the scrolled lines instead of freezing after
 * the first budget: newest visible lines enter and oldest samples leave. */
function recomputeSampleForLine(i: number): void {
  const prev = lineSamples.get(i);
  if (prev) {
    wrapSampleBytes -= prev.bytes;
    wrapSampleChars -= prev.chars;
    wrapSampleCols -= prev.cols;
    lineSamples.delete(i);
  }
  const span = rawSpanBytesAt(i);
  if (span < 0) return;
  const entry = lineCache.get(i);
  if (!entry || entry.text.length <= 0 || entry.sliced) return;
  // Total -1 (beyond fetch cap) or total > text.length (display-truncated) is
  // not representative of the full line's byte/char ratio.
  if (entry.total < 0 || entry.total !== entry.text.length) return;
  const bytes = contentBytesOf(span, encoding);
  if (bytes <= 0) return;
  const cols = displayedColumnsOfEntry(i, entry);
  const rec = { bytes, chars: entry.text.length, cols };
  while (lineSamples.size > 0 && wrapSampleChars + rec.chars > SAMPLE_CHAR_BUDGET) {
    evictOldestLineSample();
  }
  lineSamples.set(i, rec);
  wrapSampleBytes += rec.bytes;
  wrapSampleChars += rec.chars;
  wrapSampleCols += rec.cols;
}

interface ScrollAnchor {
  line: number;
  frac: number;
  /** Set when the anchor came from fine wheel mode: natural px below line top. */
  fineIntra?: number;
}

/** Scroll-space height of one line slot (handles compressed mapping). */
function scrollSpanOfLine(line: number): number {
  if (totalLines > 1 && line + 1 < totalLines) {
    return Math.max(1, scrollToY(line + 1) - scrollToY(line));
  }
  // Last line (and single-line files): the slot reaches the bottom of the
  // scroll range, not one unitRowH. Falling back to unitRowH made a tail
  // slice's anchor restore clamp frac to 1 and write scrollTop back to
  // lineTop+19 — yanking a bottom-scrolled viewport to the line top (T12b
  // P0-3). frac of the real slot restores proportionally, compressed regime
  // included (single-line files map the whole line onto the capped spacer).
  const slot = spacerH - scrollToY(line);
  return slot > 0 ? slot : Math.max(1, unitRowH);
}

/** Capture the current top line + fraction inside its slot so a rowTops
 * rewrite keeps the reader at the same place (compressed regime included). */
function captureScrollAnchor(): ScrollAnchor {
  if (fineLine !== null) {
    return { line: fineLine, frac: 0, fineIntra };
  }
  const line = firstVisible();
  const base = scrollToY(line);
  const slot = scrollSpanOfLine(line);
  return { line, frac: Math.max(0, Math.min(1, (effectiveScrollTop() - base) / slot)) };
}

function scrollTopForLineFrac(line: number, frac: number): number {
  if (line < 0 || line >= totalLines) return scroller.scrollTop;
  const base = scrollToY(line);
  const slot = scrollSpanOfLine(line);
  return Math.max(0, base + frac * slot);
}

function restoreScrollAnchor(a: ScrollAnchor | null): void {
  if (!a || a.line < 0 || a.line >= totalLines) return;
  if (a.fineIntra !== undefined) {
    setFinePos(a.line, a.fineIntra);
    return;
  }
  setScrollerTop(scrollTopForLineFrac(a.line, a.frac));
}

/** Rewrite the rowTops suffix from `from` using the current row heights. */
function rewriteWrapTopsSuffix(from: number): void {
  const n = lineOffsets.length;
  const start = Math.max(0, Math.min(from, n));
  if (start >= n) {
    rowTops.length = n;
    return;
  }
  let acc: number;
  if (start === 0) acc = 0;
  else if (start < rowTops.length) acc = rowTops[start];
  else acc = topOfLine(start, rowTops, estRowH());
  for (let i = start; i < n; i++) {
    rowTops[i] = acc;
    acc += unitRowH * currentVisEstimate(i);
  }
  rowTops.length = n;
}

/**
 * Incremental prefix update for a landed `lines` batch: store its offsets,
 * refresh the loaded-line ratio samples, then rewrite rowTops from the line
 * above the batch onward while keeping the prefix before it untouched.
 */
function ingestWrapOffsets(firstLine: number, offsets: number[]): void {
  const n = offsets.length;
  if (n <= 0 || !wrapPerLine() || firstLine < 0 || firstLine >= WRAP_TRACK_MAX) return;
  const anchor = captureScrollAnchor();
  const from = Math.max(0, firstLine - 1); // the line above gains its byte count
  const end = Math.min(firstLine + n, WRAP_TRACK_MAX);
  const oldLen = lineOffsets.length;
  const oldVis = new Map<number, number>();
  for (let i = from; i < end && i < oldLen; i++) {
    if (lineOffsets[i] < 0) continue;
    if (lineCache.get(i)?.sliced) continue; // huge line: not an average sample
    const len = lineDisplayLengthAt(i);
    if (len >= 0) oldVis.set(i, visWithOverride(i, baseVisForLine(i)));
  }
  while (lineOffsets.length < end) lineOffsets.push(-1);
  for (let i = firstLine; i < end; i++) {
    const off = offsets[i - firstLine];
    if (typeof off !== 'number' || !Number.isFinite(off) || off < 0) continue;
    const prev = lineOffsets[i];
    if (prev === undefined || prev < 0) lineOffsets[i] = off; // known offsets never regress
  }
  for (let i = from; i < end; i++) recomputeSampleForLine(i);
  if (wrapSampleChars > 0) {
    const liveBpc = wrapSampleBytes / wrapSampleChars;
    const liveCpc = wrapSampleCols / wrapSampleChars;
    const relDiff = (next: number, prev: number): number =>
      Math.abs(next - prev) / Math.max(1e-9, Math.abs(prev));
    const material =
      relDiff(liveBpc, layoutSampleBytesPerChar) > SAMPLE_RATIO_REBUILD_THRESHOLD ||
      relDiff(liveCpc, layoutSampleColsPerChar) > SAMPLE_RATIO_REBUILD_THRESHOLD;
    if (material) {
      layoutSampleBytesPerChar = liveBpc;
      layoutSampleColsPerChar = liveCpc;
      statsRebuilds++;
      rebuildWrapTopsFromState();
      updateSpacerHeight();
      restoreScrollAnchor(anchor);
      scheduleWrapMeasure();
      return;
    }
  }
  for (let i = from; i < end; i++) {
    const prev = oldVis.get(i);
    const len = lineDisplayLengthAt(i);
    const isSliced = lineCache.get(i)?.sliced === true;
    const next = len >= 0 && !isSliced ? visWithOverride(i, baseVisForLine(i)) : undefined;
    if (prev === undefined && next !== undefined) {
      visSum += next;
      visCount++;
    } else if (prev !== undefined && next === undefined) {
      visSum -= prev;
      visCount--;
    } else if (prev !== undefined && next !== undefined && next !== prev) {
      visSum += next - prev;
    }
  }
  // Rewrite from the first line whose slot height can change; the prefix
  // above it keeps its exact stored tops. Far jumps backfill unknown lines
  // densely with the current estimate (no undefined/NaN holes).
  let start: number;
  let acc: number;
  if (rowTops.length === 0) {
    start = 0;
    acc = 0;
  } else if (from < rowTops.length) {
    start = from;
    acc = rowTops[from];
  } else {
    const last = rowTops.length - 1;
    start = rowTops.length;
    acc = rowTops[last] + unitRowH * currentVisEstimate(last);
  }
  for (let i = start; i < lineOffsets.length; i++) {
    rowTops[i] = acc;
    acc += unitRowH * currentVisEstimate(i);
  }
  rowTops.length = lineOffsets.length;
  updateSpacerHeight();
  restoreScrollAnchor(anchor);
  scheduleWrapMeasure();
}

interface RowMeasure {
  lines: number;
  colsPx: number;
  cols: number;
  degraded: boolean;
}

/** Measure rendered visual line count and actual rendered column width
 * (sum of per-visual-line glyph extents / ASCII cell width) from the DOM. */
function measureRowLayout(r: { ct: HTMLElement }): RowMeasure {
  if (!r.ct.firstChild) return { lines: 0, colsPx: 0, cols: 0, degraded: false };
  try {
    const rg = document.createRange();
    rg.selectNodeContents(r.ct);
    const rects = rg.getClientRects();
    const valid: DOMRect[] = [];
    let minTop = Infinity;
    for (let i = 0; i < rects.length; i++) {
      const rc = rects[i];
      if (rc.width <= 0 && rc.height <= 0) continue;
      valid.push(rc);
      if (rc.top < minTop) minTop = rc.top;
    }
    if (valid.length === 0 || !Number.isFinite(minTop)) {
      return { lines: 0, colsPx: 0, cols: 0, degraded: false };
    }
    const unit = unitRowH > 0 ? unitRowH : 1;
    const rows = new Map<number, { left: number; right: number }>();
    for (const rc of valid) {
      const idx = Math.round((rc.top - minTop) / unit);
      const cur = rows.get(idx);
      if (!cur) rows.set(idx, { left: rc.left, right: rc.right });
      else {
        if (rc.left < cur.left) cur.left = rc.left;
        if (rc.right > cur.right) cur.right = rc.right;
      }
    }
    let colsPx = 0;
    for (const row of rows.values()) colsPx += Math.max(0, row.right - row.left);
    const cols =
      asciiCellPx > 0
        ? colsPx / asciiCellPx
        : textColumns(r.ct.textContent ?? '', wideColsPerChar, tabSize);
    return { lines: rows.size, colsPx, cols, degraded: false };
  } catch {
    degradationCounts.wrapMeasure++;
    return { lines: 0, colsPx: 0, cols: 0, degraded: true };
  }
}

/** Synchronously measure freshly rendered rows before paint: update the
 * entry's actual display columns and rowTops suffix once, so an under-
 * estimated first frame never paints clipped. */
function applyMeasuredWrapRows(candidates: Set<number>, all: boolean): void {
  if (!wrapPerLine() || wrapMeasureInProgress) return;
  if (textDragActive) {
    // Defer all wrap measurement while a text drag is active (T12b K2-a):
    // measuring rows mid-drag forces layout and stalls selection expansion.
    wrapMeasureAll = wrapMeasureAll || all;
    for (const line of candidates) pendingWrapMeasureLines.add(line);
    return;
  }
  const measuredLines = all ? Array.from(rowEls.keys()) : Array.from(candidates);
  let measurable = false;
  for (const line of measuredLines) {
    const entry = lineCache.get(line);
    if (entry && !entry.sliced && rowEls.get(line)?.ct.firstChild) {
      measurable = true;
      break;
    }
  }
  // Placeholder rows (entries not yet loaded) must not capture an anchor:
  // that reads scrollTop and forces a layout of unrelated dirty rows.
  if (!measurable) return;
  wrapMeasureInProgress = true;
  try {
    const anchor = captureScrollAnchor();
    let minChanged = Infinity;
    let anyChanged = false;
    for (const line of measuredLines) {
      if (line === editingLine) continue;
      const r = rowEls.get(line);
      if (!r) continue;
      const entry = lineCache.get(line);
      if (entry?.sliced) continue; // visible slice only — measure would be partial
      const m = measureRowLayout(r);
      if (m.lines <= 0 || !entry) continue;
      if (entry.preMeasureVis === undefined) entry.preMeasureVis = baseVisForLine(line);
      const oldVis = currentVisEstimate(line);
      entry.cols = Math.max(0, m.cols);
      entry.measuredLines = m.lines;
      visOverrides.delete(line);
      const newVis = currentVisEstimate(line);
      if (newVis !== oldVis) {
        if (line < lineOffsets.length && lineOffsets[line] >= 0) {
          visSum += newVis - oldVis;
        }
        anyChanged = true;
        if (line < minChanged) minChanged = line;
      }
    }
    if (!anyChanged) return;
    if (minChanged < lineOffsets.length) rewriteWrapTopsSuffix(minChanged);
    updateSpacerHeight();
    restoreScrollAnchor(anchor);
    if (wrapPerLine()) {
      const first = firstVisible();
      const baseTop = topOfLine(first, rowTops, estRowH());
      rowsEl.style.transform = `translateY(${renderTranslateY(first)}px)`;
      for (const [line, r] of rowEls) {
        // Parked selection-retained rows keep their off-screen position
        // until they re-enter the visible window (which unparks them).
        if (r.root.dataset.parked === '1') continue;
        positionTextRow(line, r, first, baseTop);
      }
    }
  } finally {
    wrapMeasureInProgress = false;
  }
}

function scheduleWrapMeasure(): void {
  if (!wrapPerLine()) return;
  if (wrapMeasureTimer) window.clearTimeout(wrapMeasureTimer);
  // Debounced settling measurement; setTimeout also runs in a backgrounded panel.
  wrapMeasureTimer = window.setTimeout(() => {
    wrapMeasureTimer = 0;
    checkWrapMeasuredHeights();
  }, WRAP_MEASURE_DEBOUNCE_MS);
}

/** Single-direction fallback guard: if real wrapped content is still taller
 * than the row box, raise only that line's visual lines (visible/new rows),
 * rewrite the rowTops suffix and keep the top line + intra-line offset. */
function checkWrapMeasuredHeights(): void {
  if (!wrapPerLine()) return;
  if (textDragActive) {
    scheduleWrapMeasure();
    return;
  }
  const lines = new Set<number>(pendingWrapMeasureLines);
  pendingWrapMeasureLines.clear();
  // Every rendered row is already in rowEls (render creates the visible
  // window); avoid visibleRange()/firstVisible() here — it reads scrollTop and
  // would force layout of unrelated dirty rows while only sliced/missing rows
  // are rendered (T12b K2-a).
  let measurable = false;
  for (const line of lines) {
    if (line === editingLine) continue;
    const entry = lineCache.get(line);
    if (entry && !entry.sliced && rowEls.get(line)?.ct.firstChild) {
      measurable = true;
      break;
    }
  }
  if (!measurable) {
    for (const line of rowEls.keys()) {
      if (line === editingLine) continue;
      const r = rowEls.get(line);
      if (r?.root.dataset.parked === '1') continue;
      const entry = lineCache.get(line);
      if (entry && !entry.sliced && rowEls.get(line)?.ct.firstChild) {
        lines.add(line);
        measurable = true;
      }
    }
  }
  if (!measurable) return;
  const corrections: { line: number; vis: number }[] = [];
  for (const line of lines) {
    if (line === editingLine) continue;
    if (lineCache.get(line)?.sliced) continue;
    const r = rowEls.get(line);
    if (!r) continue;
    const m = measureRowLayout(r);
    if (m.lines <= 0) continue;
    const alloc = Math.max(1, Math.round(rowBoxH(line) / unitRowH));
    if (m.lines > alloc) corrections.push({ line, vis: m.lines });
  }
  if (corrections.length === 0) return;
  corrections.sort((a, b) => a.line - b.line);
  const anchor = captureScrollAnchor();
  let minLine = Infinity;
  let changed = false;
  for (const c of corrections) {
    const oldVis = Math.max(1, Math.round(rowBoxH(c.line) / unitRowH));
    if (c.vis <= oldVis) continue;
    const prevOv = visOverrides.get(c.line);
    if (prevOv !== undefined && c.vis <= prevOv) continue;
    visOverrides.set(c.line, c.vis);
    const len = lineDisplayLengthAt(c.line);
    if (c.line < lineOffsets.length && len >= 0) {
      visSum += c.vis - oldVis;
      if (c.line < minLine) minLine = c.line;
    }
    changed = true;
  }
  if (!changed) return;
  if (minLine < lineOffsets.length) rewriteWrapTopsSuffix(minLine);
  updateSpacerHeight();
  restoreScrollAnchor(anchor);
  render();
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
  const prevMax = appliedMaxChars;
  appliedMaxChars = maxChars;
  visOverrides.clear();
  invalidateEntryColumns();
  // Column width depends on font metrics and the binary grid: mark it stale
  // here (resize/zoom/config/init all funnel through this writer).
  if (binaryMode) binaryWidthDirty = true;
  binaryGridGeomDirty = true;
  binaryGridGeom = undefined;
  binaryRowMap = undefined;
  // Font metrics must refresh on EVERY layout pass, not only the wrap path:
  // nowrap geometry (horizontalMetrics, slice placement, tail reachability)
  // derives from asciiCellPx/gutterWidthPx too, and a zoom with wrap off used
  // to keep the stale fallback cell width forever (T12b P1-10).
  const metrics = measureCharMetrics();
  wideColsPerChar = Math.max(
    WIDE_WIDTH_RATIO_MIN,
    Math.min(WIDE_WIDTH_RATIO_MAX, metrics.wide / metrics.ascii),
  );
  const gut = measureGutterWidthPx();
  if (gut > 0) gutterWidthPx = gut;
  // Binary rows live on their own 20/12 grid (fatal-item #6): the text 18/10
  // baseline never mixes into the hex layout.
  unitRowH = binaryMode ? hexUnitRowHeight(currentFontPx()) : unitRowHeight(currentFontPx());
  if (wrapPerLine()) {
    rebuildWrapLayout();
    // Flag re-anchoring when a row's height or wrap budget moved (zoom,
    // resize, maxChars, mode) — else the viewport already sits right.
    wrapLayoutChanged =
      unitRowH !== prevUnit ||
      effectiveChars !== prevEff ||
      maxChars !== prevMax ||
      !wasPerLine;
    scheduleWrapMeasure();
  } else {
    wrapLayoutChanged = false;
  }
  document.documentElement.style.setProperty('--unit-row-h', `${unitRowH}px`);
  rowH = computeRowH();
  document.documentElement.style.setProperty('--row-h', `${rowH}px`);
  document.body.classList.toggle('wrap', wordWrap);
  refreshViewportMetrics();
}

/** True px slot of the LAST line: its real vis estimate. topOfLine prices
 * beyond-table lines at one flat estRowH, which silently collapsed a huge
 * LAST line (single-line files, long tails) to ~20px of scroll space and made
 * its tail unreachable (T12b P0-3). */
function lastLineSlotPx(): number | undefined {
  if (!wrapPerLine() || totalLines <= 0) return undefined;
  return Math.max(1, Math.round(unitRowH * currentVisEstimate(totalLines - 1)));
}

/** Line → scrollTop, choosing the per-line wrap model or the uniform grid.
 * The wrap estimate segment rides on the same rowTops table as the render. */
function scrollToY(line: number, clientHeight?: number): number {
  const vh = clientHeight ?? viewportH;
  if (wrapPerLine()) {
    return wrapLineToScroll(line, rowTops, estRowH(), totalLines, vh, WRAP_SPACER_MAX, lastLineSlotPx());
  }
  return lineToScroll(line, totalLines, spacerH, rowH, vh);
}

/** scrollTop → first visible line, mirroring scrollToY. */
function lineAtY(y: number, clientHeight?: number): number {
  const vh = clientHeight ?? viewportH;
  if (wrapPerLine()) {
    return wrapScrollToLine(y, rowTops, estRowH(), totalLines, vh, WRAP_SPACER_MAX, lastLineSlotPx());
  }
  return scrollToLine(y, totalLines, spacerH, rowH, vh);
}

// ---- fine-grained wheel position (screen-row scrolling) ----
// A wheel notch moves one third of the viewport height in screen pixels in
// every mode. The DOM rows are positioned by their natural rowBoxH heights;
// the compressed scrollbar only scales where a line sits.
interface FinePos {
  line: number;
  intra: number;
}

function naturalTopOfLine(line: number): number {
  if (totalLines <= 0) return 0;
  const l = Math.max(0, Math.min(totalLines - 1, line));
  if (wrapPerLine()) return topOfLine(l, rowTops, estRowH());
  return l * rowH;
}

function naturalContentHeight(): number {
  if (totalLines <= 0) return 0;
  if (wrapPerLine()) {
    const eh = estRowH();
    const tail = lastLineSlotPx() ?? eh;
    return totalLines === 1 ? tail : topOfLine(totalLines - 1, rowTops, eh) + tail;
  }
  return totalLines * rowH;
}

function naturalMaxTop(): number {
  if (totalLines <= 0) return 0;
  const vh = viewportH > 0 ? viewportH : 400;
  const m = naturalScrollMap();
  // Native regime: the DOM cannot scroll past content-end minus viewport.
  if (m.natural <= m.spacer) return Math.max(0, m.natural - vh);
  // Compressed regime: the scrollbar maps its max position to the last line's
  // top (not content-end minus viewport); allow wheel at least that far.
  return Math.max(naturalTopOfLine(totalLines - 1), m.natural - vh);
}

function lineAtNaturalTop(top: number): number {
  if (totalLines <= 0) return 0;
  if (wrapPerLine()) return lineAtNatural(top, rowTops, estRowH(), totalLines);
  return Math.max(0, Math.min(totalLines - 1, Math.floor(top / rowH)));
}

interface NaturalScrollMap {
  natural: number;
  spacer: number;
  maxScroll: number;
  denom: number;
}

function naturalScrollMap(): NaturalScrollMap {
  const vh = viewportH > 0 ? viewportH : 400;
  if (wrapPerLine()) {
    const eh = estRowH();
    const tail = lastLineSlotPx() ?? eh;
    const spacer = wrapSpacerHeight(rowTops, eh, totalLines, WRAP_SPACER_MAX, tail);
    const natural = totalLines === 1 ? tail : topOfLine(totalLines - 1, rowTops, eh) + tail;
    return {
      natural,
      spacer,
      maxScroll: Math.max(0, spacer - vh),
      denom: totalLines <= 1 ? 0 : topOfLine(totalLines - 1, rowTops, eh),
    };
  }
  const natural = totalLines * rowH;
  const spacer = spacerHeight(totalLines, rowH, SPACER_MAX);
  return {
    natural,
    spacer,
    maxScroll: Math.max(0, spacer - vh),
    denom: totalLines <= 1 ? 0 : (totalLines - 1) * rowH,
  };
}

/** K5 anti-jitter: the single rounding point for every per-frame px write —
 * the scrollbar writeback (fineScrollTopForNatural) and the rows-block
 * transform (renderTranslateY/renderBinary) both snap here, so two mappings
 * can never disagree by 1px between frames. */
function snapPx(v: number): number {
  return Math.round(v);
}

/** Map a natural viewport top onto the integer scrollTop (proportional in the
 * compressed regime, exact in the native regime). */
function fineScrollTopForNatural(top: number): number {
  if (totalLines <= 0) return 0;
  const m = naturalScrollMap();
  if (m.natural <= m.spacer) return Math.max(0, Math.min(m.maxScroll, snapPx(top)));
  if (m.denom <= 0 || m.maxScroll <= 0) return 0;
  return Math.max(0, Math.min(m.maxScroll, snapPx((top / m.denom) * m.maxScroll)));
}

/** Clamp (line, intra) to the content top/bottom. */
function fineClampPos(line: number, intra: number): FinePos {
  if (totalLines <= 0) return { line: 0, intra: 0 };
  const l0 = Number.isFinite(line) ? Math.floor(line) : 0;
  let l = Math.max(0, Math.min(totalLines - 1, l0));
  let off = Number.isFinite(intra) ? Math.max(0, intra) : 0;
  const maxTop = naturalMaxTop();
  const flatTop = naturalTopOfLine(l) + off;
  if (flatTop > maxTop) {
    const top = maxTop;
    l = lineAtNaturalTop(top);
    off = Math.max(0, top - naturalTopOfLine(l));
  }
  return { line: l, intra: off };
}

/** Move a (line, intra) position by `deltaPx` natural screen pixels using the
 * same per-line rowBoxH heights the renderer positions rows with. */
function fineStepPos(line: number, intra: number, deltaPx: number): FinePos {
  if (totalLines <= 0) return { line: 0, intra: 0 };
  let l = Math.max(0, Math.min(totalLines - 1, line));
  let off = Math.max(0, Math.min(Math.max(1, rowBoxH(l)), intra));
  let rem = Number.isFinite(deltaPx) ? deltaPx : 0;
  if (rem > 0) {
    while (rem > 0) {
      const h = Math.max(1, rowBoxH(l));
      const avail = h - off;
      if (rem < avail) {
        off += rem;
        rem = 0;
        break;
      }
      rem -= avail;
      if (l >= totalLines - 1) {
        off = h;
        break;
      }
      l++;
      off = 0;
    }
  } else if (rem < 0) {
    rem = -rem;
    while (rem > 0) {
      if (off > 0) {
        if (rem < off) {
          off -= rem;
          rem = 0;
          break;
        }
        rem -= off;
        off = 0;
      }
      if (l <= 0) {
        off = 0;
        break;
      }
      l--;
      off = Math.max(1, rowBoxH(l));
    }
  }
  return fineClampPos(l, off);
}

/** (line, intra) represented by the current rendered viewport / scrollTop. */
function finePosFromScroll(): FinePos {
  if (totalLines <= 0) return { line: 0, intra: 0 };
  const g = lastRenderGeom;
  if (g) {
    let line = Math.max(0, Math.min(totalLines - 1, g.first));
    let intra = scroller.scrollTop - g.translateY;
    let guard = 0;
    while (intra < 0 && line > 0 && guard++ < 4096) {
      const h = Math.max(1, rowBoxH(line - 1));
      if (-intra < h) {
        line--;
        intra += h;
        break;
      }
      intra += h;
      line--;
    }
    guard = 0;
    while (line < totalLines - 1 && guard++ < 4096) {
      const h = Math.max(1, rowBoxH(line));
      if (intra < h) break;
      intra -= h;
      line++;
    }
    return fineClampPos(line, intra);
  }
  const m = naturalScrollMap();
  const y = scroller.scrollTop;
  const top =
    m.natural <= m.spacer
      ? y
      : m.denom > 0 && m.maxScroll > 0
        ? (y / m.maxScroll) * m.denom
        : 0;
  const line = lineAtNaturalTop(top);
  return fineClampPos(line, top - naturalTopOfLine(line));
}

/** Write the scrollbar thumb position for the current fine (line, intra) and
 * keep the resulting DOM scroll event classified as programmatic. */
function syncFineScrollTop(): void {
  if (fineLine === null) return;
  const target = fineScrollTopForNatural(naturalTopOfLine(fineLine) + fineIntra);
  const before = scroller.scrollTop;
  if (target !== before) scroller.scrollTop = target;
  const after = scroller.scrollTop;
  if (after !== before || after !== scrollTracker.observed.top) {
    scrollTracker.markProgrammatic(after, scroller.scrollLeft);
  }
}

function setFinePos(line: number, intra: number): void {
  if (totalLines <= 0) {
    clearFinePos();
    return;
  }
  const p = fineClampPos(line, intra);
  fineLine = p.line;
  fineIntra = p.intra;
  syncFineScrollTop();
}

function clearFinePos(): void {
  fineLine = null;
  fineIntra = 0;
}

/** Block translateY for a render starting at `first` (fine mode included). */
function renderTranslateY(first: number): number {
  if (fineLine !== null) {
    if (first === fineLine) return snapPx(effectiveScrollTop() - fineIntra);
    return snapPx(effectiveScrollTop() - (naturalTopOfLine(fineLine) + fineIntra - naturalTopOfLine(first)));
  }
  return scrollToY(first);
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
  if (fineLine !== null) {
    // Fine wheel mode displays natural row heights: walk from the fine top by
    // the cursor offset using the same rowBoxH boxes the renderer draws.
    let line = fineLine;
    let offset = fineIntra + cursorY;
    let guard = 0;
    while (line < totalLines - 1 && guard++ < 4096) {
      const h = Math.max(1, rowBoxH(line));
      if (offset < h) break;
      offset -= h;
      line++;
    }
    return { line, offset: Math.max(0, offset), cursorY };
  }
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
  const wasFine = fineLine !== null;
  const fineIntraBefore = fineIntra;
  userFontPx = size > 0 ? clampFontPx(size) : 0;
  document.body.style.fontSize = userFontPx > 0 ? `${userFontPx}px` : '';
  applyRowMetrics();
  resetContentWidth();
  relayout();
  const rowScale = prevUnit > 0 ? unitRowH / prevUnit : 1;
  if (fullWrap) {
    clearFinePos();
    restoreContentLeft();
    const topRow = rowEls.get(top);
    setScrollerTop(topRow ? topRow.root.offsetTop : Math.round(prevTop * rowScale));
  } else if (wasFine) {
    // Keep the exact screen-pixel position in fine wheel mode (natural px
    // offsets cannot be added to the compressed scrollTop above).
    const targetLine = anchor ? anchor.line : top;
    const delta = anchor
      ? anchor.offset * rowScale - anchor.cursorY
      : fineIntraBefore * rowScale;
    const target = fineStepPos(targetLine, 0, delta);
    setFinePos(target.line, target.intra);
  } else if (anchor) {
    // The anchored offset was measured at the old unit row height; scale it
    // with the new row height so the same point inside the line stays under
    // the pointer.
    setScrollerTop(Math.max(0, scrollToY(anchor.line) + anchor.offset * rowScale - anchor.cursorY));
  } else {
    setScrollerTop(scrollToY(top));
  }
  render();
}

/** Reset the applied horizontal width for a fresh layout. The saved scrollLeft
 * is kept (pendingScrollLeft) and clamped/restored once the new width lands;
 * contentWidth itself is the historical maximum so a zoom/resize that only
 * measures currently rendered short rows cannot collapse the scroll range. */
function resetContentWidth(): void {
  if (textDragActive) {
    textDragResetDeferred = true;
    return;
  }
  if (pendingScrollLeft === null) pendingScrollLeft = scroller.scrollLeft;
  binaryWidthDirty = true;
  contentWidthApplied = 0;
  const beforeTop = scroller.scrollTop;
  const beforeLeft = scroller.scrollLeft;
  spacer.style.right = '0';
  spacer.style.width = '100%';
  rowsEl.style.right = '0';
  rowsEl.style.width = '100%';
  // Narrowing the content can synchronously clamp scrollLeft. That clamp is a
  // layout consequence, not a user scroll — register it before the scroll
  // event lands so a pending post-scan correction is not cancelled.
  const afterTop = scroller.scrollTop;
  const afterLeft = scroller.scrollLeft;
  if (Math.abs(afterTop - beforeTop) > 0.01 || Math.abs(afterLeft - beforeLeft) > 0.01) {
    scrollTracker.markProgrammatic(afterTop, afterLeft);
  }
}

/** Restore the horizontal position saved by resetContentWidth, clamped to the
 * now-laid-out scroll range. No-op when no reset is pending. */
function restoreContentLeft(): void {
  if (textDragActive) {
    textDragWidthDeferred = true;
    return;
  }
  if (pendingScrollLeft === null) return;
  const saved = pendingScrollLeft;
  pendingScrollLeft = null;
  const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
  setScrollerLeft(Math.min(saved, maxLeft));
  // Even when the restored value equals the current one, the preceding width
  // change may still deliver a clamp scroll event; keep it programmatic.
  scrollTracker.markProgrammatic(scroller.scrollTop, scroller.scrollLeft);
}

/** Grow (never shrink) the horizontal scroll range to the widest rendered
 * line, keeping historical maximum width across layouts. */
function applyContentWidth(): void {
  if (textDragActive) {
    textDragWidthDeferred = true;
    return;
  }
  if (wordWrap) {
    // Steady-state wrap renders need no horizontal width work; only a pending
    // reset/restore (layout change) reads scrollWidth/clientWidth (T12b K2-a).
    if (pendingScrollLeft === null && contentWidthApplied === 0) return;
    resetContentWidth();
    restoreContentLeft();
    return;
  }
  // Full-line estimate (total chars/columns × cell width + gutter), not the
  // currently rendered slice width: the scrollbar covers the whole line on the
  // first frame and never grows step-by-step as the user drags right (T12b 3).
  let measured = 0;
  if (maxKnownLineCols > 0) {
    measured = gutterWidthPx + maxKnownLineCols * Math.max(1, asciiCellPx) + HSCROLL_PAD_PX;
  }
  if (!(measured > 0)) {
    for (const [line, r] of rowEls) {
      const entry = lineCache.get(line);
      if (!entry) continue;
      const hm = horizontalMetrics(entry);
      measured = Math.max(measured, hm.naturalPx);
    }
  }
  if (!(measured > 0)) return; // keep pendingScrollLeft until content lands
  const target = Math.min(
    HSCROLL_MAX_CONTENT_PX,
    Math.max(scroller.clientWidth, measured),
  );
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
  // within the freshly computed horizontal range. That clamp is programmatic.
  const beforeTop = scroller.scrollTop;
  const beforeLeft = scroller.scrollLeft;
  spacer.style.right = '0';
  spacer.style.width = '100%';
  rowsEl.style.right = '0';
  rowsEl.style.width = '100%';
  const clampTop = scroller.scrollTop;
  const clampLeft = scroller.scrollLeft;
  if (Math.abs(clampTop - beforeTop) > 0.01 || Math.abs(clampLeft - beforeLeft) > 0.01) {
    scrollTracker.markProgrammatic(clampTop, clampLeft);
  }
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
  setScrollerLeft(Math.min(savedLeft, maxLeft));
  scrollTracker.markProgrammatic(scroller.scrollTop, scroller.scrollLeft);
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
    setSpacerZero();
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
    mode: 'text',
    gen: dataGen, // stale-epoch batches are dropped on reply (T12b P1-11)
  });
}

function renderFullWrap(): void {
  if (!fullWrap || !fullLinesReady) return;
  const savedScrollTop = scroller.scrollTop;
  const capturedSel = captureTextSelection();
  const savedSel = capturedSel ?? pendingSelRestore;
  rowEls.clear();
  rowsEl.textContent = '';
  const frag = document.createDocumentFragment();
  // Full-wrap natural-flow rows are appended in ascending line order (the
  // loop itself is the ordered insertion for this path); set data-line and the
  // reverse map so selection restoration can find them.
  for (let i = 0; i < totalLines; i++) {
    const entry = lineCache.get(i);
    if (!entry) continue;
    const root = document.createElement('div');
    root.className = 'row';
    root.dataset.line = String(i);
    const ln = document.createElement('span');
    ln.className = 'ln';
    const ct = document.createElement('span');
    ct.className = 'ct';
    root.append(ln, ct);
    const r = { root, ln, ct };
    rowLineByRoot.set(root, i);
    fillRow(i, r, entry);
    wireRowEdit(i, r);
    rowEls.set(i, r);
    frag.appendChild(root);
  }
  rowsEl.appendChild(frag);
  rowsEl.style.position = 'static';
  rowsEl.style.transform = 'none';
  setSpacerZero();
  if (fullPendingTop !== null) {
    const r = rowEls.get(fullPendingTop);
    setScrollerTop(r ? r.root.offsetTop : 0);
    fullPendingTop = null;
  } else {
    setScrollerTop(savedScrollTop);
  }
  if (capturedSel) {
    pendingSelRestore = null;
    restoreTextSelectionIfNeeded(capturedSel);
  } else if (pendingSelRestore) {
    const need =
      selectionEndpointNeedsRestore(pendingSelRestore.anchor) ||
      selectionEndpointNeedsRestore(pendingSelRestore.focus);
    if (!need || restoreTextSelection(pendingSelRestore)) pendingSelRestore = null;
  } else if (savedSel) {
    restoreTextSelectionIfNeeded(savedSel);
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
  const savedSel = captureTextSelection();
  for (const [line, r] of rowEls) {
    wireRowEdit(line, r);
    fillRow(line, r, lineCache.get(line));
  }
  restoreTextSelectionIfNeeded(savedSel);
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
  if (r) setScrollerTop(r.root.offsetTop);
}

// ---- virtual scroll ----
function relayout(): void {
  if (fullWrap) {
    setSpacerZero();
    return;
  }
  // The wrap spacer reads the same rowTops table the renderer positions rows
  // with — estimate segment included — so scrollbar and rows never disagree.
  updateSpacerHeight();
  if (fineLine !== null) syncFineScrollTop();
  render();
}

/** Mouse-wheel scrolling: one notch moves one third of the viewport height in
 * screen pixels (visual rows), in every mode — text wrap/nowrap and hex. On
 * huge files the compressed scrollbar maps one integer scrollTop px to
 * hundreds of rows, so the wheel drives the fine natural position above
 * instead of stepping scrollTop. */
const WHEEL_NOTCH_PX = 100;
const WHEEL_SCREEN_FRACTION = 1 / 3;
let wheelScrollRemainder = 0;
let fineWheelRenderQueued = false;

function wheelScrollPxForEvent(e: WheelEvent): number {
  const d = Number.isFinite(e.deltaY) ? e.deltaY : 0;
  if (d === 0) return 0;
  const vh = viewportH > 0 ? viewportH : 400;
  // deltaMode 1 reports ~3 lines per notch; deltaMode 2 is page-based.
  if (e.deltaMode === 1) return (d / 3) * (vh * WHEEL_SCREEN_FRACTION);
  if (e.deltaMode === 2) return d * vh;
  return (d / WHEEL_NOTCH_PX) * (vh * WHEEL_SCREEN_FRACTION);
}

function scheduleFineWheelRender(): void {
  if (fineWheelRenderQueued) return;
  fineWheelRenderQueued = true;
  requestAnimationFrame(() => {
    fineWheelRenderQueued = false;
    if (fineLine !== null) render();
  });
}

function scrollByWheelPixels(px: number, discrete: boolean): void {
  if (!Number.isFinite(px) || px === 0 || totalLines <= 0) return;
  if (fullWrap) {
    // Natural DOM flow: rows already scroll natively; accumulate sub-pixel
    // deltas and write integer scrollTop.
    const deltaPx = px;
    if ((wheelScrollRemainder > 0) !== (deltaPx > 0)) wheelScrollRemainder = 0;
    wheelScrollRemainder += deltaPx;
    let whole =
      wheelScrollRemainder > 0 ? Math.floor(wheelScrollRemainder) : Math.ceil(wheelScrollRemainder);
    if (whole === 0 && discrete) {
      whole = deltaPx > 0 ? 1 : -1;
      wheelScrollRemainder = 0;
    }
    if (whole === 0) return;
    wheelScrollRemainder -= whole;
    const cur = scroller.scrollTop;
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const next = Math.max(0, Math.min(maxTop, cur + whole));
    if (next !== cur) setScrollerTop(next);
    return;
  }
  const cur: FinePos =
    fineLine !== null ? { line: fineLine, intra: fineIntra } : finePosFromScroll();
  const next = fineStepPos(cur.line, cur.intra, px);
  if (next.line === cur.line && next.intra === cur.intra) return;
  setFinePos(next.line, next.intra);
  scheduleFineWheelRender();
}

scroller.addEventListener(
  'wheel',
  (e: WheelEvent) => {
    // Panel/toolbar moves since the last layout must refresh the cached scroller
    // box before coordinate math uses it (T12b item 11). Binary hit-testing
    // reads binaryGridGeom (refreshed on render), and its pointer path must do
    // zero layout reads (T11c probe invariant), so never read layout there.
    if (!binaryMode) refreshViewportMetrics();
    invalidatePendingWrapNavigation();
    if (e.ctrlKey || e.metaKey || e.shiftKey) return; // zoom / horizontal
    if (e.deltaY === 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    const px = wheelScrollPxForEvent(e);
    if (px === 0) return;
    e.preventDefault();
    const discrete = e.deltaMode === 1 || Math.abs(e.deltaY) >= 40;
    scrollByWheelPixels(px, discrete);
  },
  { passive: false },
);
scroller.addEventListener('touchstart', () => {
  invalidatePendingWrapNavigation();
}, { passive: true });
scroller.addEventListener(
  'pointerdown',
  (e) => {
    // A pointer interaction starts from the current panel geometry: refresh
    // the cached scroller box so panel moves / clientLeft/Top changes are
    // picked up (T12b item 11). Binary pointer paths must stay layout-read
    // free (T11c probe invariant); binary uses its own render-time geometry.
    if (!binaryMode) refreshViewportMetrics();
    // A press inside the rendered rows is a text/hex interaction (selection,
    // edit cursor) — not a scroll — and must not cancel a pending post-scan
    // correction. Only scrollbar/blank-area presses invalidate.
    const target = e.target;
    if (!(target instanceof Node) || !rowsEl.contains(target)) invalidatePendingWrapNavigation();
  },
  true,
);
function isEditableKeyTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el !== 'object') return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}
// Window-level so PageUp/PageDown/arrows/Home/End still supersede a queued
// goto/reload re-anchor when focus is on body or outside the scroller.
window.addEventListener(
  'keydown',
  (e) => {
    if (!USER_SCROLL_KEYS.has(e.key)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isEditableKeyTarget(e.target)) return;
    invalidatePendingWrapNavigation();
  },
  true,
);
let rafPending = false;
scroller.addEventListener('scroll', () => {
  // Classify before the full-wrap early return: a user drag/track click or
  // horizontal scroll invalidates pending post-scan corrections; only the
  // matching programmatic write is ignored.
  const observation = scrollTracker.observe(scroller.scrollTop, scroller.scrollLeft);
  if (observation.user) {
    userScrollCount++;
    invalidatePendingWrapNavigation();
    // A real scrollbar drag / keyboard / touch scroll takes over from the fine
    // wheel position; the new scrollTop is authoritative.
    clearFinePos();
  }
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

/** One ArrowUp/ArrowDown press scrolls exactly one display line (K1): nowrap
 * steps one logical row, wrap layouts cross logical rows via the same fine
 * (line, intra) position the wheel uses. Returns true when the key was
 * consumed (the caller preventDefaults); false leaves the key native. */
function scrollByArrowKey(dir: 1 | -1): boolean {
  if (binaryMode || editingLine >= 0 || totalLines <= 0) return false;
  if (fullWrap) {
    // Natural DOM flow: no fine position — step the native scrollTop by one
    // visual line so the press moves exactly one screen row.
    const step = Math.max(1, Math.round(unitRowH));
    const cur = scroller.scrollTop;
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const next = Math.max(0, Math.min(maxTop, cur + step * dir));
    if (next === cur) return false;
    setScrollerTop(next);
    render();
    return true;
  }
  const cur: FinePos = fineLine !== null ? { line: fineLine, intra: fineIntra } : finePosFromScroll();
  const next = fineStepPos(cur.line, cur.intra, Math.max(1, unitRowH) * dir);
  if (next.line === cur.line && next.intra === cur.intra) return false;
  setFinePos(next.line, next.intra);
  render();
  return true;
}

scroller.addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    // Binary mode: the byte cursor owns the arrows (handleBinaryKeydown).
    // Shift+arrows keep native behavior (selection extensions).
    if (binaryMode || editingLine >= 0 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (scrollByArrowKey(e.key === 'ArrowDown' ? 1 : -1)) {
      // A user scroll key supersedes any pending post-scan correction even
      // when this handler is the one moving the scroll position.
      invalidatePendingWrapNavigation();
      e.preventDefault();
    }
    return;
  }
  if (e.key !== 'Home' && e.key !== 'End') return; // arrows/Page keys: native scroll
  if (binaryMode && editMode) return; // binary edit mode owns Home/End (row-start/end cursor)
  // fail-closed: the row editor owns the keyboard while editing, and a file
  // that is not indexed yet has no meaningful last line — leave both to the
  // browser instead of jumping into undefined territory.
  if (editingLine >= 0 || totalLines <= 0) return;
  // A user scroll key supersedes any pending post-scan correction even when
  // this handler is the one moving the scroll position programmatically.
  invalidatePendingWrapNavigation();
  e.preventDefault();
  const line = e.key === 'Home' ? 0 : totalLines - 1;
  if (fullWrap) {
    if (fullLinesReady) scrollToFullLine(line);
    return;
  }
  setScrollerTop(scrollToY(line));
  render();
});

window.addEventListener('resize', () => {
  refreshViewportMetrics();
  // Before init the file has no lines yet: a pre-init resize must not trigger
  // the first-screen render/reqLines (T12b K1-c).
  if (!initReceived) return;
  const top = firstVisible();
  const wasFine = fineLine !== null;
  const fineIntraBefore = fineIntra;
  const prevRowH = rowH;
  applyRowMetrics();
  resetContentWidth();
  relayout();
  if (wasFine && !fullWrap) {
    // Keep the exact visual-row position across the resize; row heights may
    // have changed (wrap width), so re-anchor from the top line.
    if (wrapLayoutChanged || rowH !== prevRowH) {
      const target = fineStepPos(top, 0, fineIntraBefore);
      setFinePos(target.line, target.intra);
    } else {
      setFinePos(top, fineIntraBefore);
    }
    render();
  } else if (wrapLayoutChanged || rowH !== prevRowH) {
    setScrollerTop(scrollToY(top));
    render();
  }
  // fullWrap's relayout/render return before applyContentWidth, so the
  // pendingScrollLeft parked by resetContentWidth must be consumed here (else
  // it leaks into a later wrap-off restore).
  if (fullWrap) restoreContentLeft();
  wrapLayoutChanged = false;
});

// Toolbar text can wrap and shrink the scroller without a window resize:
// observe the scroller box itself and refresh the cached viewport height.
if (typeof ResizeObserver !== 'undefined') {
  let observedW = -1;
  let observedH = -1;
  const ro = new ResizeObserver(() => {
    const w = scroller.clientWidth;
    const h = scroller.clientHeight;
    const changed = w !== observedW || h !== observedH;
    observedW = w;
    observedH = h;
    refreshViewportMetrics();
    if (!changed || !initReceived) return;
    render();
  });
  ro.observe(scroller);
}

function firstVisible(clientHeight?: number): number {
  if (fullWrap) return firstVisibleFull();
  if (fineLine !== null) return fineLine;
  return lineAtY(effectiveScrollTop(), clientHeight);
}

/**
 * Render window [lo, hi): viewport plus the pixel overscan. The uniform grid
 * counts fixed-height rows; the wrap layout walks real row heights, so a
 * screen of tall rows never pulls in a screenful of short ones.
 */
function visibleRange(): { lo: number; hi: number } {
  const first = firstVisible();
  const vh = viewportH > 0 ? viewportH : 400;
  if (!wrapPerLine()) {
    const visible = Math.ceil(vh / rowH) + 1;
    const os = overscanRows();
    return { lo: Math.max(0, first - os), hi: Math.min(totalLines, first + visible + os) };
  }
  const budget = vh + OVERSCAN_PX;
  // `first` is the line whose top band contains scrollTop; when the viewport is
  // near the bottom of a tall (sliced) row, that row's remaining height is
  // smaller than its full box. Subtract the intra-row offset so following
  // rows are still rendered instead of leaving a blank viewport (T12b P0-2).
  const firstTop = fineLine !== null ? naturalTopOfLine(first) : scrollToY(first);
  const intra =
    fineLine !== null
      ? Math.max(0, Math.min(rowBoxH(first), fineIntra))
      : Math.max(0, Math.min(rowBoxH(first), effectiveScrollTop() - firstTop));
  let y = -intra;
  let hi = first;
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

/** Rows in one viewport, for reqLines/reqRows prefetch sizing (K5). */
const PREFETCH_SCREENS = 1;
function prefetchScreenRows(): number {
  // Why: fetching one extra screen on each side of a miss keeps the next small
  // scroll inside warm cache instead of painting blank/placeholder rows while
  // the round-trip lands (scroll flicker).
  const unit = unitRowH > 0 ? unitRowH : rowH > 0 ? rowH : ROW_H;
  return Math.max(1, Math.ceil((viewportH > 0 ? viewportH : 400) / Math.max(1, unit))) * PREFETCH_SCREENS;
}

// ---- text row order, selection guard, drag deferral ----
interface SavedSelPoint {
  line: number;
  char: number;
  /** DOM endpoint node at capture time (detect detachment on row rebuild). */
  node?: Node | null;
  /** Row root element at capture time (detect row recreation). */
  rowEl?: HTMLElement | null;
}
interface SavedSel {
  anchor: SavedSelPoint;
  focus: SavedSelPoint;
}

/** Insert a text row in ascending line order (never append blindly: scrolling
 * back would otherwise leave #rows.children in creation order). */
function insertTextRowOrdered(line: number, root: HTMLElement): void {
  root.dataset.line = String(line);
  const children = rowsEl.children;
  const last = children.length > 0 ? (children[children.length - 1] as HTMLElement) : null;
  if (!last || Number(last.dataset.line) < line) {
    rowsEl.appendChild(root);
    return;
  }
  // Binary-search DOM children directly (no Array.from allocation per insert).
  let lo = 0;
  let hi = children.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const el = children[mid] as HTMLElement;
    if (Number(el.dataset.line) < line) lo = mid + 1;
    else hi = mid;
  }
  rowsEl.insertBefore(root, children[lo] ?? null);
}

/** Row top relative to the first rendered line. Beyond rowTops (e.g. after
 * WRAP_TRACK_MAX) accumulate the real per-line box heights so neighbouring
 * rows never overlap or leave gaps; table rows keep their exact prefix diff. */
function topRelativeToFirst(line: number, first: number, baseTop: number): number {
  if (!wrapPerLine()) return (line - first) * rowH;
  const n = rowTops.length;
  if (line < n && first < n) return rowTops[line] - rowTops[first];
  if (Math.abs(line - first) <= 4096) {
    let top = 0;
    if (line > first) {
      for (let k = first; k < line; k++) top += rowBoxH(k);
    } else {
      for (let k = line; k < first; k++) top -= rowBoxH(k);
    }
    return top;
  }
  return topOfLine(line, rowTops, estRowH()) - baseTop;
}

/** Write the rowTops-derived box height/top for any rendered text row. */
function positionTextRow(
  line: number,
  r: { root: HTMLElement },
  first: number,
  baseTop: number,
): void {
  if (wrapPerLine()) {
    r.root.style.height = `${rowBoxH(line)}px`;
    r.root.style.top = `${topRelativeToFirst(line, first, baseTop)}px`;
  } else {
    r.root.style.height = ''; // drop a stale per-line height after a mode switch
    r.root.style.top = `${(line - first) * rowH}px`;
  }
}

function cellPositionAt(ct: HTMLElement, charOff: number): { node: Node; offset: number } | null {
  const walker = document.createTreeWalker(ct, NodeFilter.SHOW_TEXT);
  let left = Math.max(0, charOff);
  // Sliced rows render only a window of the line: char offsets are in full
  // line coordinates, so translate to the slice's local coordinate space.
  const root = ct.closest?.('.row') as HTMLElement | null;
  const line = root ? rowLineByRoot.get(root) : undefined;
  const entry = line !== undefined ? lineCache.get(line) : undefined;
  if (entry?.sliced) left = Math.max(0, left - (entry.sliceStart ?? 0));
  let last: Text | null = null;
  let tn: Node | null;
  while ((tn = walker.nextNode())) {
    last = tn as Text;
    const len = tn.nodeValue?.length ?? 0;
    if (left <= len) return { node: tn, offset: Math.max(0, left) };
    left -= len;
  }
  if (last) return { node: last, offset: last.nodeValue?.length ?? 0 };
  return null;
}

function lineCharForLocalOffset(ct: HTMLElement, local: number): number {
  const root = ct.closest?.('.row') as HTMLElement | null;
  const line = root ? rowLineByRoot.get(root) : undefined;
  const entry = line !== undefined ? lineCache.get(line) : undefined;
  return Math.max(0, local) + (entry?.sliced ? entry.sliceStart ?? 0 : 0);
}

/** Text length of an element's children before child index `offset`. */
function sumChildrenTextBefore(el: Element, offset: number): number {
  const kids = el.childNodes;
  let sum = 0;
  for (let i = 0; i < offset && i < kids.length; i++) {
    sum += kids[i].textContent?.length ?? 0;
  }
  return sum;
}

/**
 * Text offset of (node, offset) inside ct, counted as the sum of text-node
 * lengths along the way. Range.toString() would materialize a string as long
 * as the covered text — per drag-move that is O(selection) allocation on the
 * selection hot path (fatal item 4); length summing allocates nothing.
 * Element endpoints (token spans, <mark>, the .ct container) carry a child
 * index: sum the text before that child plus the text before the element —
 * returning null here made captureTextSelection give up entirely, so a slice
 * rebuild lost the restore info (rev4-ds). Returns null when node is not
 * inside ct (callers fall back).
 */
function textOffsetInRow(ct: HTMLElement, node: Node, offset: number): number | null {
  if (node === ct) {
    return sumChildrenTextBefore(ct, offset);
  }
  if (node.nodeType === Node.ELEMENT_NODE && ct.contains(node)) {
    // Locate the element in ct's text stream (document order, counting only
    // text nodes — each is visited exactly once, no double count), then add
    // the child-index offset inside it.
    const walker = document.createTreeWalker(ct, NodeFilter.SHOW_ALL);
    let sum = 0;
    for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
      if (cur === node) return sum + sumChildrenTextBefore(node as Element, offset);
      if (cur.nodeType === Node.TEXT_NODE) sum += cur.nodeValue?.length ?? 0;
    }
    return null;
  }
  const walker = document.createTreeWalker(ct, NodeFilter.SHOW_TEXT);
  let sum = 0;
  for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
    if (cur === node) {
      const len = cur.nodeValue?.length ?? 0;
      return sum + Math.max(0, Math.min(offset, len));
    }
    sum += cur.nodeValue?.length ?? 0;
  }
  return null;
}

function localOffsetInRow(ct: HTMLElement, node: Node, offset: number): number | null {
  try {
    const local = textOffsetInRow(ct, node, offset);
    if (local === null) degradationCounts.charOffset++;
    return local;
  } catch {
    degradationCounts.charOffset++;
    return null;
  }
}

function textNodePositionInRow(ct: HTMLElement, local: number): { node: Node; offset: number } | null {
  return cellPositionAt(ct, lineCharForLocalOffset(ct, local));
}

function textRowLineOfNode(node: Node): number | null {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const root = el?.closest?.('.row') as HTMLElement | null;
  if (!root) return null;
  const line = rowLineByRoot.get(root);
  return line !== undefined ? line : null;
}

function charOffsetInRowNode(node: Node, offset: number, line: number): number | null {
  const r = rowEls.get(line);
  if (!r) return null;
  try {
    if (node !== r.ct && !r.ct.contains(node)) return null;
    const local = textOffsetInRow(r.ct, node, offset);
    if (local === null) {
      degradationCounts.charOffset++;
      return null;
    }
    const domSliceStart = r.root.dataset.sliceStart;
    return local + (domSliceStart !== undefined ? Number(domSliceStart) || 0 : 0);
  } catch {
    degradationCounts.charOffset++;
    return null;
  }
}

/** Capture a non-empty DOM selection as (line, char offset) pairs. */
function captureTextSelection(): SavedSel | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const a = sel.anchorNode;
  const f = sel.focusNode;
  if (!a || !f || !a.isConnected || !f.isConnected) return null;
  const al = textRowLineOfNode(a);
  const fl = textRowLineOfNode(f);
  if (al === null || fl === null) return null;
  const ac = charOffsetInRowNode(a, sel.anchorOffset, al);
  const fc = charOffsetInRowNode(f, sel.focusOffset, fl);
  if (ac === null || fc === null) return null;
  return {
    anchor: { line: al, char: ac, node: a, rowEl: rowEls.get(al)?.root ?? null },
    focus: { line: fl, char: fc, node: f, rowEl: rowEls.get(fl)?.root ?? null },
  };
}

/** Char offsets of the live selection endpoints that lie on `line`, when the
 * selection currently touches it (used to keep a slice rebuild covering the
 * endpoint instead of collapsing the selection, T12b item 9). */
function liveSelectionCharRangeForLine(line: number): { min: number; max: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const a = sel.anchorNode;
  const f = sel.focusNode;
  if (!a || !f || !a.isConnected || !f.isConnected) return null;
  const al = textRowLineOfNode(a);
  const fl = textRowLineOfNode(f);
  if (al !== line && fl !== line) return null;
  const ac = al === line ? charOffsetInRowNode(a, sel.anchorOffset, line) : null;
  const fc = fl === line ? charOffsetInRowNode(f, sel.focusOffset, line) : null;
  const vals: number[] = [];
  if (ac !== null) vals.push(ac);
  if (fc !== null) vals.push(fc);
  if (vals.length === 0) return null;
  return { min: Math.min(...vals), max: Math.max(...vals) };
}

/** Saved selection endpoints on `line` (pendingSelRestore survives the moment
 * a render detaches the old row before ensureSlice runs) — keeps slice
 * windows covering a live drag selection across slice replies (T12b item 9). */
function pendingSelectionCharRangeForLine(line: number): { min: number; max: number } | null {
  const s = pendingSelRestore;
  if (!s) return null;
  const vals: number[] = [];
  if (s.anchor.line === line) vals.push(s.anchor.char);
  if (s.focus.line === line) vals.push(s.focus.char);
  if (vals.length === 0) return null;
  return { min: Math.min(...vals), max: Math.max(...vals) };
}

/** True when any line spanned by the selection renders a sliced long line.
 * Scans the DOM rows first (rows retained by the selection may not sit in a
 * fetched lineCache window), then the cache (T12b P1-15). */
function selectionTouchesSliced(saved: SavedSel): boolean {
  const lo = Math.min(saved.anchor.line, saved.focus.line);
  const hi = Math.max(saved.anchor.line, saved.focus.line);
  for (const [line] of rowEls) {
    if (line >= lo && line <= hi && lineCache.get(line)?.sliced) return true;
  }
  for (const [line, entry] of lineCache) {
    if (entry.sliced && line >= lo && line <= hi) return true;
  }
  return false;
}

/** True when a multi-line selection spans rows that are not in the DOM
 * (dropped after SELECTION_RETAIN_MAX_ROWS, or never rendered because a drag
 * auto-scroll jumped over them): the DOM selection text is then incomplete
 * and copy must read the range from the host instead. */
function selectionSpansMissingRows(saved: SavedSel): boolean {
  const lo = Math.min(saved.anchor.line, saved.focus.line);
  const hi = Math.max(saved.anchor.line, saved.focus.line);
  if (hi <= lo) return false;
  let present = 0;
  for (const line of rowEls.keys()) {
    if (line >= lo && line <= hi) present++;
  }
  return present < hi - lo + 1;
}

/** Ask the host to assemble the complete selected text (sliced endpoint lines
 * expand to their full line) and write it to the clipboard. */
function copySelectionFromSaved(saved: SavedSel): void {
  let a = saved.anchor;
  let f = saved.focus;
  if (a.line > f.line || (a.line === f.line && a.char > f.char)) {
    const t = a;
    a = f;
    f = t;
  }
  const ef = lineCache.get(f.line);
  // Only a selection that truly starts at char 0 of the line carries the full
  // line prefix; selecting from the visible slice start onward must not pull
  // in millions of undisplayed preceding characters (T12b item 7).
  const expandFrom = a.char <= 0;
  const expandTo = !!(ef?.sliced && f.char >= (ef.sliceEnd ?? Number.POSITIVE_INFINITY));
  vscode.postMessage({
    type: 'copyRangeText',
    fromLine: a.line,
    fromChar: a.char,
    toLine: f.line,
    toChar: f.char,
    expandFrom,
    expandTo,
  });
}

function copyCurrentSelectionToHost(): boolean {
  const saved = captureTextSelection();
  if (!saved) return false;
  copySelectionFromSaved(saved);
  return true;
}

// Ctrl+C on a sliced row must copy the full line, not only the DOM slice.
window.addEventListener('copy', (e: ClipboardEvent) => {
  if (binaryMode) return;
  // Never hijack copy inside an input/textarea/contentEditable or dialog.
  if (isEditableKeyTarget(e.target) || isEditableKeyTarget(document.activeElement)) return;
  if (e.target instanceof Node && dialogLayer.contains(e.target)) return;
  const saved = captureTextSelection();
  if (!saved) return;
  if (!selectionTouchesSliced(saved) && !selectionSpansMissingRows(saved)) return;
  e.preventDefault();
  copySelectionFromSaved(saved);
});

function restoreTextSelection(saved: SavedSel): boolean {
  const sel = window.getSelection();
  if (!sel) return false;
  const ra = rowEls.get(saved.anchor.line);
  const rf = rowEls.get(saved.focus.line);
  if (!ra || !rf) return false;
  const pa = cellPositionAt(ra.ct, saved.anchor.char);
  const pf = cellPositionAt(rf.ct, saved.focus.char);
  if (!pa || !pf) return false;
  try {
    sel.setBaseAndExtent(pa.node, pa.offset, pf.node, pf.offset);
    return true;
  } catch {
    degradationCounts.selectionRestore++;
    return false;
  }
}

/** Literal fatal-item-5 rule: a saved selection is restored only when a
 * recorded endpoint node actually detached from the DOM or its row root was
 * recreated; connected endpoints are left untouched so a native drag is never
 * interrupted by render/restore. */
function selectionEndpointNeedsRestore(pt: SavedSelPoint): boolean {
  if (!pt.node) return true;
  if (!pt.node.isConnected) return true;
  // An element endpoint (.ct itself / a token span) stays connected across a
  // slice rebuild while its child-index offset silently points into replaced
  // content — only a char-based restore keeps it truthful (T12b P1-15).
  if (pt.node.nodeType === Node.ELEMENT_NODE) return true;
  if (pt.rowEl) {
    const cur = rowEls.get(pt.line);
    if (!cur || cur.root !== pt.rowEl) return true;
  }
  return false;
}

function restoreTextSelectionIfNeeded(saved: SavedSel | null): void {
  if (!saved) return;
  if (
    !selectionEndpointNeedsRestore(saved.anchor) &&
    !selectionEndpointNeedsRestore(saved.focus)
  ) {
    return;
  }
  void restoreTextSelection(saved);
}

// Text-mode selection drag: remember the active drag so render frames do not
// rewrite #rows/#spacer width or scrollLeft under the native selection; flush
// the deferred layout once the pointer is released. Pointer moves outside a
// text cell (scrollbar zone/gutter) are clamped to the nearest row's caret so
// the native selection endpoint cannot collapse to the content start.
const TEXT_DRAG_FLUSH_RETRY_MS = 16;

function isPointInsideTextCell(x: number, y: number): boolean {
  // Cached viewport box: pointer moves must not force layout (T12b K2).
  if (x < viewportClientLeft || x >= viewportClientLeft + viewportW) return false;
  if (y < viewportClientTop || y >= viewportClientTop + viewportH) return false;
  const el = document.elementFromPoint(x, y) as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  const ct = el.closest('.ct') as HTMLElement | null;
  return ct !== null && rowsEl.contains(ct);
}

function nearestRenderedTextRow(y: number): { line: number; r: { root: HTMLElement; ct: HTMLElement } } | null {
  let best: { line: number; r: { root: HTMLElement; ct: HTMLElement } } | null = null;
  let bestDist = Infinity;
  for (const [line, r] of rowEls) {
    if (r.root.dataset.parked === '1') continue; // parked rows are off-screen
    const rect = r.root.getBoundingClientRect();
    if (y >= rect.top && y < rect.bottom) return { line, r };
    const d = y < rect.top ? rect.top - y : y - rect.bottom;
    if (d < bestDist) {
      bestDist = d;
      best = { line, r };
    }
  }
  return best;
}

/** Natural-flow fullWrap files are small; keep the DOM-rect walk for them. */
function resolveTextDragEndpointFull(x: number, y: number): { node: Node; offset: number } | null {
  let topCt: HTMLElement | null = null;
  let bottomCt: HTMLElement | null = null;
  let minTop = Infinity;
  let maxBottom = -Infinity;
  for (const [, r] of rowEls) {
    const b = r.root.getBoundingClientRect();
    if (b.top < minTop) {
      minTop = b.top;
      topCt = r.ct;
    }
    if (b.bottom > maxBottom) {
      maxBottom = b.bottom;
      bottomCt = r.ct;
    }
  }
  if (bottomCt && y >= maxBottom) {
    const len = bottomCt.textContent?.length ?? 0;
    return cellPositionAt(bottomCt, len);
  }
  if (topCt && y < minTop) return cellPositionAt(topCt, 0);
  const sr = scroller.getBoundingClientRect();
  const viewLeft = Math.max(0, sr.left);
  const viewRight = Math.max(viewLeft + 1, sr.left + scroller.clientWidth);
  const viewTop = sr.top;
  const viewBottom = Math.max(viewTop + 1, sr.top + scroller.clientHeight);
  const safeX = Math.min(Math.max(x, viewLeft), viewRight - 1);
  const safeY = Math.min(Math.max(y, viewTop), viewBottom - 1);
  const target = nearestRenderedTextRow(safeY);
  if (!target) return null;
  const rect = target.r.ct.getBoundingClientRect();
  const left = Math.max(rect.left, viewLeft);
  const right = Math.max(left + 1, Math.min(rect.right, viewRight));
  const top = Math.max(rect.top, viewTop);
  const bottom = Math.max(top + 1, Math.min(rect.bottom, viewBottom));
  const cx = Math.min(Math.max(x, left), Math.max(left, right - 1));
  const cy = Math.min(Math.max(safeY, top), Math.max(top, bottom - 1));
  const cr = document.caretRangeFromPoint(cx, cy);
  if (cr && (cr.startContainer === target.r.ct || target.r.ct.contains(cr.startContainer))) {
    return { node: cr.startContainer, offset: cr.startOffset };
  }
  const textLen = target.r.ct.textContent?.length ?? 0;
  const nearRight = x >= right - 1 || cx >= right - 1;
  return cellPositionAt(target.r.ct, nearRight ? textLen : 0);
}

/** Find the rendered row under a content-space y using rowTops geometry
 * (no per-row getBoundingClientRect, T12b K2-b). */
function virtualRowAtContentY(contentY: number): number | null {
  const g = lastRenderGeom;
  if (!g || rowEls.size === 0) return null;
  let minLine = Infinity;
  let maxLine = -1;
  for (const [line, r] of rowEls) {
    if (r.root.dataset.parked === '1') continue;
    if (line < minLine) minLine = line;
    if (line > maxLine) maxLine = line;
  }
  if (maxLine < 0) return null;
  const topAt = (line: number): number => g.translateY + topRelativeToFirst(line, g.first, g.baseTop);
  let lo = minLine;
  let hi = maxLine;
  let best = minLine;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (topAt(mid) <= contentY) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (rowEls.has(best)) {
    const top = topAt(best);
    if (contentY < top + rowBoxH(best) || best === maxLine) return best;
  }
  // Gaps from selection-retained rows or y in a spacing gap: nearest rendered
  // box by analytic top/height (still no DOM rect reads).
  let bestLine = -1;
  let bestDist = Infinity;
  for (const [line, r] of rowEls) {
    if (r.root.dataset.parked === '1') continue;
    const top = topAt(line);
    const h = rowBoxH(line);
    if (contentY >= top && contentY < top + h) return line;
    const d = contentY < top ? top - contentY : contentY - (top + h);
    if (d < bestDist) {
      bestDist = d;
      bestLine = line;
    }
  }
  return bestLine >= 0 ? bestLine : null;
}

/**
 * For a caret hit on a sliced row's container (not its text): when the point
 * lies OUTSIDE the rendered slice band, the child-index resolution would be
 * slice char 0 — return the nearest slice text edge instead (below the band:
 * last char; above: first char). Returns null when the point is inside the
 * band, i.e. the container hit is genuine and child index applies.
 */
function blankBandSliceEndpoint(
  target: { ct: HTMLElement },
  cy: number,
): number | null {
  const sl = target.ct.querySelector('.sl') as HTMLElement | null;
  if (!sl) return null;
  const sr = sl.getBoundingClientRect(); // container hits are rare; one rect read is fine
  if (!(sr.bottom > sr.top)) return null;
  if (cy > sr.bottom) return target.ct.textContent?.length ?? 0;
  if (cy < sr.top) return 0;
  return null;
}

function resolveTextDragEndpoint(x: number, y: number): { node: Node; offset: number } | null {
  if (fullWrap || !lastRenderGeom) return resolveTextDragEndpointFull(x, y);
  if (rowEls.size === 0) return null;
  const g = lastRenderGeom;
  const topAt = (line: number): number => g.translateY + topRelativeToFirst(line, g.first, g.baseTop);
  let minLine = Infinity;
  let maxLine = -1;
  for (const [line, r] of rowEls) {
    if (r.root.dataset.parked === '1') continue; // parked rows are off-screen
    if (line < minLine) minLine = line;
    if (line > maxLine) maxLine = line;
  }
  if (maxLine < 0) return null;
  const contentY = scroller.scrollTop + (y - viewportClientTop);
  const minTop = topAt(minLine);
  const maxBottom = topAt(maxLine) + rowBoxH(maxLine);
  if (contentY >= maxBottom) {
    const r = rowEls.get(maxLine);
    if (!r) return null;
    const len = r.ct.textContent?.length ?? 0;
    return textNodePositionInRow(r.ct, len);
  }
  if (contentY < minTop) {
    const r = rowEls.get(minLine);
    if (!r) return null;
    return textNodePositionInRow(r.ct, 0);
  }
  const targetLine = virtualRowAtContentY(contentY);
  if (targetLine === null) return null;
  const target = rowEls.get(targetLine);
  if (!target) return null;
  const viewLeft = viewportClientLeft;
  const viewRight = Math.max(viewLeft + 1, viewportClientLeft + viewportW);
  const viewTop = viewportClientTop;
  const viewBottom = Math.max(viewTop + 1, viewportClientTop + viewportH);
  const safeX = Math.min(Math.max(x, viewLeft), viewRight - 1);
  const safeY = Math.min(Math.max(y, viewTop), viewBottom - 1);
  const rect = target.ct.getBoundingClientRect(); // one constant rect read per move
  const left = Math.max(rect.left, viewLeft);
  const right = Math.max(left + 1, Math.min(rect.right, viewRight));
  const top = Math.max(rect.top, viewTop);
  const bottom = Math.max(top + 1, Math.min(rect.bottom, viewBottom));
  const cx = Math.min(Math.max(x, left), Math.max(left, right - 1));
  const cy = Math.min(Math.max(safeY, top), Math.max(top, bottom - 1));
  const cr = document.caretRangeFromPoint(cx, cy);
  if (cr && (cr.startContainer === target.ct || target.ct.contains(cr.startContainer))) {
    const root = target.ct.closest?.('.row') as HTMLElement | null;
    const rowLine = root ? rowLineByRoot.get(root) : undefined;
    const rowEntry = rowLine !== undefined ? lineCache.get(rowLine) : undefined;
    if (cr.startContainer.nodeType === Node.TEXT_NODE) {
      // Already a text node with a local offset; normalize through cellPositionAt
      // only when the row is sliced so offsets stay in full-line coordinates.
      if (!rowEntry?.sliced) return { node: cr.startContainer, offset: cr.startOffset };
      const local = localOffsetInRow(target.ct, cr.startContainer, cr.startOffset);
      if (local !== null) {
        const pos = textNodePositionInRow(target.ct, local);
        if (pos) return pos;
      }
    } else {
      let local = localOffsetInRow(target.ct, cr.startContainer, cr.startOffset);
      // A container hit over blank row space — the rendered slice does not
      // cover this band yet — resolves by child index to slice char 0, and
      // writing that as the drag extent REWOUND an in-flight selection to the
      // row's first chars (rev4 full-1m sliced drag: anchor@5 + focus@0 =
      // selLen=5 with no blur/interruption). Clamp a container hit by geometry
      // instead: below the slice band -> its last char, above -> its first.
      // Residual collapse window (known limitation, accepted in D5): when
      // local is 0 and blankBandSliceEndpoint returns null, child-index 0
      // stands. That covers a genuine container hit inside .sl's rect as well
      // as a hit while .sl is missing or zero-height (e.g. a sliced row whose
      // slice reply/render has not produced text yet). In that transient
      // window a real drag move can still write slice-relative char 0; the
      // integration drag probe masks it by waiting for the covering slice
      // before each move, so only the clamped above/below paths are exercised
      // there. No structural change here (D5).
      if (local !== null && local === 0 && rowEntry?.sliced === true) {
        const clamped = blankBandSliceEndpoint(target, cy);
        if (clamped !== null) local = clamped;
      }
      if (local !== null) {
        const pos = textNodePositionInRow(target.ct, local);
        if (pos) return pos;
      }
    }
  }
  // Fallback: clamp to the nearest visual line boundary by the visible
  // content-width right edge (left of the cell -> line start, right -> line end).
  const textLen = target.ct.textContent?.length ?? 0;
  const nearRight = x >= right - 1 || cx >= right - 1;
  return textNodePositionInRow(target.ct, nearRight ? textLen : 0);
}

function applyClampedTextSelection(x: number, y: number): boolean {
  const endpoint = resolveTextDragEndpoint(x, y);
  if (!endpoint) return false;
  const sel = window.getSelection();
  if (!sel) return false;
  const anchorNode = sel.anchorNode;
  const anchorOffset = sel.anchorOffset;
  if (!anchorNode || !anchorNode.isConnected || textRowLineOfNode(anchorNode) === null) return false;
  try {
    sel.setBaseAndExtent(anchorNode, anchorOffset, endpoint.node, endpoint.offset);
    return true;
  } catch {
    degradationCounts.selectionRestore++;
    return false;
  }
}

rowsEl.addEventListener('pointerdown', (e) => {
  if (binaryMode || e.button !== 0) return;
  textDragActive = true;
  textDragPointerId = e.pointerId;
  // Do NOT call rowsEl.setPointerCapture here: in text mode the browser owns
  // the native drag selection. Pointer capture retargets the compatibility
  // mouse events to #rows (a DIV) instead of the text node under the cursor,
  // and Blink stops extending the selection after the first move — the drag
  // freezes at a few dozen chars ("选不动", reproduced on a real 9 GB ISO with
  // CDP mouse events: 412 chars with capture vs steady growth without).
  // Moves outside the text cell are still seen by the window-level capture
  // listener below (onTextPointerMove), and pointerup/cancel/blur end the drag.
});

function onTextPointerMove(e: PointerEvent): void {
  if (!textDragActive) return;
  if (e.buttons === 0) {
    endTextDrag();
    return;
  }
  if (textDragPointerId !== null && e.pointerId !== textDragPointerId) return;
  if (isPointInsideTextCell(e.clientX, e.clientY)) return;
  if (applyClampedTextSelection(e.clientX, e.clientY)) e.preventDefault();
}

function scheduleTextDragFlush(): void {
  if (textDragFlushTimer) return;
  textDragFlushTimer = window.setTimeout(() => {
    textDragFlushTimer = 0;
    if (textDragActive) {
      // Another drag began before the deferred layout flushed: reschedule,
      // never silently drop the deferred width/scrollLeft work.
      scheduleTextDragFlush();
      return;
    }
    if (!textDragWidthDeferred && !textDragResetDeferred) return;
    if (textDragResetDeferred) {
      textDragResetDeferred = false;
      resetContentWidth();
    }
    if (textDragWidthDeferred) {
      textDragWidthDeferred = false;
      applyContentWidth();
    }
  }, TEXT_DRAG_FLUSH_RETRY_MS);
}

function endTextDrag(): void {
  if (!textDragActive && !textDragWidthDeferred && !textDragResetDeferred) return;
  textDragActive = false;
  textDragPointerId = null;
  if (textDragWidthDeferred || textDragResetDeferred) scheduleTextDragFlush();
  if (wrapPerLine() && (wrapMeasureAll || pendingWrapMeasureLines.size > 0)) scheduleWrapMeasure();
}

window.addEventListener('pointermove', onTextPointerMove, true);
window.addEventListener('pointerup', endTextDrag, true);
window.addEventListener('pointercancel', endTextDrag, true);
window.addEventListener('blur', endTextDrag, true);

// A user-cleared selection (plain click, Esc, select-none) must also drop the
// saved restore: a stale pendingSelRestore keeps slice windows stretched over
// a range that no longer exists (oversized requests, ghost re-selections).
// Guards: never sweep during an active drag (endpoint rows detach mid-gesture
// and the native selection collapses transiently) nor within the grace window
// after a slice reply re-saved the selection for its own restore pass
// (T12b P1-15).
document.addEventListener('selectionchange', () => {
  if (binaryMode || textDragActive) return;
  if (pendingSelRestore === null) return;
  if (performance.now() - pendingSelRestoreSavedAt < PENDING_SEL_GRACE_MS) return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  pendingSelRestore = null;
});

function render(): void {
  let ms = 0;
  if (renderProfiler) {
    const token = renderProfiler.begin();
    const t0 = performance.now();
    renderCore();
    ms = performance.now() - t0;
    renderProfiler.end(token, ms);
  } else {
    const t0 = performance.now();
    renderCore();
    ms = performance.now() - t0;
  }
  measureRenderedSlicesAndCorrect();
  maybeRevealPendingHit();
  if (probeRenderHook) probeRenderHook(ms);
}

/** Bump the cached line text char total together with every cache mutation. */
function cacheLineEntry(line: number, entry: LineEntry): void {
  const prev = lineCache.get(line);
  if (prev) lineCacheChars -= prev.text.length;
  lineCache.set(line, entry);
  lineCacheChars += entry.text.length;
  noteEntryWidth(entry);
}

function removeCachedLine(line: number): void {
  const prev = lineCache.get(line);
  if (prev) lineCacheChars -= prev.text.length;
  lineCache.delete(line);
  tokenCache.delete(line);
}

/** Send reqLines once per uncovered window (T12b K1-c dedupe). */
function requestLinesRange(lo: number, hi: number): void {
  if (hi <= lo) return;
  // Any overlapping in-flight window covers part (or all) of this gap: wait
  // for that batch to land, then the next render requests only what is still
  // missing. Prevents concurrent near-identical batches (T12b K1-c dedupe).
  for (const r of pendingTextReqs) {
    if (lo >= r.lo && hi <= r.hi) return;
    if (lo < r.hi && hi > r.lo) return;
  }
  pendingTextReqs.push({ lo, hi });
  const msg: Record<string, unknown> = {
    type: 'reqLines',
    firstLine: lo,
    count: hi - lo,
    mode: 'text',
    gen: dataGen, // echoed on the reply: stale-epoch batches are dropped (P1-11)
  };
  appendSliceCharsFields(msg);
  vscode.postMessage(msg);
}

function clearPendingTextReqs(): void {
  pendingTextReqs = [];
}

/** Release pending reqLines windows covered by a landed batch. */
function releasePendingTextReqs(firstLine: number, count: number, scanDone: boolean, total: number): void {
  const end = firstLine + Math.max(0, count);
  pendingTextReqs = pendingTextReqs.filter((r) => {
    if (r.lo >= firstLine && r.lo < end) return false;
    if (r.lo >= firstLine && r.lo < total && count === 0) return false;
    if (scanDone && count === 0 && r.lo >= firstLine) return false;
    return true;
  });
}

interface SliceLayout {
  totalChars: number;
  totalVis: number;
  colsPerChar: number;
}

function sliceLayoutForLine(line: number, entry: LineEntry): SliceLayout {
  const st = entrySliceStats(entry);
  return {
    totalChars: st.totalChars,
    totalVis: entryTotalVis(entry),
    colsPerChar: st.colsPerChar,
  };
}

/** Visual line of the slice's first char (stored from the request mapping so
 * layout changes never re-derive a drifted fraction). */
function sliceTopVisForEntry(line: number, entry: LineEntry): number {
  const { totalChars, totalVis, colsPerChar } = sliceLayoutForLine(line, entry);
  const start = Math.max(0, Math.min(totalChars, entry.sliceStart ?? 0));
  if (entry.sliceTopVis !== undefined) {
    return Math.max(0, Math.min(Math.max(0, totalVis - 1), entry.sliceTopVis));
  }
  const vis = Math.floor((start * colsPerChar) / Math.max(1, effectiveChars));
  return Math.max(0, Math.min(Math.max(0, totalVis - 1), vis));
}

/** Visual-line top of the slice's first char in wrap layout, px. */
function slicedSliceTopPx(line: number, entry: LineEntry): number {
  return sliceTopVisForEntry(line, entry) * unitRowH;
}

interface HScrollMetrics {
  colsPerChar: number;
  charWidthPx: number;
  naturalPx: number;
  effectivePx: number;
  scale: number;
}

const HSCROLL_PAD_PX = 12;

/** Horizontal geometry of one line in nowrap mode. Lines whose natural width
 * exceeds the browser-safe cap are proportionally compressed; scrollLeft maps
 * linearly onto the full line either way (tail always reachable). */
function horizontalMetrics(entry: LineEntry): HScrollMetrics {
  const st = entrySliceStats(entry);
  const colsPerChar = Math.max(0.25, st.colsPerChar);
  const charWidthPx = Math.max(1, asciiCellPx) * colsPerChar;
  const charsPx = st.totalChars * charWidthPx;
  const naturalPx = gutterWidthPx + charsPx + HSCROLL_PAD_PX;
  const effectivePx = Math.min(naturalPx, HSCROLL_MAX_CONTENT_PX);
  // The gutter and the pad are DOM boxes at natural size (the gutter never
  // scales), so only the character run compresses: scale maps it so that
  // gutter + chars*scale + pad lands exactly on the capped content width and
  // the line tail stays reachable (T12b P0-2 — scaling the gutter too made the
  // rendered slice overshoot its allotted width by the gutter width).
  const scale =
    naturalPx > HSCROLL_MAX_CONTENT_PX && charsPx > 0
      ? Math.max(0.05, (effectivePx - gutterWidthPx - HSCROLL_PAD_PX) / charsPx)
      : 1;
  return { colsPerChar, charWidthPx, naturalPx, effectivePx, scale };
}

function sliceLeftPxForEntry(entry: LineEntry): number {
  const hm = horizontalMetrics(entry);
  return Math.max(0, (entry.sliceStart ?? 0) * hm.charWidthPx * hm.scale);
}

/** Viewport-derived first-batch slice budget: enough chars to fill the visible
 * band plus margin, with no fixed 2048-char prefix and no hold timer (T12b P0-1). */
function initialSliceCharsBudget(): number {
  if (!wordWrap) {
    const cell = Math.max(1, asciiCellPx);
    return Math.min(
      MAX_SLICE_CHARS,
      Math.ceil(viewportW / cell) + 2 * SLICE_MARGIN_CHARS + INITIAL_SLICE_MARGIN_CHARS,
    );
  }
  const rows = Math.ceil((viewportH + OVERSCAN_PX) / Math.max(1, unitRowH)) + 1;
  let colsPerChar = 1;
  if (encodingFamily() === 'utf16') colsPerChar = 2;
  else if (encodingFamily() === 'multibyte') colsPerChar = Math.max(1, Math.min(2, wideColsPerChar || 2));
  const eff =
    effectiveChars > 0
      ? effectiveChars
      : Math.max(
          MIN_EFFECTIVE_CHARS,
          Math.floor((viewportW - gutterWidthPx) / Math.max(1, asciiCellPx)),
        );
  const charsPerLine = Math.max(8, Math.ceil(eff / colsPerChar));
  return Math.min(
    MAX_SLICE_CHARS,
    Math.max(
      256,
      rows * charsPerLine + 2 * INITIAL_SLICE_MARGIN_CHARS,
    ),
  );
}

function appendSliceCharsFields(msg: Record<string, unknown>): void {
  msg.sliceChars = initialSliceCharsBudget();
}

interface DesiredSliceWindow {
  start: number;
  end: number;
  total: number;
  startVis: number;
}

/** Clamp a slice window to the single-request cap. The visible band (the
 * window before selection/hit extension) stays inside; a selection wider than
 * the cap can never fit one slice, and clamping here keeps every request
 * bounded and making progress instead of re-asking for the same oversized
 * window (T12b P1-4). */
function capSliceWindow(
  start: number,
  end: number,
  baseStart: number,
  totalChars: number,
): { start: number; end: number } {
  if (end - start <= MAX_SLICE_CHARS) return { start, end };
  let s = Math.max(start, end - MAX_SLICE_CHARS);
  if (baseStart < s) s = Math.min(baseStart, Math.max(0, totalChars - MAX_SLICE_CHARS));
  const e = Math.min(totalChars, s + MAX_SLICE_CHARS);
  return { start: s, end: Math.max(e, s + 1) };
}

function desiredSliceWindow(
  line: number,
  entry: LineEntry,
  first: number,
  baseTop: number,
  translateY: number,
): DesiredSliceWindow | null {
  if (maxChars > 0) return null;
  const st = entrySliceStats(entry);
  const totalChars = st.totalChars;
  const totalVis = entryTotalVis(entry);
  const hit =
    pendingHitReveal && pendingHitReveal.line === line && pendingHitReveal.gen === interactionGen
      ? pendingHitReveal
      : null;
  if (wordWrap) {
    const rowTop = translateY + topRelativeToFirst(line, first, baseTop);
    const boxH = rowBoxH(line);
    const rowViewTop = rowTop - effectiveScrollTop();
    const localTop = Math.max(0, -rowViewTop);
    const localBottom = Math.min(boxH, viewportH - rowViewTop);
    if (localBottom <= localTop && !hit) return null;
    const firstVis = localTop / Math.max(1, unitRowH);
    const lastVis = localBottom / Math.max(1, unitRowH);
    let startVisTarget = Math.max(0, Math.floor(firstVis) - SLICE_MARGIN_VIS_LINES);
    let endVisTarget = Math.min(totalVis, Math.ceil(lastVis) + SLICE_MARGIN_VIS_LINES);
    if (hit) {
      const hs = Math.max(0, hit.start);
      const he = Math.max(hs + 1, hit.end);
      const hitVis = Math.floor((hs * st.colsPerChar) / Math.max(1, effectiveChars));
      // A hit far outside the visible band gets its own viewport-sized band
      // (a single slice cannot span from the visible band to a million-char
      // distant hit); the hit is then scrolled into view by maybeRevealPendingHit.
      if (hitVis < firstVis - 1 || hitVis > lastVis + 1) {
        const viewVis = Math.max(1, Math.ceil(viewportH / Math.max(1, unitRowH)) + 1);
        const centeredTop = Math.max(0, Math.min(totalVis - 1, hitVis - Math.floor(viewVis * 0.35)));
        startVisTarget = Math.max(0, centeredTop - SLICE_MARGIN_VIS_LINES);
        endVisTarget = Math.min(totalVis, centeredTop + viewVis + SLICE_MARGIN_VIS_LINES);
      }
      const hStartVis = Math.floor((hs * st.colsPerChar) / Math.max(1, effectiveChars));
      const hEndVis = Math.ceil((he * st.colsPerChar) / Math.max(1, effectiveChars));
      startVisTarget = Math.min(startVisTarget, Math.max(0, hStartVis - SLICE_MARGIN_VIS_LINES));
      endVisTarget = Math.max(endVisTarget, Math.min(totalVis, hEndVis + SLICE_MARGIN_VIS_LINES));
    }
    const colsPerVis = Math.max(0.25, st.colsPerChar);
    const charsPerVis = Math.max(1, effectiveChars / colsPerVis);
    let start = Math.max(0, Math.floor(startVisTarget * charsPerVis));
    let end = Math.min(totalChars, Math.ceil(endVisTarget * charsPerVis));
    const baseStart = start; // visible band anchor for the cap below
    if (hit) {
      start = Math.min(start, Math.max(0, hit.start - SLICE_MARGIN_CHARS));
      end = Math.max(end, Math.min(totalChars, hit.end + SLICE_MARGIN_CHARS));
    }
    const selRange = liveSelectionCharRangeForLine(line) ?? pendingSelectionCharRangeForLine(line);
    if (selRange) {
      start = Math.min(start, Math.max(0, selRange.min - SLICE_MARGIN_CHARS));
      end = Math.max(end, Math.min(totalChars, selRange.max + SLICE_MARGIN_CHARS));
    }
    if (endVisTarget >= totalVis - 1) end = totalChars;
    ({ start, end } = capSliceWindow(start, end, baseStart, totalChars));
    if (!(end > start)) return null;
    // Placement always follows the same global column model as the height
    // mapping so startChar ↔ startVis stay consistent after unions.
    let startVis = Math.floor((start * Math.max(0.25, st.colsPerChar)) / Math.max(1, effectiveChars));
    startVis = Math.max(0, Math.min(Math.max(0, totalVis - 1), startVis));
    return { start, end, total: totalChars, startVis };
  }
  const hm = horizontalMetrics(entry);
  const pxPerChar = Math.max(0.05, hm.charWidthPx * hm.scale);
  const firstChar = Math.floor(Math.max(0, effectiveScrollLeft()) / pxPerChar);
  const visChars = Math.ceil(viewportW / pxPerChar) + 1;
  let start = Math.max(0, firstChar - SLICE_MARGIN_CHARS);
  let end = Math.min(totalChars, firstChar + visChars + SLICE_MARGIN_CHARS);
  const baseStart = start; // visible band anchor for the cap below
  if (hit) {
    start = Math.min(start, Math.max(0, hit.start - SLICE_MARGIN_CHARS));
    end = Math.max(end, Math.min(totalChars, hit.end + SLICE_MARGIN_CHARS));
  }
  const selRange = liveSelectionCharRangeForLine(line) ?? pendingSelectionCharRangeForLine(line);
  if (selRange) {
    start = Math.min(start, Math.max(0, selRange.min - SLICE_MARGIN_CHARS));
    end = Math.max(end, Math.min(totalChars, selRange.max + SLICE_MARGIN_CHARS));
  }
  ({ start, end } = capSliceWindow(start, end, baseStart, totalChars));
  if (!(end > start)) return null;
  return { start, end, total: totalChars, startVis: 0 };
}

/** True when the last measured slice still covers the visible vertical band
 * (random-byte wrap ratios can differ from the column model). */
function sliceCoversVisibleBand(
  line: number,
  entry: LineEntry,
  first: number,
  baseTop: number,
  translateY: number,
): boolean {
  if (!wordWrap) return true;
  if (entry.sliceMeasuredLines === undefined || entry.sliceMeasuredRev !== entry.sliceRev) return true;
  const rowTop = translateY + topRelativeToFirst(line, first, baseTop);
  const boxH = rowBoxH(line);
  const rowViewTop = rowTop - effectiveScrollTop();
  const localTop = Math.max(0, -rowViewTop);
  const localBottom = Math.min(boxH, viewportH - rowViewTop);
  if (localBottom <= localTop) return true;
  const firstVis = localTop / Math.max(1, unitRowH);
  const lastVis = localBottom / Math.max(1, unitRowH);
  const topVis = sliceTopVisForEntry(line, entry);
  return topVis <= firstVis + 0.5 && topVis + entry.sliceMeasuredLines >= lastVis - 0.5;
}

function ensureSliceForLine(
  line: number,
  entry: LineEntry | undefined,
  first: number,
  baseTop: number,
  translateY: number,
): void {
  if (!entry || !entry.sliced || maxChars > 0) return;
  const want = desiredSliceWindow(line, entry, first, baseTop, translateY);
  if (!want) return;
  const totalKnown = entry.total >= 0;
  const total = totalKnown ? entry.total : want.total;
  const wantStart = Math.max(0, Math.min(total, Math.floor(want.start)));
  let wantEnd = Math.ceil(want.end);
  wantEnd = totalKnown ? Math.min(total, wantEnd) : Math.max(wantStart + 1, wantEnd);
  if (wantEnd <= wantStart) return;
  const curStart = entry.sliceStart ?? 0;
  const curEnd = entry.sliceEnd ?? entry.text.length;
  if (
    curStart <= wantStart &&
    curEnd >= wantEnd &&
    sliceCoversVisibleBand(line, entry, first, baseTop, translateY)
  ) {
    return;
  }
  const inflight = sliceInflight.get(line);
  if (inflight) return; // wait for the in-flight slice; its reply re-renders
  const id = ++sliceSeq;
  const reqStart = wantStart;
  const reqEnd = Math.min(wantEnd, reqStart + MAX_SLICE_CHARS);
  const reqCount = Math.max(1, reqEnd - reqStart);
  // Loop brake: the same window asked over and over means the reply cannot
  // satisfy the caller (selection wider than the cap). Stop after the limit
  // and tell the user instead of spinning request→drop→render (T12b P1-4).
  const rep = sliceRepeat.get(line);
  if (rep && rep.start === reqStart && rep.end === reqStart + reqCount) {
    rep.count++;
    if (rep.count >= SLICE_REPEAT_REQUEST_LIMIT) {
      if (!rep.toasted) {
        rep.toasted = true;
        showToast(STR.sliceSelTooLarge, 'warn');
      }
      return;
    }
  } else {
    sliceRepeat.set(line, { start: reqStart, end: reqStart + reqCount, count: 1, toasted: false });
  }
  sliceInflight.set(line, {
    id,
    start: reqStart,
    end: reqStart + reqCount,
    startVis: want.startVis,
    gen: dataGen,
  });
  vscode.postMessage({
    type: 'reqLineSlice',
    id,
    line,
    charStart: reqStart,
    charCount: reqCount,
    gen: dataGen,
    mode: 'text',
  });
}

function scheduleLinesRetry(): void {
  if (linesRetryTimer !== 0) return;
  linesRetryTimer = window.setTimeout(() => {
    linesRetryTimer = 0;
    if (!initReceived || binaryMode) return;
    render();
  }, LINES_RETRY_MS);
}

function clearLinesRetry(): void {
  if (linesRetryTimer !== 0) {
    window.clearTimeout(linesRetryTimer);
    linesRetryTimer = 0;
  }
}

function applyLineSliceMessage(
  line: number,
  id: number,
  charStart: number,
  text: string,
  total: number,
  totalEstimated?: boolean,
  gen?: number,
  nextOffset?: number,
): void {
  if (gen !== undefined && gen !== dataGen) return; // stale epoch reply
  const pending = sliceInflight.get(line);
  if (!pending || pending.id !== id) return; // stale/unmatched reply
  const startVis = pending.startVis;
  sliceInflight.delete(line);
  const entry = lineCache.get(line);
  if (!entry || !entry.sliced) return;
  const oldText = entry.text;
  const oldStart = entry.sliceStart ?? 0;
  const oldEnd = entry.sliceEnd ?? oldText.length;
  // Exact span-derived start of line+1 (T12b P1-12): kept on the entry so
  // hit windows end at the true line end without padding the terminator.
  // Never written into lineOffsets — a lone entry there would punch holes
  // into the wrap layout's prefix-sum tables.
  if (typeof nextOffset === 'number' && nextOffset >= 0) entry.nextOffset = nextOffset;
  // Capture the selection against the OLD sliceStart before mutating the
  // entry; otherwise a moved window would remap old DOM offsets with the
  // new start and shift the saved logical selection (T12b item 9).
  const preSel = captureTextSelection();
  if (preSel) {
    pendingSelRestore = preSel;
    pendingSelRestoreSavedAt = performance.now();
  }
  let selRange = liveSelectionCharRangeForLine(line) ?? pendingSelectionCharRangeForLine(line);
  let newStart = Math.max(0, charStart);
  let newEnd = newStart + text.length;
  let newText = text;
  let mergedSlice = false;
  if (selRange && !(newStart <= selRange.min && newEnd >= selRange.max)) {
    const oldCovers = oldStart <= selRange.min && oldEnd >= selRange.max;
    if (oldCovers) {
      const mStart = Math.min(oldStart, newStart);
      const mEnd = Math.max(oldEnd, newEnd);
      // Overlapping/touching slices can be merged locally so the selected
      // characters stay in the DOM instead of clamping to a collapsed caret.
      if (newStart <= oldEnd && oldStart <= newEnd && mEnd - mStart <= MAX_SLICE_CHARS) {
        const parts: string[] = [];
        let s = mStart;
        while (s < mEnd) {
          if (s >= oldStart && s < oldEnd) {
            const take = Math.min(oldEnd, mEnd) - s;
            parts.push(oldText.slice(s - oldStart, s - oldStart + take));
            s += take;
          } else if (s >= newStart && s < newEnd) {
            const take = Math.min(newEnd, mEnd) - s;
            parts.push(text.slice(s - newStart, s - newStart + take));
            s += take;
          } else {
            break;
          }
        }
        if (s === mEnd) {
          newStart = mStart;
          newEnd = mEnd;
          newText = parts.join('');
          mergedSlice = mStart !== Math.max(0, charStart) || mEnd !== Math.max(0, charStart) + text.length;
        }
      }
    }
    if (!(newStart <= selRange.min && newEnd >= selRange.max)) {
      const drops = (sliceSelDrops.get(line) ?? 0) + 1;
      sliceSelDrops.set(line, drops);
      if (drops <= SLICE_SEL_DROP_LIMIT) {
        // Cannot keep the selection in one slice: drop this reply and let the
        // next render request a selection-aware window instead of collapsing.
        render();
        return;
      }
      // The selection is wider than one request cap — no window can ever
      // cover it. Stop retrying (ensureSliceForLine stops re-asking too),
      // apply the reply so the viewport still updates, and release the saved
      // restore that would otherwise keep demanding the impossible (T12b P1-4).
      sliceSelDrops.delete(line);
      sliceRepeat.delete(line);
      pendingSelRestore = null;
      selRange = null;
      showToast(STR.sliceSelTooLarge, 'warn');
    }
  } else if (selRange) {
    sliceSelDrops.delete(line);
    sliceRepeat.delete(line);
  }
  const contentChanged = oldText !== newText || oldStart !== newStart || oldEnd !== newEnd;
  let totalChanged = false;
  if (total >= 0) {
    const est = totalEstimated === true;
    if (entry.total !== total || entry.totalEstimated !== est) {
      entry.total = total;
      entry.totalEstimated = est;
      totalChanged = true;
    }
  }
  if (contentChanged) {
    lineCacheChars += newText.length - entry.text.length;
    entry.text = newText;
    entry.sliceStart = newStart;
    entry.sliceEnd = newEnd;
    const derivedVis = Math.floor(
      (newStart * (entry.colsPerChar ?? (encodingFamily() === 'utf16' ? 2 : 1))) /
        Math.max(1, effectiveChars),
    );
    entry.sliceTopVis = mergedSlice || startVis === undefined ? derivedVis : startVis;
    entry.sliceRev = (entry.sliceRev ?? 0) + 1;
    delete entry.sliceMeasuredRev;
    delete entry.sliceMeasuredLines;
    delete entry.sliceCharsPerVis;
    delete entry.tailVis;
  } else if (startVis !== undefined && entry.sliceTopVis === undefined) {
    entry.sliceTopVis = startVis;
  }
  if (contentChanged || totalChanged) {
    refreshEntrySliceStats(entry);
    noteEntryWidth(entry);
    if (totalChanged && !contentChanged) {
      // A corrected total can change the row's whole virtual height: rebuild
      // the suffix while keeping the reader on the same top line.
      delete entry.tailVis;
      delete entry.sliceMeasuredRev;
      delete entry.sliceMeasuredLines;
    }
    if (wrapPerLine() && totalChanged) {
      const anchor = captureScrollAnchor();
      if (line < lineOffsets.length) rewriteWrapTopsSuffix(line);
      updateSpacerHeight();
      restoreScrollAnchor(anchor);
    }
  }
  sliceRepliesApplied++;
  sliceRepeat.delete(line); // progress: the loop brake must not trip on the next request
  render();
}

function applyLineSliceError(line: number, id: number, gen?: number): void {
  if (gen !== undefined && gen !== dataGen) return;
  const pending = sliceInflight.get(line);
  if (!pending || pending.id !== id) return;
  sliceInflight.delete(line);
  sliceRepeat.delete(line); // error retries legitimately re-ask the same window
  scheduleLinesRetry();
}

let sliceMeasureActive = false;

/** Measure the actual rendered line count of freshly applied slices and correct
 * the row layout: random-byte wrap ratios differ from the column model, and a
 * tail slice's measured height must end exactly at the row box bottom (T12b
 * P0-2: no overflow, no blank gap). */
function measureRenderedSlicesAndCorrect(): void {
  if (sliceMeasureActive || textDragActive || !wrapPerLine() || !wordWrap) return;
  const candidates: { line: number; entry: LineEntry; r: { root: HTMLElement; ct: HTMLElement } }[] = [];
  for (const [line, r] of rowEls) {
    if (r.root.dataset.parked === '1') continue; // off-screen; measure when visible
    const entry = lineCache.get(line);
    if (!entry?.sliced) continue;
    if (entry.sliceMeasuredRev !== entry.sliceRev) {
      candidates.push({ line, entry, r });
    }
  }
  if (candidates.length === 0) return;
  sliceMeasureActive = true;
  try {
    let minChanged = Infinity;
    let layoutChanged = false;
    for (const { line, entry, r } of candidates) {
      const sl = r.ct.querySelector('.sl') as HTMLElement | null;
      if (!sl) continue;
      const lines = measureRenderedSliceLines(sl);
      if (lines <= 0) continue;
      entry.sliceMeasuredRev = entry.sliceRev ?? 0;
      entry.sliceMeasuredLines = lines;
      entry.sliceCharsPerVis = Math.max(
        1,
        ((entry.sliceEnd ?? 0) - (entry.sliceStart ?? 0)) / lines,
      );
      const st = entrySliceStats(entry);
      const isTail = (entry.sliceEnd ?? 0) >= st.totalChars;
      if (isTail) {
        const topVis = entry.sliceTopVis ?? sliceTopVisForEntry(line, entry);
        const newTailVis = Math.max(1, topVis + lines);
        if (entry.tailVis !== newTailVis) {
          entry.tailVis = newTailVis;
          layoutChanged = true;
          if (line < minChanged) minChanged = line;
        }
      }
    }
    if (layoutChanged && minChanged < lineOffsets.length) {
      const anchor = captureScrollAnchor();
      rewriteWrapTopsSuffix(minChanged);
      updateSpacerHeight();
      restoreScrollAnchor(anchor);
      render();
    }
  } finally {
    sliceMeasureActive = false;
  }
}

function measureRenderedSliceLines(sl: HTMLElement): number {
  try {
    const rect = sl.getBoundingClientRect();
    if (rect.height <= 0) return 0;
    return Math.max(1, Math.round(rect.height / Math.max(1, unitRowH)));
  } catch {
    degradationCounts.wrapMeasure++;
    return 0;
  }
}

/** Scroll a search hit that lies inside a sliced line's undisplayed segment
 * into view once a slice carrying it has landed (T12b item 8). */
function maybeRevealPendingHit(): void {
  const target = pendingHitReveal;
  if (!target) return;
  if (target.gen !== interactionGen) {
    pendingHitReveal = null;
    return;
  }
  const entry = lineCache.get(target.line);
  if (!entry) return;
  if (!entry.sliced) {
    pendingHitReveal = null;
    return;
  }
  const sliceStart = entry.sliceStart ?? 0;
  const sliceEnd = entry.sliceEnd ?? sliceStart + entry.text.length;
  if (!(sliceStart <= target.start && sliceEnd >= target.end)) return; // slice request in flight
  const st = entrySliceStats(entry);
  if (wordWrap) {
    const hitVis = Math.floor(
      (Math.max(0, target.start) * Math.max(0.25, st.colsPerChar)) / Math.max(1, effectiveChars),
    );
    const lineTop = scrollToY(target.line);
    const hitTop = lineTop + hitVis * Math.max(1, unitRowH);
    const viewTop = effectiveScrollTop();
    const targetTop = Math.floor(viewportH * 0.35);
    const desiredTop = Math.max(0, hitTop - targetTop);
    const marginTop = unitRowH * 1.5;
    const marginBottom = unitRowH * 2;
    if (hitTop < viewTop + marginTop || hitTop > viewTop + viewportH - marginBottom) {
      if (Math.abs(desiredTop - viewTop) > unitRowH * 0.5) {
        setScrollerTop(desiredTop);
        render();
      }
      return;
    }
  } else {
    const hm = horizontalMetrics(entry);
    const x = Math.max(0, target.start) * hm.charWidthPx * hm.scale;
    const viewLeft = effectiveScrollLeft();
    const charPx = Math.max(1, hm.charWidthPx * hm.scale);
    if (x < viewLeft || x > viewLeft + viewportW - charPx * 4) {
      setScrollerLeft(Math.max(0, x - Math.floor(viewportW * 0.2)));
      render();
      return;
    }
  }
  pendingHitReveal = null;
}

function renderCore(): void {
  // Snapshot the tracked scroll position before mutating DOM: render must not
  // read foot-layout properties once text/style writes are pending (T12b K2-a).
  const prevTop = renderScrollTopOverride;
  const prevLeft = renderScrollLeftCache;
  if (prevTop === null) renderScrollTopOverride = scrollTracker.observed.top;
  if (prevLeft === null) renderScrollLeftCache = scrollTracker.observed.left;
  try {
    renderCoreImpl();
  } finally {
    renderScrollTopOverride = prevTop;
    renderScrollLeftCache = prevLeft;
  }
}

function renderCoreImpl(): void {
  if (!initReceived) return;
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
  // Selection capture is layout-free (text-node length sums, no Range layout):
  // keep tracking endpoints during drags too so a slice reply/late batch that
  // rebuilds an endpoint row can restore the native selection instead of
  // letting it collapse (T12b fatal item 5 / item 9).
  renderProfiler?.mark?.(1);
  const capturedSel = captureTextSelection();
  renderProfiler?.mark?.(0);
  const savedSel = pendingSelRestore ?? capturedSel;
  const selSpan = savedSel
    ? {
        lo: Math.min(savedSel.anchor.line, savedSel.focus.line),
        hi: Math.max(savedSel.anchor.line, savedSel.focus.line),
      }
    : null;

  let retainedOutRows = 0;
  for (const [line, r] of rowEls) {
    if (line < lo || line >= hi) {
      // Scrolling an active editor out of the viewport must commit, never
      // silently drop the edit (blur does not fire when the node is removed).
      if (editingLine === line) {
        commitEdit();
        r.root.remove();
        rowEls.delete(line);
        if (editingLine === line) editingLine = -1;
        continue;
      }
      // Keep rows spanned by a live selection so scrolling inside the
      // selected range does not shrink the selected text (T11a sel-order).
      // Bounded: a drag auto-scroll in a compressed-layout file can span
      // tens of thousands of lines, and retaining every row made the DOM
      // grow to 2,500+ rows with 33-200 ms frames (measured with real mouse
      // input on a 9 GB ISO). Endpoint rows are always kept; intermediate
      // rows are kept only up to SELECTION_RETAIN_MAX_ROWS, after which
      // out-of-window rows are dropped. A selection spanning dropped rows
      // takes the host copyRangeText path (exact file text) instead of the
      // DOM copy, so nothing partial reaches the clipboard.
      if (selSpan && line >= selSpan.lo && line <= selSpan.hi) {
        const isEndpoint =
          savedSel !== null && (line === savedSel.anchor.line || line === savedSel.focus.line);
        if (isEndpoint || retainedOutRows < SELECTION_RETAIN_MAX_ROWS) {
          retainedOutRows++;
          // Park retained rows far outside the visible range and skip
          // per-frame positioning/slice work; otherwise every scroll frame
          // rewrites style+text for hundreds of rows (25-50 ms frames at 256
          // retained rows, measured). fillRow is still called so a parked
          // row's DOM (placeholder text, a slice reply on a selected endpoint)
          // stays in sync with lineCache — it returns on the O(1) signature
          // check when unchanged. Parked rows keep their text (and DOM
          // selection contribution) and are positioned normally when they
          // re-enter [lo, hi).
          fillRow(line, r, lineCache.get(line));
          if (r.root.dataset.parked !== '1') {
            r.root.dataset.parked = '1';
            r.root.style.top = '-30000000px';
          }
          continue;
        }
      }
      r.root.remove();
      rowEls.delete(line);
    }
  }
  const baseTop = wrapPerLine() ? topOfLine(first, rowTops, estRowH()) : 0;
  // Fine wheel mode places the rows block directly in natural px: its top is
  // scrollTop - intra so row `first` sits intra px above the viewport without
  // needing a fractional scrollTop.
  const translateY = renderTranslateY(first);
  // Same source as the scroll mapping: the block's top is exactly where
  // scrollToY(first) puts the viewport (uniform grid included).
  rowsEl.style.transform = `translateY(${translateY}px)`;
  lastRenderGeom = { first, baseTop, translateY, lo, hi };

  let missing = false;
  let anyFilled = false;
  let createdAny = false;
  const changedRows = new Set<number>();
  const measureAll = wrapMeasureAll;
  wrapMeasureAll = false;
  for (let i = lo; i < hi; i++) {
    renderProfiler?.count?.(0);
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
      insertTextRowOrdered(i, root);
      rowLineByRoot.set(root, i);
      r = { root, ln, ct };
      rowEls.set(i, r);
      wireRowEdit(i, r);
      createdAny = true;
      changedRows.add(i);
      renderProfiler?.count?.(1);
    }
    if (r.root.dataset.parked === '1') delete r.root.dataset.parked;
    positionTextRow(i, r, first, baseTop);
    renderProfiler?.mark?.(2);
    const filledRow = fillRow(i, r, entry);
    renderProfiler?.mark?.(0);
    renderProfiler?.count?.(filledRow ? 2 : 3);
    if (filledRow) {
      anyFilled = true;
      changedRows.add(i);
    }
    if (entry?.sliced) {
      renderProfiler?.count?.(5);
      renderProfiler?.mark?.(3);
      positionSliceElement(r, entry);
      ensureSliceForLine(i, entry, first, baseTop, translateY);
      renderProfiler?.mark?.(0);
    }
  }
  // Rows retained out of window by a live selection are parked in place by
  // the eviction loop above: no per-frame position/fill/slice work. They get
  // positioned and re-filled normally as soon as they re-enter [lo, hi).
  if (wrapPerLine() && (measureAll || changedRows.size > 0)) {
    renderProfiler?.mark?.(4);
    applyMeasuredWrapRows(changedRows, measureAll);
    renderProfiler?.mark?.(0);
  }
  renderProfiler?.mark?.(5);
  applyContentWidth();
  renderProfiler?.mark?.(0);
  renderProfiler?.mark?.(6);
  if (pendingSelRestore) {
    const need =
      selectionEndpointNeedsRestore(pendingSelRestore.anchor) ||
      selectionEndpointNeedsRestore(pendingSelRestore.focus);
    if (!need || restoreTextSelection(pendingSelRestore)) pendingSelRestore = null;
  } else if (capturedSel) {
    restoreTextSelectionIfNeeded(capturedSel);
  }
  renderProfiler?.mark?.(0);
  if (missing) {
    let reqLo = lo;
    let reqHi = hi;
    // First screen: ask for a full viewport's worth even when the pre-reveal
    // estimate is small, so the post-reveal resize never issues a second
    // request for the same top window (T12b K1-c / first screen (0,55)).
    if (!initialLinesRequested && lo === 0) {
      initialLinesRequested = true;
      reqHi = Math.min(totalLines, Math.max(hi, FIRST_SCREEN_MIN_ROWS));
    }
    // K5 prefetch: request one screen beyond the missing window both sides so
    // the next small scroll stays inside already-fetched lines.
    const pre = prefetchScreenRows();
    reqLo = Math.max(0, reqLo - pre);
    reqHi = Math.min(totalLines, reqHi + pre);
    requestLinesRange(reqLo, reqHi);
  }
  if (wrapPerLine() && (anyFilled || createdAny || measureAll)) {
    for (const line of changedRows) pendingWrapMeasureLines.add(line);
    scheduleWrapMeasure();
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
  const clientH = viewportH;
  const first = fineLine !== null ? fineLine : firstVisible(clientH);
  const intraFine = fineLine !== null ? fineIntra : 0;
  const baseY = fineLine !== null ? snapPx(scrollTop - intraFine) : scrollToY(first, clientH);
  binaryRowMap = { scrollTop, first, baseY, clientHeight: clientH, fineLine, fineIntra: intraFine };
  const { lo, hi } = visibleRange();
  lastRenderGeom = { first, baseTop: 0, translateY: baseY, lo, hi };
  for (const [line, r] of rowEls) {
    if (line < lo || line >= hi) {
      r.root.remove();
      rowEls.delete(line);
      binaryRowSigs.delete(line); // K3: the row's DOM is gone — its signature must go too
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
  // K5 prefetch: widen the run by one screen of rows each side so the next
  // small scroll hits warm rows instead of painting placeholders.
  const missingRun = firstMissingRowRun(lo, hi, hasBinaryRow);
  if (missingRun && totalRows > 0) {
    const pre = prefetchScreenRows();
    const firstRow = Math.max(0, missingRun.firstRow - pre);
    const lastRow = Math.min(totalRows - 1, missingRun.firstRow + missingRun.count - 1 + pre);
    if (lastRow >= firstRow) sendBinaryRows({ firstRow, count: lastRow - firstRow + 1 });
  }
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
  vscode.postMessage({ type: 'reqRows', firstRow: run.firstRow, count: run.count, mode: 'binary' });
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
  // Read-only browsing keeps a softer frame (K6): `ro` switches the outline style.
  if (absByte >= 0 && cursor.byte === absByte && zone === lastZone) cls += editMode ? ' cur' : ' cur ro';
  return cls;
}

/**
 * One hex row: sticky gutter = hex offset, hex cells (2ch per byte, a wider
 * gap after every `bytesPerGroup` bytes), ascii cells (1ch per byte, one
 * decoded character per byte — continuation bytes stay blank). Placeholder
 * columns past a short tail row — and rows not fetched yet — pad with dimmed
 * empties so both columns stay aligned (hexfile rule). createElement/
 * textContent only.
 *
 * K3 anti-flicker: a row is rebuilt only when its signature changes — row
 * data (identity/version/lengths), cursor, selection, search hits and grid
 * metrics all feed the signature, so any state a cell could render busts it.
 * Cursor/selection feed a row's signature only while they intersect that row
 * (review 0.4.9): a step or drag elsewhere must not rebuild the whole
 * window, and leaving the row flips the component to '' so stale cur/sel
 * classes always repaint away. editMode only shades the cursor frame, so it
 * rides inside the cursor component too.
 * An unchanged signature leaves the previous DOM untouched.
 */
function binaryRowSignature(i: number, row: BinaryRowJson | undefined): string {
  if (!row) return `ph|${bytesPerRow}|${bytesPerGroup}|${offsetWidth}`;
  const lo = row.offset;
  const hi = row.offset + row.bytes.length; // filled bytes only — empty cells render no cur/sel
  const cur =
    cursor.byte >= lo && cursor.byte < hi
      ? `${cursor.byte}|${cursor.nibble}|${lastZone}|${editMode ? 1 : 0}`
      : '';
  const sel =
    anchorByte >= 0 &&
    focusByte >= 0 &&
    Math.max(anchorByte, focusByte) >= lo &&
    Math.min(anchorByte, focusByte) < hi
      ? `${anchorByte}|${focusByte}`
      : '';
  return [
    row.offset,
    row.bytes.length,
    row.edited.length,
    binaryRowVers.get(row) ?? 0,
    hitSetVersion,
    cur,
    sel,
    bytesPerRow,
    bytesPerGroup,
    offsetWidth,
  ].join('|');
}

/** Probe-only rebuild counters (compiled out of production bundles): binary-sig
 * integration assertions measure skipped rebuilds across scroll frames. */
let binaryFillStats: { calls: number; rebuilds: number } | undefined;

function fillBinaryRow(i: number, r: { root: HTMLElement; ln: HTMLElement; ct: HTMLElement }): void {
  const row = hasBinaryRow(i) ? rowCache.get(i) : undefined;
  const sig = binaryRowSignature(i, row);
  if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__ && binaryFillStats) binaryFillStats.calls++;
  if (binaryRowSigs.get(i) === sig) return; // K3: identical content — keep the existing cells
  if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__ && binaryFillStats) binaryFillStats.rebuilds++;
  binaryRowSigs.set(i, sig);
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
  binaryRowVers.set(row, (binaryRowVers.get(row) ?? 0) + 1); // K3: invalidate the row's render signature
  if (!dirtyFlag) {
    dirtyFlag = true;
    updateToolbar();
  }
}

/** Scroll a binary row into the viewport (cursor/keyboard navigation). */
function ensureBinaryRowVisible(r: number): void {
  const top = firstVisible();
  const visible = Math.max(1, Math.floor((scroller.clientHeight || 400) / rowH));
  if (r < top) setScrollerTop(scrollToY(r));
  else if (r >= top + visible) setScrollerTop(scrollToY(Math.max(0, r - visible + 1)));
}

/** Drop cached binary rows overlapping [from, to]; render re-requests them. */
function invalidateBinaryRows(from: number, to: number): void {
  const lo = rowOfByte(from, bytesPerRow);
  const hi = rowOfByte(to, bytesPerRow);
  for (let r = lo; r <= hi; r++) {
    rowCache.delete(r);
    binaryRowSigs.delete(r); // K3: dropped data must rebuild, not skip
  }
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
  if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__ && binarySelFlushProbe) {
    const probeStart = performance.now();
    flushBinarySelectionBody();
    binarySelFlushProbe(performance.now() - probeStart);
    return;
  }
  flushBinarySelectionBody();
}
function flushBinarySelectionBody(): void {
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
        if (cell.classList.contains('cur')) {
          cell.classList.remove('cur');
          cell.classList.remove('ro'); // K6: the read-only frame rides on cur
        }
      }
    }
  }
  if (cursor.byte < 0) return;
  const rowIdx = Math.floor(cursor.byte / bytesPerRow);
  const row = rowEls.get(rowIdx);
  if (!row) return;
  const zoneSpan = row.ct.children[lastZone === 'hex' ? 0 : 1] as HTMLElement | undefined;
  if (!zoneSpan) return;
  const col = cursor.byte - rowIdx * bytesPerRow;
  const cell = zoneSpan.children[col] as HTMLElement | undefined;
  if (cell && cell.dataset.byte !== undefined) {
    cell.classList.add('cur');
    // K6: keep the painted frame identical to binaryCellClass output — a
    // softer dashed outline when the cursor browses in read-only mode.
    if (!editMode) cell.classList.add('ro');
  }
}

/** Row mapping for `scrollTop`: reuse the mapping written by renderBinary.
 * A miss happens when scrollTop changed before the next render; then derive
 * from the same-source firstVisible/scrollToY functions using the last known
 * clientHeight (one layout read only when no render mapping exists) and cache
 * it, so the rest of the gesture reads no layout. */
function binaryVisibleRowMap(scrollTop: number): BinaryRowMap {
  const cached = binaryRowMap;
  const intraFine = fineLine !== null ? fineIntra : 0;
  if (
    cached &&
    cached.scrollTop === scrollTop &&
    cached.fineLine === fineLine &&
    cached.fineIntra === intraFine
  ) {
    return cached;
  }
  const clientH = cached ? cached.clientHeight : scroller.clientHeight;
  const first = fineLine !== null ? fineLine : firstVisible(clientH);
  const baseY = fineLine !== null ? scrollTop - intraFine : scrollToY(first, clientH);
  const map: BinaryRowMap = {
    scrollTop,
    first,
    baseY,
    clientHeight: clientH,
    fineLine,
    fineIntra: intraFine,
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
  const rawContentY =
    fineLine !== null ? fineLine * rowH + fineIntra + relY : scrollTop + relY;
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
  // The browsing cursor follows clicks in edit AND read-only mode (K6); only
  // edit mode lets it write data below.
  cursor = { byte: hit.byte, nibble: 0 };
  syncBinaryCursorCell();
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

function sameRowRenderSig(a: RowRenderSig, b: RowRenderSig): boolean {
  return (
    a.missing === b.missing &&
    a.text === b.text &&
    a.total === b.total &&
    a.offset === b.offset &&
    a.hit === b.hit &&
    a.markKey === b.markKey &&
    a.editing === b.editing &&
    a.editorOpen === b.editorOpen &&
    a.syntax === b.syntax &&
    a.encoding === b.encoding &&
    a.reloadCount === b.reloadCount &&
    a.sliced === b.sliced &&
    a.sliceStart === b.sliceStart &&
    a.sliceEnd === b.sliceEnd &&
    a.sliceRev === b.sliceRev
  );
}

/** Position the sliced span inside its virtual row box. Runs on every render
 * (cheap style write) so measured layout corrections move the slice without
 * rebuilding its text nodes. In nowrap's compressed regime (natural line width
 * beyond HSCROLL_MAX_CONTENT_PX) the TEXT scales with the offset: previously
 * only sliceLeftPxForEntry shrank, so the slice text kept its natural width,
 * ran past the capped content width and made the line tail unreachable
 * (T12b P0-2: slRight 6123px vs viewport right 846px). */
function positionSliceElement(r: { ct: HTMLElement }, entry: LineEntry): void {
  const sl = r.ct.querySelector('.sl') as HTMLElement | null;
  if (!sl) return;
  if (wordWrap) {
    sl.style.top = `${slicedSliceTopPx(0, entry)}px`;
    sl.style.left = '';
    sl.style.transform = '';
  } else {
    sl.style.left = `${sliceLeftPxForEntry(entry)}px`;
    sl.style.top = '';
    const hm = horizontalMetrics(entry);
    if (hm.scale < 1) {
      // Geometric scaleX: exact, so the slice's rendered right edge lands
      // where the offset map says. A font-size write would drift with per-
      // glyph advance rounding at tiny sizes and re-clip the last chars.
      sl.style.transformOrigin = 'left top';
      sl.style.transform = `scaleX(${hm.scale})`;
    } else {
      sl.style.transform = '';
    }
  }
}

/** Row content — createElement/textContent only; untrusted data never hits innerHTML.
 * Returns true when the cell DOM was rebuilt (caller schedules the measured guard). */
function fillRow(i: number, r: { root: HTMLElement; ln: HTMLElement; ct: HTMLElement }, entry: LineEntry | undefined): boolean {
  const editing = editingLine === i;
  const editorOpen = editing && r.ct.isContentEditable;
  const hit = entry ? lineHasHit(i, entry) : false;
  const markKey =
    entry && pendingMark && pendingMark.line === i ? `${pendingMark.start}:${pendingMark.end}` : '';
  const sliced = entry?.sliced === true;
  const sliceStart = sliced ? entry?.sliceStart ?? 0 : 0;
  const sliceEnd = sliced ? entry?.sliceEnd ?? entry?.text.length ?? 0 : 0;
  const sliceRev = sliced ? entry?.sliceRev ?? 0 : 0;
  const next: RowRenderSig = {
    missing: !entry,
    text: entry ? entry.text : '',
    total: entry ? entry.total : -2,
    offset: entry ? entry.offset : -1,
    hit,
    markKey,
    editing,
    editorOpen,
    syntax: syntaxHighlight ? language : 'plain',
    encoding,
    reloadCount,
    sliced,
    sliceStart,
    sliceEnd,
    sliceRev,
  };
  const prev = rowRenderSig.get(r.root);
  if (prev && sameRowRenderSig(prev, next)) return false;
  rowRenderSig.set(r.root, next);
  r.ln.textContent = String(i + 1);
  if (!entry) {
    r.ct.textContent = '';
    r.ct.classList.remove('sliced');
    r.root.classList.remove('has-hit');
    delete r.root.dataset.sliceStart;
    return true;
  }
  r.root.classList.toggle('has-hit', hit);

  // active row editor owns the DOM — don't clobber mid-edit
  if (editingLine === i && r.ct.isContentEditable) return false;

  const mark = pendingMark && pendingMark.line === i ? pendingMark : null;
  if (sliced) {
    // R6: only the visible slice lives in the DOM, absolutely positioned at
    // its visual-line offset inside the virtual row box.
    r.root.dataset.sliceStart = String(sliceStart);
    r.ct.classList.add('sliced');
    r.ct.textContent = '';
    const sl = document.createElement('span');
    sl.className = 'sl';
    const sliceText = entry.text;
    let localMark: Mark | null = null;
    if (mark && mark.end > mark.start) {
      const ms = Math.max(0, Math.min(sliceText.length, mark.start - sliceStart));
      const me = Math.max(ms, Math.min(sliceText.length, mark.end - sliceStart));
      if (me > ms) localMark = { line: i, start: ms, end: me };
    }
    // Sliced rows keep syntax highlighting (tokens are computed for the slice
    // text itself, cached by text equality in tokensFor).
    const tokens = tokensFor(i, sliceText);
    if (tokens && tokens.length > 0) renderRichText(sl, sliceText, tokens, localMark);
    else renderPlainText(sl, sliceText, localMark);
    r.ct.appendChild(sl);
    positionSliceElement(r, entry);
    return true;
  }
  r.ct.classList.remove('sliced');
  delete r.root.dataset.sliceStart;

  const suffix = entrySuffixText(entry);
  const text = entry.text;
  const tokens = tokensFor(i, text);
  if (tokens && tokens.length > 0) renderRichText(r.ct, text, tokens, mark);
  else renderPlainText(r.ct, text, mark);

  if (suffix) {
    const sfx = document.createElement('span');
    sfx.className = 'sfx';
    sfx.textContent = suffix;
    sfx.style.opacity = '0.7';
    r.ct.appendChild(sfx);
  }
  return true;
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

function lineFullEndOffset(i: number, entry: LineEntry): number {
  const next = lineOffsets[i + 1] ?? entry.nextOffset;
  if (typeof next === 'number' && next > entry.offset) return next;
  if (i === totalLines - 1 && size > entry.offset) return size;
  const content = entry.contentBytes ?? (entry.sliced ? 0 : entry.text.length);
  const termUpper = encoding === 'utf16le' || encoding === 'utf16be' ? 4 : 2;
  if (content > 0) return entry.offset + content + termUpper;
  return entry.offset + entry.text.length + termUpper;
}

function lineHasHit(i: number, entry: LineEntry): boolean {
  if (hits.length === 0) return false;
  // Full line span, not the visible slice length: a hit inside an undisplayed
  // tail segment still marks the row (T12b item 8).
  const end = lineFullEndOffset(i, entry);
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
    showToast(
      entry.sliced && maxChars === 0 ? (STR.editSliced ?? STR.editTruncated) : STR.editTruncated,
      'warn',
    );
    return;
  }
  // Strip token spans and the "…(+n more)" truncation suffix: the editor must
  // hold the raw line text, and the commit reads textContent back verbatim.
  ct.textContent = entry.text;
  const editRoot = ct.closest('.row') as HTMLElement | null;
  if (editRoot) rowRenderSig.delete(editRoot); // editor owns DOM now; redraw after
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
  const savedSel = captureTextSelection();
  fillRow(line, r, cached); // restore original text (tokens included)
  restoreTextSelectionIfNeeded(savedSel);
}

function cleanupEditor(ct: HTMLElement): void {
  ct.contentEditable = 'false';
  ct.removeEventListener('keydown', editKeydown);
  ct.removeEventListener('blur', editBlur);
  const root = ct.closest('.row') as HTMLElement | null;
  if (root) rowRenderSig.delete(root); // next fillRow rebuilds from cache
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

/** Cache key of the last top info-bar render (binary mode, K7). */
let lastTopStatusText = '';

function updateStatus(): void {
  if (!binaryMode) {
    if (lastStatusText !== '') {
      lastStatusText = '';
      statusBar.textContent = '';
    }
    // Text mode: updateToolbar owns the top info bar; drop our diff cache so a
    // later mode switch rebuilds the toolbar-owned DOM from scratch.
    lastTopStatusText = '';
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
    searchPct,
    modeSwitchEstimated ? 1 : 0,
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
  const mapped = statusSegments.map((s) =>
    s.kind === 'plain' ? { text: s.text } : { text: s.text, cls: STATUS_CLASS[s.kind] },
  );
  // Transient search-progress / mode-switch estimate hints ride the same top
  // bar exactly as they did when updateToolbar owned this element.
  if (searchPct >= 0) {
    mapped.push({ text: ' · ' });
    mapped.push({ text: STR.searchingFmt.replace('{p}', String(searchPct)), cls: 'sel' });
  }
  if (modeSwitchEstimated) {
    mapped.push({ text: ' · ' });
    mapped.push({ text: STR.modeSwitchIndexEstimate, cls: 'sel' });
  }
  syncSegmentText(statusBar, mapped);
  // K7: the binary info bar lives in the toolbar again — same segmented
  // content (size/encoding/row/offset/selection), updated on the same key.
  if (lastTopStatusText === '') statusEl.textContent = ''; // drop text-mode spans before diffing
  syncSegmentText(statusEl, mapped);
  lastTopStatusText = key;
}

function updateToolbar(): void {
  if (binaryMode) binaryGridGeomDirty = true;
  const locating = pendingModeLocate !== null;
  modeToggleBtn.disabled = locating;
  modeToggleBtn.textContent = locating
    ? STR.modeSwitchLocating
    : binaryMode
      ? STR.switchToText
      : STR.switchToHex;
  modeToggleBtn.title = locating
    ? STR.modeSwitchLocating
    : binaryMode
      ? STR.switchToTextTitle
      : STR.switchToHexTitle;
  modeToggleBtn.style.display = '';
  saveBtn.classList.toggle('dirty', dirtyFlag);
  editBtn.classList.toggle('on', editMode);
  if (!binaryMode) wrapBtn.classList.toggle('on', wordWrap);
  copyHexBtn.style.display = binaryMode ? '' : 'none';
  copyTextBtn.style.display = binaryMode ? '' : 'none';
  // K8: the copy group separators only exist while the copy buttons do.
  sepAfterEdit.style.display = binaryMode ? '' : 'none';
  sepAfterCopy.style.display = binaryMode ? '' : 'none';
  encodingLabel.style.display = binaryMode ? '' : 'none';
  modeLabel.style.display = binaryMode && editMode ? '' : 'none';
  // K7: the info bar stays visible in the toolbar in every mode. In binary mode
  // its content (size/encoding/row/offset/selection) is updateStatus's job —
  // the segments refresh on every render there — so skip the text here.
  statusEl.style.display = '';
  if (binaryMode && editMode) modeLabel.textContent = dirtyFlag ? `${STR.editing} · ${STR.unsaved}` : STR.editing;
  else modeLabel.textContent = '';
  modeLabel.classList.toggle('dirty', binaryMode && editMode && dirtyFlag);
  if (binaryMode) {
    updateCount();
    updateStatus();
    return;
  }
  const base = [formatFileSize(size), STR.linesFmt.replace('{n}', fmtInt(totalLines)), labelOf(encoding as EncodingSetting)];
  const segments: SpanSegment[] = [];
  const add = (text: string, cls: SpanClass = 'v'): void => {
    if (segments.length > 0) segments.push({ text: ' · ' });
    segments.push({ text, cls });
  };
  for (const part of base) add(part, 'v');
  if (!scanDone) add(STR.indexingFmt.replace('{p}', String(indexPct)), 'v');
  const showEstimate =
    modeSwitchEstimated ||
    (pendingInitialLocate !== null &&
      pendingInitialLocate.gen === interactionGen &&
      pendingInitialLocate.estimated);
  if (showEstimate) add(STR.modeSwitchIndexEstimate, 'sel');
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
  // Config/reload/encoding/mode teardown invalidates every in-flight slice
  // reply from the previous epoch (T12b item 10).
  dataGen++;
  clearFinePos();
  // A config/reload that tears down the rows must not silently drop an edit
  // or a live selection: capture (line, char) before the old DOM is removed.
  if (editingLine >= 0) commitEdit();
  const savedSel = captureTextSelection();
  if (savedSel) {
    pendingSelRestore = savedSel;
    pendingSelRestoreSavedAt = performance.now();
  }
  // Natural-flow wrap rebuilds the whole DOM: keep the current top line.
  if (fullWrap && fullPendingTop === null) fullPendingTop = firstVisible();
  lineCache.clear();
  lineCacheChars = 0;
  maxKnownLineCols = 0;
  hasSlicedLines = false;
  pendingHitReveal = null;
  clearLinesRetry();
  tokenCache.clear();
  clearPendingTextReqs();
  sliceInflight.clear();
  sliceRepeat.clear();
  sliceSelDrops.clear();
  initialLinesRequested = false;
  lastRenderGeom = null;
  lineSamples.clear();
  wrapSampleBytes = 0;
  wrapSampleChars = 0;
  wrapSampleCols = 0;
  layoutSampleBytesPerChar = DEFAULT_BYTES_PER_CHAR;
  layoutSampleColsPerChar = DEFAULT_COLS_PER_CHAR;
  rowCache.clear(); // binary rows re-fetch with pending edits overlaid
  binaryRowSigs.clear(); // K3: rebuilt rows must not inherit stale signatures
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
  wrapMeasureAll = true;
  pendingWrapMeasureLines.clear();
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
  const overCount = lineCache.size > CACHE_EVICT_HI;
  const overChars = lineCacheChars > LINE_CACHE_CHAR_LIMIT;
  if (!overCount && !overChars) return;
  const { lo, hi } = visibleRange();
  if (overChars) {
    // R6: long lines leave first (largest cached text), never the visible
    // window, until the char budget has headroom again.
    const entries: { line: number; chars: number }[] = [];
    for (const [line, entry] of lineCache) entries.push({ line, chars: entry.text.length });
    const drop = pickEvictionLines(
      entries,
      lo,
      hi,
      LINE_CACHE_CHAR_LIMIT,
      Math.floor(LINE_CACHE_CHAR_LIMIT * 0.75),
    );
    // Parked selection-retained rows keep their entry: char offsets and slice
    // starts are mapped through lineCache, and the row DOM is not re-filled
    // while parked (a missing entry would shift its saved selection chars).
    for (const line of drop) {
      if (isParkedRow(line)) continue;
      removeCachedLine(line);
    }
  }
  if (lineCache.size <= CACHE_EVICT_HI) return;
  // Map iteration is insertion-ordered (≈ line order), so the oldest entries
  // leave first; entries inside the window are never touched.
  for (const key of lineCache.keys()) {
    if (lineCache.size <= CACHE_EVICT_LO) break;
    if (key >= lo && key < hi) continue;
    if (isParkedRow(key)) continue;
    removeCachedLine(key);
  }
}

function applyTabSize(n: number): void {
  const v = Number.isFinite(n) && n > 0 ? Math.floor(n) : 4;
  if (v === tabSize) {
    document.documentElement.style.setProperty('--tab-size', String(v));
    return;
  }
  tabSize = v;
  document.documentElement.style.setProperty('--tab-size', String(v));
  invalidateEntryColumns();
  if (wrapPerLine()) {
    wrapMeasureAll = true;
    scheduleWrapMeasure();
  }
}

// ---- test-only text probe (T11a integration assertions) ----
// Entire probe surface is dead-code-eliminated in production builds via
// esbuild define __BIGFILE_PROBE__ = false.
if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__) {
interface TextProbeReq {
  type: 'textProbe';
  seq: number;
  op: 'snapshot' | 'setScroll' | 'markTextNodes' | 'selectRange' | 'clearSelection' | 'dragSelect' | 'dragAbort' | 'pointerCaptureProbe' | 'bodyKeyScroll' | 'scrollKey' | 'keyPress' | 'resetWidth' | 'hold';
  scrollTop?: number;
  scrollLeft?: number;
  render?: boolean;
  /** Probe-only: treat setScroll as a user-initiated scroll (no expected mark). */
  userScroll?: boolean;
  fromLine?: number;
  fromChar?: number;
  toLine?: number;
  toChar?: number;
  rightInset?: number;
  key?: string;
  scrollDelta?: number;
  targetY?: 'row' | 'belowRows';
  targetX?: 'scrollbar' | 'contentEdge';
}

let probeMarks: Map<number, ChildNode> | null = null;
let probeCaptureResult: Record<string, unknown> | null = null;

function probeRound1(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : 0;
}

function probeSelectionPoint(node: Node | null, offset: number): {
  line: number | null;
  char: number | null;
  offset: number;
  connected: boolean;
  nodeType: number;
  parentClass: string;
} {
  if (!node) {
    return { line: null, char: null, offset, connected: false, nodeType: 0, parentClass: '' };
  }
  const line = textRowLineOfNode(node);
  const parent =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as HTMLElement).className
      : (node.parentElement?.className ?? '');
  return {
    line,
    char: line === null ? null : charOffsetInRowNode(node, offset, line),
    offset,
    connected: node.isConnected,
    nodeType: node.nodeType,
    parentClass: String(parent),
  };
}

function buildTextProbeSnapshot(seq: number, errors: string[]): Record<string, unknown> {
  const unit = unitRowH > 0 ? unitRowH : 1;
  const rows: Record<string, unknown>[] = [];
  for (const [line, r] of rowEls) {
    const rect = r.root.getBoundingClientRect();
    const text = r.ct.textContent ?? '';
    let spanH = 0;
    let renderedLines = 0;
    let rectLines = 0;
    let rectCols = 0;
    try {
      if (r.ct.childNodes.length > 0) {
        const rg = document.createRange();
        rg.selectNodeContents(r.ct);
        const rrs = Array.from(rg.getClientRects()).filter((x) => x.width > 0 || x.height > 0);
        const tops = new Set<number>();
        let minTop = Infinity;
        let maxBot = -Infinity;
        const lineBoxes = new Map<number, { left: number; right: number }>();
        for (const x of rrs) {
          tops.add(Math.round(x.top * 2) / 2);
          if (x.top < minTop) minTop = x.top;
          if (x.bottom > maxBot) maxBot = x.bottom;
        }
        for (const x of rrs) {
          const idx = Math.round((x.top - minTop) / unit);
          const cur = lineBoxes.get(idx);
          if (!cur) lineBoxes.set(idx, { left: x.left, right: x.right });
          else {
            if (x.left < cur.left) cur.left = x.left;
            if (x.right > cur.right) cur.right = x.right;
          }
        }
        let rectPx = 0;
        for (const lb of lineBoxes.values()) rectPx += Math.max(0, lb.right - lb.left);
        renderedLines = tops.size;
        rectLines = lineBoxes.size;
        rectCols = asciiCellPx > 0 ? probeRound1(rectPx / asciiCellPx) : 0;
        spanH = Number.isFinite(minTop) ? maxBot - minTop : 0;
      }
    } catch (e) {
      errors.push(`row rects: ${String(e)}`);
    }
    const o = lineOffsets[line];
    const nx = lineOffsets[line + 1];
    let rawBytes = -1;
    if (typeof o === 'number' && o >= 0) {
      if (typeof nx === 'number' && nx >= 0 && nx > o) rawBytes = nx - o;
      else if (line === totalLines - 1 && size > o) rawBytes = size - o;
    }
    const entry = lineCache.get(line);
    const cs = getComputedStyle(r.ct);
    const baseLen = lineDisplayLengthAt(line);
    // baseVis is the estimator value recorded BEFORE DOM measurement
    // (independent from contentLines, which is derived from rendered rects).
    const baseVis = entry
      ? entry.sliced
        ? visForDisplayCols(displayedColumnsOfEntry(line, entry))
        : entry.preMeasureVis !== undefined
          ? entry.preMeasureVis
          : estimatedVisForEntry(entry)
      : baseLen >= 0
        ? visForDisplayCols(baseLen)
        : -1;
    rows.push({
      line,
      top: probeRound1(rect.top),
      left: probeRound1(rect.left),
      height: probeRound1(rect.height),
      bottom: probeRound1(rect.bottom),
      textLen: text.length,
      textTail: text.slice(-64),
      textHead: text.slice(0, 32),
      suffixText: (r.ct.querySelector('.sfx') as HTMLElement | null)?.textContent ?? '',
      sliced: entry?.sliced === true,
      sliceStart: entry?.sliceStart ?? -1,
      sliceEnd: entry?.sliceEnd ?? -1,
      spanH: probeRound1(spanH),
      renderedLines,
      rectLines,
      rectCols,
      contentLines: spanH > 0 ? Math.max(1, Math.round(spanH / unit)) : 0,
      visAt: visLinesAt(line),
      baseVis,
      overrideVis: visOverrides.get(line) ?? -1,
      boxH: probeRound1(rowBoxH(line)),
      ctWidth: probeRound1(r.ct.clientWidth),
      ctScrollWidth: probeRound1(r.ct.scrollWidth),
      lineHeight: cs.lineHeight,
      fontSize: cs.fontSize,
      inlineHeight: r.root.style.height || '',
      rawBytes,
      entryTotal: entry ? entry.total : -2,
      entryCols: entry && entry.cols !== undefined ? probeRound1(entry.cols) : -1,
    });
  }
  rows.sort((a, b) => Number(a.line) - Number(b.line));
  const domOrder: number[] = [];
  for (const el of Array.from(rowsEl.children)) {
    const ln = el.querySelector('.ln');
    const n = ln ? Number(ln.textContent) : NaN;
    domOrder.push(Number.isFinite(n) ? n - 1 : -1);
  }
  let domOrderScrambled = false;
  for (let i = 1; i < domOrder.length; i++) {
    if (domOrder[i] < domOrder[i - 1]) {
      domOrderScrambled = true;
      break;
    }
  }
  const sel = window.getSelection();
  const selection = {
    rangeCount: sel ? sel.rangeCount : 0,
    textLen: sel ? sel.toString().length : 0,
    collapsed: sel ? sel.isCollapsed : true,
    anchor: probeSelectionPoint(sel ? sel.anchorNode : null, sel ? sel.anchorOffset : 0),
    focus: probeSelectionPoint(sel ? sel.focusNode : null, sel ? sel.focusOffset : 0),
    contained: [] as number[],
    rectCount: 0,
  };
  if (sel) {
    if (sel.rangeCount > 0) {
      try {
        selection.rectCount = sel.getRangeAt(0).getClientRects().length;
      } catch (e) {
        errors.push(`selection rects: ${String(e)}`);
      }
    }
  }
  if (sel) {
    for (const [line, r] of rowEls) {
      try {
        if (sel.containsNode(r.ct, true)) selection.contained.push(line);
      } catch (e) {
        errors.push(`selection contains line ${line}: ${String(e)}`);
      }
    }
    selection.contained.sort((a, b) => a - b);
  }
  const nodeStability = { marked: 0, same: 0, changed: 0, missing: 0, changedLines: [] as number[] };
  if (probeMarks) {
    for (const [line, node] of probeMarks) {
      nodeStability.marked++;
      const r = rowEls.get(line);
      if (!r) nodeStability.missing++;
      else if (r.ct.firstChild === node) nodeStability.same++;
      else {
        nodeStability.changed++;
        if (nodeStability.changedLines.length < 20) nodeStability.changedLines.push(line);
      }
    }
  }
  const sr = scroller.getBoundingClientRect();
  let lineColumnsCacheSize = 0;
  for (const entry of lineCache.values()) {
    if (entry.cols !== undefined) lineColumnsCacheSize++;
  }
  let suffixCount = 0;
  for (const [, r] of rowEls) suffixCount += r.ct.querySelectorAll('.sfx').length;
  return {
    type: 'textProbeResult',
    seq,
    bodyClass: document.body.className,
    wrapPerLine: wrapPerLine(),
    fullWrap,
    wordWrap,
    wrapLines,
    encoding,
    maxChars,
    suffixCount,
    lineCacheChars,
    effectiveChars,
    unitRowH: probeRound1(unitRowH),
    rowH: probeRound1(rowH),
    scrollTop: probeRound1(scroller.scrollTop),
    scrollLeft: probeRound1(scroller.scrollLeft),
    scrollerTop: probeRound1(sr.top),
    scrollerClientHeight: scroller.clientHeight,
    scrollerClientWidth: scroller.clientWidth,
    scrollHeight: scroller.scrollHeight,
    scrollWidth: scroller.scrollWidth,
    spacerH: probeRound1(spacerH),
    contentWidth: probeRound1(contentWidth),
    totalLines,
    rows,
    domOrder,
    domOrderScrambled,
    selection,
    nodeStability,
    lineCacheSize: lineCache.size,
    lineColumnsCacheSize,
    statsRebuilds,
    dragActive: textDragActive,
    pointerCaptureProbe: probeCaptureResult ?? undefined,
    userScrollCount,
    degraded: { ...degradationCounts },
    errors,
  };
}

function handleTextProbe(req: TextProbeReq): void {
  const errors: string[] = [];
  try {
    switch (req.op) {
      case 'setScroll': {
        const hasTop = typeof req.scrollTop === 'number' && Number.isFinite(req.scrollTop);
        const hasLeft = typeof req.scrollLeft === 'number' && Number.isFinite(req.scrollLeft);
        if (req.userScroll === true) {
          // Simulate a user scroll: move the position WITHOUT marking it as a
          // programmatic expectation, then dispatch the scroll event.
          if (hasTop) scroller.scrollTop = Math.max(0, req.scrollTop as number);
          if (hasLeft) scroller.scrollLeft = Math.max(0, req.scrollLeft as number);
          scroller.dispatchEvent(new Event('scroll'));
        } else {
          if (hasTop) setScrollerTop(Math.max(0, req.scrollTop as number));
          if (hasLeft) setScrollerLeft(Math.max(0, req.scrollLeft as number));
        }
        if (req.render !== false) render();
        break;
      }
      case 'markTextNodes': {
        const marks = new Map<number, ChildNode>();
        for (const [line, r] of rowEls) {
          if (r.ct.firstChild) marks.set(line, r.ct.firstChild);
        }
        probeMarks = marks;
        break;
      }
      case 'selectRange': {
        const sel = window.getSelection();
        const fromLine = req.fromLine ?? -1;
        const toLine = req.toLine ?? -1;
        const r1 = rowEls.get(fromLine);
        const r2 = rowEls.get(toLine);
        if (!sel || !r1 || !r2) {
          errors.push(`selectRange missing row: ${fromLine}->${toLine}`);
          break;
        }
        const p1 = cellPositionAt(r1.ct, req.fromChar ?? 0);
        const p2 = cellPositionAt(r2.ct, req.toChar ?? 0);
        if (!p1 || !p2) {
          errors.push(`selectRange empty cell: ${fromLine}->${toLine}`);
          break;
        }
        sel.setBaseAndExtent(p1.node, p1.offset, p2.node, p2.offset);
        break;
      }
      case 'clearSelection': {
        const sel = window.getSelection();
        if (sel) sel.removeAllRanges();
        break;
      }
      case 'dragSelect': {
        const line = req.fromLine ?? -1;
        const r = rowEls.get(line);
        const sel = window.getSelection();
        if (!sel || !r) {
          errors.push(`dragSelect missing row: ${line}`);
          break;
        }
        const start = cellPositionAt(r.ct, req.fromChar ?? 0);
        if (!start) {
          errors.push(`dragSelect empty start: ${line}`);
          break;
        }
        sel.setBaseAndExtent(start.node, start.offset, start.node, start.offset);
        const sr = scroller.getBoundingClientRect();
        const rr = r.root.getBoundingClientRect();
        const x =
          req.targetX === 'contentEdge'
            ? sr.left + scroller.clientWidth - (req.rightInset ?? 1)
            : sr.right - (req.rightInset ?? 4);
        let y = rr.top + Math.min(unitRowH / 2, Math.max(1, rr.height / 2));
        if (req.targetY === 'belowRows') {
          let maxBottom = -Infinity;
          for (const r2 of rowEls.values()) {
            const b = r2.root.getBoundingClientRect().bottom;
            if (b > maxBottom) maxBottom = b;
          }
          y = (Number.isFinite(maxBottom) ? maxBottom : sr.top) + 12;
        }
        const hit = document.elementFromPoint(x, y) as HTMLElement | null;
        const hitCt = hit && typeof hit.closest === 'function' ? (hit.closest('.ct') as HTMLElement | null) : null;
        if (req.targetX !== 'scrollbar' && !req.targetY && hitCt && rowsEl.contains(hitCt)) {
          const cr = document.caretRangeFromPoint(x, y);
          if (cr && (cr.startContainer === r.ct || r.ct.contains(cr.startContainer))) {
            sel.setBaseAndExtent(start.node, start.offset, cr.startContainer, cr.startOffset);
            break;
          }
        }
        r.ct.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            clientX: rr.left + 4,
            clientY: y,
            pointerId: 99,
            pointerType: 'mouse',
          }),
        );
        window.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            buttons: 1,
            clientX: x,
            clientY: y,
            pointerId: 99,
            pointerType: 'mouse',
          }),
        );
        window.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            cancelable: true,
            buttons: 0,
            clientX: x,
            clientY: y,
            pointerId: 99,
            pointerType: 'mouse',
          }),
        );
        break;
      }
      case 'dragAbort': {
        const r = rowEls.get(req.fromLine ?? 0);
        const rect = (r ? r.root : rowsEl).getBoundingClientRect();
        const y = rect.top + Math.min(unitRowH / 2, Math.max(1, rect.height / 2));
        const x = rect.left + 8;
        const target = r ? r.ct : rowsEl;
        target.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            clientX: x,
            clientY: y,
            pointerId: 88,
            pointerType: 'mouse',
          }),
        );
        window.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            buttons: 0,
            clientX: x + 6,
            clientY: y,
            pointerId: 88,
            pointerType: 'mouse',
          }),
        );
        break;
      }
      case 'bodyKeyScroll': {
        const active = document.activeElement;
        if (active instanceof HTMLElement) active.blur();
        const key = req.key ?? 'PageDown';
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
        const delta =
          typeof req.scrollDelta === 'number' && Number.isFinite(req.scrollDelta)
            ? req.scrollDelta
            : Math.max(40, Math.round(scroller.clientHeight * 0.9));
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        scroller.scrollTop = Math.min(maxTop, Math.max(0, scroller.scrollTop + delta));
        render();
        break;
      }
      case 'resetWidth': {
        // Simulate a layout width reset (zoom/width-change equivalent that
        // narrows content and clamps scrollLeft): the clamp must be registered
        // as programmatic so pending post-scan corrections survive.
        resetContentWidth();
        restoreContentLeft();
        break;
      }
      case 'scrollKey': {
        // Dispatch the key on the focused scroller so the viewer's own
        // Home/End handler runs (and the window-level scroll-key guard too).
        const key = req.key ?? 'PageDown';
        scroller.focus();
        scroller.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        if (key !== 'Home' && key !== 'End') {
          const delta =
            typeof req.scrollDelta === 'number' && Number.isFinite(req.scrollDelta)
              ? req.scrollDelta
              : Math.max(40, Math.round(scroller.clientHeight * 0.9));
          const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          scroller.scrollTop = Math.min(maxTop, Math.max(0, scroller.scrollTop + delta));
          render();
        }
        break;
      }
      case 'keyPress': {
        // Dispatch a key on the focused scroller and nothing else (arrow-step):
        // any scrolling must come from the viewer's own key handlers, so the
        // native-scroll simulation of `scrollKey` would defeat the assertion.
        const key = req.key ?? 'ArrowDown';
        scroller.focus();
        scroller.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        break;
      }
      case 'pointerCaptureProbe': {
        // Regression: text-mode pointerdown must not call setPointerCapture
        // (pointer capture freezes Blink's native drag selection).
        const row = rowEls.get(req.fromLine ?? 0) ?? rowEls.values().next().value;
        if (!row) {
          errors.push('pointerCaptureProbe: no rendered row');
          break;
        }
        const sel0 = window.getSelection();
        if (sel0) sel0.removeAllRanges();
        const el = rowsEl as unknown as Record<string, unknown>;
        const hadSet = Object.prototype.hasOwnProperty.call(el, 'setPointerCapture');
        const hadRel = Object.prototype.hasOwnProperty.call(el, 'releasePointerCapture');
        const origSet = el['setPointerCapture'];
        const origRel = el['releasePointerCapture'];
        let captureCalls = 0;
        let releaseCalls = 0;
        el['setPointerCapture'] = () => {
          captureCalls++;
        };
        el['releasePointerCapture'] = () => {
          releaseCalls++;
        };
        try {
          const rr = row.root.getBoundingClientRect();
          row.ct.dispatchEvent(
            new PointerEvent('pointerdown', {
              bubbles: true,
              cancelable: true,
              button: 0,
              buttons: 1,
              clientX: rr.left + 4,
              clientY: rr.top + 4,
              pointerId: 71,
              pointerType: 'mouse',
            }),
          );
          const dragActiveDuringDown = textDragActive;
          window.dispatchEvent(
            new PointerEvent('pointerup', {
              bubbles: true,
              cancelable: true,
              buttons: 0,
              clientX: rr.left + 4,
              clientY: rr.top + 4,
              pointerId: 71,
              pointerType: 'mouse',
            }),
          );
          probeCaptureResult = {
            captureCalls,
            releaseCalls,
            dragActiveDuringDown,
            dragActiveAfterUp: textDragActive,
          };
        } finally {
          if (hadSet) el['setPointerCapture'] = origSet;
          else delete el['setPointerCapture'];
          if (hadRel) el['releasePointerCapture'] = origRel;
          else delete el['releasePointerCapture'];
        }
        break;
      }
      case 'hold':
        // Deliberately never reply: exercises host-side dispose rejection.
        return;
      case 'snapshot':
        break;
      default:
        errors.push(`unknown text probe op: ${String((req as { op?: unknown }).op)}`);
    }
  } catch (e) {
    errors.push(String(e));
  }
  vscode.postMessage(buildTextProbeSnapshot(req.seq, errors));
}

function handleWebviewProbe(req: ProbeWebviewMsg): void {
  if (typeof req.setScrollLeft === 'number' && Number.isFinite(req.setScrollLeft)) {
    setScrollerLeft(Math.max(0, req.setScrollLeft));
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
  const snap: WebviewProbeMsg = {
    type: 'webviewProbe',
    bodyClass: document.body.className,
    statusText: statusBar.textContent ?? '',
    /** K7: computed visibility of the bottom bar (must be none in binary). */
    statusDisplay: getComputedStyle(statusBar).display,
    binary: binaryMode,
    topByte:
      binaryMode && totalRows > 0
        ? (rowCache.get(firstRowIdx)?.offset ?? firstRowIdx * bytesPerRow)
        : binaryMode
          ? -1
          : (topByteOffsetForSwitch() ?? -1),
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
  vscode.postMessage(snap);
}

window.addEventListener('message', (ev: MessageEvent) => {
  const data = ev.data as { type?: string } | null;
  if (!data) return;
  if (data.type === 'textProbe') {
    ev.stopImmediatePropagation();
    handleTextProbe(data as TextProbeReq);
    return;
  }
  if (data.type === 'probeWebview') {
    ev.stopImmediatePropagation();
    handleWebviewProbe(data as ProbeWebviewMsg);
  }
});
}

// ---- host messages ----
window.addEventListener('message', (ev: MessageEvent) => {
  const m = ev.data as HostToWebviewMsg | BinaryHostToWebviewMsg;
  switch (m.type) {
    case 'init': {
      if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__ && probeInitAt < 0) {
        probeInitAt = performance.now();
      }
      stopBinaryDrag(); // reset any drag/coalesced flush state across mode switch/reload
      const ex = m as HostToWebviewMsg & {
        mode?: 'text' | 'binary';
        bytesPerRow?: number;
        bytesPerGroup?: number;
        initialByteOffset?: number;
        initialOffsetEstimated?: boolean;
      };
      pendingInitialLocate = null;
      pendingModeLocate = null;
      pendingReloadWrapAnchor = null;
      pendingWrapJumpLine = null;
      modeSwitchEstimated = false;
      // Fresh document state: allow the first post-init render to request its
      // first screen window exactly once (T12b K1-c).
      initReceived = true;
      dataGen++;
      clearPendingTextReqs();
      sliceInflight.clear();
      clearLinesRetry();
      hasSlicedLines = false;
      maxKnownLineCols = 0;
      pendingHitReveal = null;
      initialLinesRequested = false;
      lastRenderGeom = null;
      const initOffset =
        typeof ex.initialByteOffset === 'number' &&
        Number.isFinite(ex.initialByteOffset) &&
        ex.initialByteOffset >= 0
          ? Math.floor(ex.initialByteOffset)
          : undefined;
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
        binaryRowSigs.clear(); // K3: fresh grid — no row may keep a stale signature
        binaryRowCacheBpr = bytesPerRow;
        binaryInflight = [];
        lastBinaryReqRows = null;
        binaryReqRowsSent = 0;
        hitSet.clear();
        hitSetVersion++; // K3: signatures capture the hit set state
        hits = [];
        hitsTruncated = false;
        searchFinished = false;
        fullWrap = false;
      }
      let initialBinaryRow: number | undefined;
      if (initOffset !== undefined) {
        modeSwitchEstimated = ex.initialOffsetEstimated === true;
        if (binaryMode) {
          if (totalRows > 0) {
            initialBinaryRow = Math.min(totalRows - 1, rowOfByte(initOffset, bytesPerRow));
          }
        } else if (m.size > 0) {
          // Empty files have no line to locate — never leave a pending locate
          // dangling for a position that cannot exist.
          pendingInitialLocate = {
            offset: initOffset,
            gen: interactionGen,
            located: false,
            correcting: false,
            estimated: false,
          };
        }
      }
      resetTokenCache();
      applyStrings();
      refreshViewportMetrics();
      applyRowMetrics();
      resetContentWidth();
      if (!binaryMode) updateFullWrapMode();
      if (initialBinaryRow !== undefined) {
        updateSpacerHeight(); // scrollToY reads the current capped spacer height
        setScrollerTop(scrollToY(initialBinaryRow));
      }
      relayout();
      applyFontSize(m.fontSize); // persisted zoom lands before the first paint
      if (pendingInitialLocate !== null && !fullWrap) {
        // Ask for the batch starting at the line containing the offset; the
        // host answers with an in-progress line estimate when the target lies
        // beyond the scanned prefix, else an exact lines batch.
        const req: Record<string, unknown> = {
          type: 'reqLinesAtOffset',
          offset: pendingInitialLocate.offset,
          count: LOCATE_LINES_BATCH,
          initialLocate: true,
          mode: 'text',
        };
        appendSliceCharsFields(req);
        vscode.postMessage(req);
      }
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
      bumpInteractionGen();
      pendingReloadWrapAnchor = null;
      pendingWrapJumpLine = null;
      if (binaryMode) {
        relayout();
        setScrollerTop(scrollToY(top));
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
        setScrollerTop(scrollToY(top));
        render();
      } else {
        render();
      }
      wrapLayoutChanged = false;
      break;
    }
    case 'initialEstimate': {
      const p = pendingInitialLocate;
      if (
        p &&
        p.gen === interactionGen &&
        p.offset === m.offset &&
        p.located === false
      ) {
        if (typeof m.totalLines === 'number' && Number.isFinite(m.totalLines) && m.totalLines > 0) {
          totalLines = m.totalLines;
        }
        const line = Math.max(0, Math.min(Math.floor(m.line), Math.max(0, totalLines - 1)));
        p.located = true;
        p.estimated = true;
        p.correcting = false;
        // Show the estimate label first so any toolbar reflow is included in
        // the clientHeight scrollToY reads for the programmatic jump.
        updateToolbar();
        updateSpacerHeight();
        setScrollerTop(scrollToY(line));
        pendingReloadWrapAnchor = null;
        pendingWrapJumpLine =
          wrapPerLine() && line < WRAP_TRACK_MAX && line >= rowTops.length
            ? { line, gen: p.gen, frac: 0 }
            : null;
        render();
        if (scanDone) requestInitialCorrection(p);
      }
      break;
    }
    case 'lineOffset': {
      const p = pendingModeLocate;
      if (!p || p.line !== m.line) break;
      pendingModeLocate = null;
      const exact = m.exact !== false;
      // Unknown stays unknown: never substitute 0 for a missing line offset.
      if (!(typeof m.offset === 'number' && Number.isFinite(m.offset) && m.offset >= 0)) {
        showToast(STR.modeSwitchLocateFailed, 'warn');
        updateToolbar();
        break;
      }
      const currentLine = Math.max(0, firstVisible());
      if (currentLine === p.line) {
        sendModeToggle(
          p.target,
          currentLine,
          Math.floor(m.offset),
          topLineInnerByteOffset(currentLine),
          exact,
        );
      } else {
        const off = topByteOffsetForSwitch();
        if (off !== null) {
          sendModeToggle(p.target, currentLine, off, topLineInnerByteOffset(currentLine), true);
        } else {
          pendingModeLocate = { target: p.target, line: currentLine };
          vscode.postMessage({
            type: 'lineOffsetRequest',
            line: currentLine,
            mode: binaryMode ? 'binary' : 'text',
          });
        }
      }
      updateToolbar();
      break;
    }
    case 'lineSlice':
      if (!binaryMode) {
        if (m.error) applyLineSliceError(m.line, m.id, m.gen);
        else
          applyLineSliceMessage(
            m.line,
            m.id,
            m.charStart,
            m.text,
            m.total,
            m.totalEstimated,
            m.gen,
            m.nextOffset,
          );
      }
      break;
    case 'lines': {
      if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__ && probeFirstLinesAt < 0) {
        probeFirstLinesAt = performance.now();
      }
      if (binaryMode) break; // binary mode talks in `rows` batches only
      // Generation guard (T12b P1-11): a batch served for a previous epoch
      // (reload/encoding swap reset the cache and bumped dataGen) must not
      // repaint fresh state with old decoder output.
      if (m.gen !== undefined && m.gen !== dataGen) break;
      if (m.error) {
        // Host could not serve the window: release the in-flight record and
        // retry shortly so the viewport never stays permanently blank.
        releasePendingTextReqs(
          typeof m.firstLine === 'number' ? m.firstLine : 0,
          0,
          false,
          totalLines,
        );
        scheduleLinesRetry();
        break;
      }
      inflightKey = '';
      totalLines = m.totalLines;
      scanDone = m.scanDone;
      releasePendingTextReqs(m.firstLine, m.lines.length, m.scanDone, m.totalLines);
      const hasPartial = m.partial?.some(Boolean) ?? false;
      if (hasPartial && wordWrap && !fullWrap && !wrapPerLine()) {
        // Mixed wrap layout: sliced rows must keep full virtual height even
        // when wrapLines>0 (T12b item 4).
        hasSlicedLines = true;
        // Switching from fixed-height rows to the per-line table: the column
        // budget was not materialized while wrapPerLine() was false.
        effectiveChars = computeEffectiveChars();
      }
      for (let i = 0; i < m.lines.length; i++) {
        const line = m.firstLine + i;
        const text = m.lines[i];
        const total = m.totals[i];
        const offset = m.offsets[i];
        const partial = m.partial?.[i] === true;
        const totalEstimated = m.totalEstimated?.[i] === true;
        const contentBytes = m.contentBytes?.[i];
        const prevEntry = lineCache.get(line);
        if (partial) {
          if (prevEntry && prevEntry.sliced && (prevEntry.sliceStart ?? 0) > 0) {
            // Keep a fetched mid/tail slice; only refresh metadata.
            prevEntry.offset = offset;
            if (total >= 0) {
              prevEntry.total = total;
              prevEntry.totalEstimated = totalEstimated;
            }
            if (typeof contentBytes === 'number') prevEntry.contentBytes = contentBytes;
            refreshEntrySliceStats(prevEntry);
            noteEntryWidth(prevEntry);
          } else if (
            prevEntry &&
            prevEntry.sliced &&
            (prevEntry.sliceStart ?? 0) === 0 &&
            prevEntry.text === text &&
            prevEntry.total === total
          ) {
            prevEntry.offset = offset;
            prevEntry.totalEstimated = totalEstimated;
            if (typeof contentBytes === 'number') prevEntry.contentBytes = contentBytes;
            refreshEntrySliceStats(prevEntry);
            noteEntryWidth(prevEntry);
          } else {
            const entry: LineEntry = {
              text,
              total,
              offset,
              sliced: true,
              sliceStart: 0,
              sliceEnd: text.length,
              sliceRev: (prevEntry?.sliceRev ?? 0) + 1,
              totalEstimated,
              ...(typeof contentBytes === 'number' ? { contentBytes } : {}),
            };
            refreshEntrySliceStats(entry);
            cacheLineEntry(line, entry);
          }
        } else if (prevEntry && !prevEntry.sliced && prevEntry.text === text && prevEntry.total === total) {
          prevEntry.offset = offset; // keep measured layout metadata on duplicate batches
          if (typeof contentBytes === 'number') prevEntry.contentBytes = contentBytes;
        } else {
          const entry: LineEntry = {
            text,
            total,
            offset,
            ...(typeof contentBytes === 'number' ? { contentBytes } : {}),
          };
          cacheLineEntry(line, entry);
        }
      }
      // Feed the per-line wrap layout before any relayout/render so spacer,
      // scroll mapping and row tops all see the same refreshed prefix sums.
      ingestWrapOffsets(m.firstLine, m.offsets);
      if (!binaryMode && pendingInitialLocate && !fullWrap) advancePendingInitialLocate(m);
      if (fullWrap) {
        if (m.firstLine === fullNextLine) {
          fullLoading = false;
          fullNextLine = m.firstLine + m.lines.length;
        }
        if (fullNextLine < totalLines) loadAllLines();
        else {
          fullLinesReady = true;
          if (!binaryMode && pendingInitialLocate) {
            const p = pendingInitialLocate;
            if (p.gen !== interactionGen) {
              pendingInitialLocate = null;
              modeSwitchEstimated = false;
            } else {
              fullPendingTop = fullWrapLineForOffset(p.offset);
              pendingInitialLocate = null;
              modeSwitchEstimated = false;
            }
          }
          renderFullWrap();
        }
        updateToolbar();
        break;
      }
      if (lineCache.size > CACHE_EVICT_HI || lineCacheChars > LINE_CACHE_CHAR_LIMIT) evictCache();
      updateFullWrapMode();
      if (!fullWrap) {
        if (pendingReloadWrapAnchor !== null) {
          const nav = pendingReloadWrapAnchor;
          if (nav.gen !== interactionGen) {
            pendingReloadWrapAnchor = null;
          } else {
            const line = Math.max(0, Math.min(nav.line, Math.max(0, totalLines - 1)));
            if (line < WRAP_TRACK_MAX && line < lineOffsets.length && lineOffsets[line] >= 0) {
              pendingReloadWrapAnchor = null;
              setScrollerTop(scrollTopForLineFrac(line, nav.frac));
            }
          }
        }
        if (pendingWrapJumpLine !== null) {
          const nav = pendingWrapJumpLine;
          if (nav.gen !== interactionGen) {
            pendingWrapJumpLine = null;
          } else {
            const line = Math.max(0, Math.min(nav.line, Math.max(0, totalLines - 1)));
            if (line < WRAP_TRACK_MAX && line < lineOffsets.length && lineOffsets[line] >= 0) {
              pendingWrapJumpLine = null;
              setScrollerTop(scrollTopForLineFrac(line, nav.frac));
            }
          }
        }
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
      if (typeof m.scanDone === 'boolean') scanDone = m.scanDone;
      indexPct = m.totalBytes > 0 ? Math.floor((m.bytesDone / m.totalBytes) * 100) : 0;
      // scanDone can unlock natural-flow fullWrap for small files (the choice
      // depends on scanDone); apply it before the final relayout/render.
      if (scanDone && !binaryMode) updateFullWrapMode();
      relayout();
      updateToolbar();
      if (
        scanDone &&
        !binaryMode &&
        pendingInitialLocate &&
        pendingInitialLocate.gen === interactionGen &&
        !pendingInitialLocate.correcting
      ) {
        if (pendingInitialLocate.located && !pendingInitialLocate.estimated) {
          // Initial batch found the exact line while scanning: no correction.
          pendingInitialLocate = null;
          modeSwitchEstimated = false;
        } else {
          requestInitialCorrection(pendingInitialLocate);
        }
      }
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
        hitSetVersion++; // K3: every row's hit classes may have changed
        updateToolbar();
        render();
        break;
      }
      pendingMark = null;
      pendingHitReveal = null;
      updateToolbar();
      if (fullWrap) refreshFullWrapRows();
      else render();
      break;
    }
    case 'rows': {
      if (!binaryMode) break; // stale text-mode webview must ignore hex row batches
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
        setScrollerTop(scrollToY(m.line)); // m.line is the hex row
        render();
        updateToolbar();
        break;
      }
      const oldLine = pendingMark?.line;
      curHit = m.index;
      pendingMark = { line: m.line, start: m.charStart, end: m.charEnd };
      pendingHitReveal =
        m.charEnd > m.charStart
          ? { line: m.line, start: m.charStart, end: m.charEnd, gen: interactionGen }
          : null;
      if (fullWrap) {
        if (fullLinesReady) {
          const savedSel = captureTextSelection();
          if (oldLine !== undefined && oldLine !== m.line) {
            const r = rowEls.get(oldLine);
            if (r) fillRow(oldLine, r, lineCache.get(oldLine));
          }
          const r = rowEls.get(m.line);
          if (r) fillRow(m.line, r, lineCache.get(m.line));
          restoreTextSelectionIfNeeded(savedSel);
          scrollToFullLine(m.line);
        }
        updateToolbar();
        break;
      }
      setScrollerTop(scrollToY(m.line));
      bumpInteractionGen();
      if (pendingHitReveal) pendingHitReveal.gen = interactionGen;
      pendingReloadWrapAnchor = null;
      pendingWrapJumpLine =
        wrapPerLine() && m.line < WRAP_TRACK_MAX && m.line >= rowTops.length
          ? { line: m.line, gen: interactionGen, frac: 0 }
          : null;
      const req: Record<string, unknown> = {
        type: 'reqLinesAtOffset',
        offset: m.offset,
        count: LOCATE_LINES_BATCH,
        mode: 'text',
      };
      appendSliceCharsFields(req);
      vscode.postMessage(req);
      updateToolbar();
      break;
    }
    case 'gotoLine':
      closeDialog();
      pendingMark = null;
      pendingHitReveal = null;
      bumpInteractionGen();
      pendingReloadWrapAnchor = null;
      if (fullWrap) {
        pendingWrapJumpLine = null;
        if (fullLinesReady) scrollToFullLine(m.line);
        break;
      }
      const jumpTop = scrollToY(m.line);
      pendingWrapJumpLine =
        wrapPerLine() && m.line < WRAP_TRACK_MAX && m.line >= rowTops.length
          ? { line: m.line, gen: interactionGen, frac: 0 }
          : null;
      // Render/post the jump's lines request at the target position before
      // the programmatic scroll write forces layout (T12b: a still-unpainted
      // huge row would otherwise delay the request by its layout time).
      renderScrollTopOverride = jumpTop;
      try {
        render();
      } finally {
        renderScrollTopOverride = null;
      }
      // Let the lines request leave the webview before writing scrollTop: on
      // a still-unpainted huge row that write flushes its layout synchronously.
      window.setTimeout(() => {
        setScrollerTop(jumpTop);
        // A queued scroll event from an earlier jump can fire between the
        // override render above and this deferred write, re-rendering the old
        // rows at the old scroll position (probe-visible mismatch). Re-sync
        // synchronously when the rendered window no longer matches the now
        // current scroll position; the scroll event's rAF render follows.
        const targetFirst = firstVisible();
        if (lastRenderGeom?.first !== targetFirst || !rowEls.has(targetFirst)) render();
      }, 0);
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
      const anchor = wrapPerLine() ? captureScrollAnchor() : null;
      const oldLen = lineDisplayLengthAt(m.line);
      const wasKnown = oldLen >= 0;
      const oldVis = wasKnown ? currentVisEstimate(m.line) : -1;
      const prev = lineCache.get(m.line);
      const knownOffset =
        prev !== undefined
          ? prev.offset
          : m.line < lineOffsets.length && lineOffsets[m.line] >= 0
            ? lineOffsets[m.line]
            : -1;
      // Unknown offsets stay unknown (-1) — never fabricate byte 0.
      cacheLineEntry(m.line, { text: m.text, total: m.total, offset: knownOffset });
      tokenCache.delete(m.line);
      // Variable-length host edit (replace / line edit): every later byte
      // offset moved by byteDelta — shift both the line-offset table and every
      // cached line entry after the edited line, so top-line offset lookups
      // (mode-switch location) stay truthful in all render paths.
      let relaidOut = false;
      const ex = m as typeof m & { byteDelta?: number };
      const byteDelta =
        typeof ex.byteDelta === 'number' && Number.isFinite(ex.byteDelta) ? ex.byteDelta : 0;
      if (byteDelta !== 0) {
        for (let i = m.line + 1; i < lineOffsets.length; i++) {
          if (lineOffsets[i] >= 0) lineOffsets[i] += byteDelta;
        }
        for (const [ln, entry] of lineCache) {
          if (ln > m.line) entry.offset += byteDelta;
        }
      }
      if (wrapPerLine() && lineOffsets[m.line] >= 0) {
        visOverrides.delete(m.line);
        recomputeSampleForLine(m.line);
        const newLen = lineDisplayLengthAt(m.line);
        const nowKnown = newLen >= 0;
        const newVis = nowKnown ? currentVisEstimate(m.line) : -1;
        if (wasKnown && nowKnown && oldVis >= 0 && newVis >= 0) {
          visSum += newVis - oldVis;
        } else if (!wasKnown && nowKnown && newVis >= 0) {
          visSum += newVis;
          visCount++;
        } else if (wasKnown && !nowKnown && oldVis >= 0) {
          visSum -= oldVis;
          visCount--;
        }
        rewriteWrapTopsSuffix(m.line);
        updateSpacerHeight();
        restoreScrollAnchor(anchor);
        render();
        scheduleWrapMeasure();
        relaidOut = true;
      }
      if (fullWrap) {
        const r = rowEls.get(m.line);
        if (r) {
          const savedSel = captureTextSelection();
          fillRow(m.line, r, lineCache.get(m.line));
          restoreTextSelectionIfNeeded(savedSel);
        }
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
      const wasWrapPerLine = wrapPerLine();
      const reloadAnchor = wasWrapPerLine ? captureScrollAnchor() : null;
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
      wrapSampleBytes = 0;
      wrapSampleChars = 0;
      wrapSampleCols = 0;
      layoutSampleBytesPerChar = DEFAULT_BYTES_PER_CHAR;
      layoutSampleColsPerChar = DEFAULT_COLS_PER_CHAR;
      lineSamples.clear();
      visOverrides.clear();
      invalidatePendingWrapNavigation();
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
      if (fullWrap) {
        if (rowsEl.children.length > 0 || fullPendingTop === null) fullPendingTop = top;
        restoreContentLeft();
        loadAllLines();
      } else {
        // Set the new scroll position BEFORE the single render (never paint at
        // the stale scrollTop, and do not skip render when wrap mode is unchanged).
        pendingReloadWrapAnchor =
          wrapPerLine() && top < WRAP_TRACK_MAX
            ? { line: top, gen: interactionGen, frac: reloadAnchor?.frac ?? 0 }
            : null;
        updateSpacerHeight();
        setScrollerTop(scrollTopForLineFrac(top, reloadAnchor?.frac ?? 0));
        wrapLayoutChanged = false;
        render();
      }
      break;
    }
    case 'toast':
      showToast(m.text, m.kind);
      break;
    case 'requestModeSwitch': {
      const target = m.target === 'text' || m.target === 'binary' ? m.target : binaryMode ? 'text' : 'binary';
      requestModeSwitch(target);
      break;
    }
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
  }
});

vscode.postMessage({ type: 'ready' });
if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__) probeReadyAt = performance.now();

// Test-only binary selection probe (T11c): compiled out of production bundles.
if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__) {
// ---- binary (hex) selection integration probe (T11c, test-only) ----
// Tests drive the live webview through `binaryTestAction` messages. The hooks
// install on the first action only; counters stay inactive unless a synthetic
// pointer event is being dispatched, so normal operation pays nothing.
binaryFillStats = { calls: 0, rebuilds: 0 }; // K3 rebuild counters (probe builds only)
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
/** True while the render profiler counts layout reads inside text renders. */
let textRenderActive = false;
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
    if (binaryProbeActive || textRenderActive) binaryProbeCounts.created++;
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
        if (binaryProbeActive || textRenderActive) binaryProbeCounts[key]++;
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
    if (binaryProbeActive || textRenderActive) binaryProbeCounts.readGbr++;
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
        if (binaryProbeActive || textRenderActive) {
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
        if (binaryProbeActive || textRenderActive) binaryProbeCounts.classNameSet++;
        cset.call(this, v);
      },
    });
  }
  const clAdd = DOMTokenList.prototype.add;
  DOMTokenList.prototype.add = function (this: DOMTokenList, ...tokens: string[]): void {
    if (binaryProbeActive || textRenderActive) binaryProbeCounts.classAdd++;
    clAdd.apply(this, tokens);
  };
  const clRemove = DOMTokenList.prototype.remove;
  DOMTokenList.prototype.remove = function (this: DOMTokenList, ...tokens: string[]): void {
    if (binaryProbeActive || textRenderActive) binaryProbeCounts.classRemove++;
    clRemove.apply(this, tokens);
  };
  const clToggle = DOMTokenList.prototype.toggle;
  DOMTokenList.prototype.toggle = function (this: DOMTokenList, token: string, force?: boolean): boolean {
    if (binaryProbeActive || textRenderActive) binaryProbeCounts.classToggle++;
    return force === undefined ? clToggle.call(this, token) : clToggle.call(this, token, force);
  };
  const append = Node.prototype.appendChild;
  Node.prototype.appendChild = function <T extends Node>(this: Node, node: T): T {
    if ((binaryProbeActive || textRenderActive) && rowsEl.contains(this)) binaryProbeCounts.rowAppends++;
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
    /** K6 read-only cursor surface: nibble within the byte, active zone and
     * the painted frame class (`cur ro` when browse-only). */
    cursorNibble: cursor.nibble,
    cursorByte: cursor.byte,
    lastZone,
    curClass: curCells.length > 0 ? curCells[0].className : '',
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
  setScrollerTop(0);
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
      setScrollerTop(scroller.scrollTop + rowsPerScroll * rowH);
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
  setScrollerTop(scrollToY(targetRow));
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
  setScrollerTop(scrollToY(targetRow));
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
  setScrollerLeft(Math.min(requestedScrollLeft, maxLeft));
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
  setScrollerLeft(0);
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

// ---- paint/frame/longtask measurement helpers (T12b P0-12, test-only) ----
function probeRaf(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame((ts) => resolve(ts)));
}
async function probeDoubleRaf(): Promise<void> {
  await probeRaf();
  await probeRaf();
}
function probeRound(n: number, digits = 2): number {
  const f = Math.pow(10, digits);
  return Number.isFinite(n) ? Math.round(n * f) / f : 0;
}

interface ProbeLongTask {
  start: number;
  duration: number;
}
const probeLoadAt = performance.now();
const probeLongTasks: ProbeLongTask[] = [];
try {
  const po = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      probeLongTasks.push({ start: e.startTime, duration: e.duration });
    }
  });
  po.observe({ entryTypes: ['longtask'] });
} catch {
  /* longtask unsupported: measurements still work, count stays 0 */
}
function probeLongTasksBetween(fromAt: number, toAt: number): ProbeLongTask[] {
  return probeLongTasks.filter((e) => e.start + e.duration >= fromAt && e.start <= toAt);
}

/** Visible-band audit: is the viewport covered by painted text, are there
 * blank bands, does each sliced row's span stay inside its row box, and does
 * the tail slice end at the row bottom? All coordinates are client pixels. */
function probeVisibleAudit(): Record<string, any> {
  const sr = scroller.getBoundingClientRect();
  const viewTop = sr.top;
  const viewBottom = Math.min(sr.bottom, window.innerHeight);
  const viewLeft = sr.left;
  const viewRight = Math.min(sr.right, window.innerWidth);
  const rows: Record<string, any>[] = [];
  const intervals: { top: number; bot: number }[] = [];
  for (const [line, r] of rowEls) {
    const rr = r.root.getBoundingClientRect();
    if (rr.bottom <= viewTop || rr.top >= viewBottom) continue;
    const entry = lineCache.get(line);
    const sl = r.ct.querySelector('.sl') as HTMLElement | null;
    const content = sl ?? r.ct;
    const cr = content.getBoundingClientRect();
    const textLen = (content.textContent ?? '').length;
    const covTop = Math.max(rr.top, cr.top, viewTop);
    const covBot = Math.min(rr.bottom, cr.bottom, viewBottom);
    if (textLen > 0 && covBot > covTop) intervals.push({ top: covTop, bot: covBot });
    const st = entry?.sliced ? entrySliceStats(entry) : null;
    const totalChars = st ? st.totalChars : entry ? entry.total : -1;
    const sliceStart = entry?.sliced ? entry.sliceStart ?? 0 : -1;
    const sliceEnd = entry?.sliced ? entry.sliceEnd ?? entry.text.length : -1;
    const isTail = entry?.sliced === true && totalChars >= 0 && sliceEnd >= totalChars;
    const slRect = sl ? sl.getBoundingClientRect() : null;
    const tailGapPx = isTail && slRect ? probeRound(slRect.bottom - rr.bottom, 1) : null;
    const markEls = r.ct.querySelectorAll('mark');
    const markRect = markEls.length > 0 ? markEls[0].getBoundingClientRect() : null;
    rows.push({
      markCount: markEls.length,
      markText: markEls.length > 0 ? (markEls[0].textContent ?? '').slice(0, 80) : '',
      markVisible:
        !!markRect &&
        markRect.bottom > viewTop &&
        markRect.top < viewBottom &&
        markRect.right > viewLeft &&
        markRect.left < viewRight,
      tokens: sl ? sl.querySelectorAll('span[class^="tok-"]').length : r.ct.querySelectorAll('span[class^="tok-"]').length,
      totalEstimated: entry?.totalEstimated === true,
      line,
      top: probeRound(rr.top, 1),
      bottom: probeRound(rr.bottom, 1),
      height: probeRound(rr.height, 1),
      left: probeRound(rr.left, 1),
      right: probeRound(rr.right, 1),
      textLen,
      textTail: (content.textContent ?? '').slice(-32),
      sliced: entry?.sliced === true,
      sliceStart,
      sliceEnd,
      total: totalChars,
      entryTotal: entry ? entry.total : -2,
      contentTop: probeRound(cr.top, 1),
      contentBottom: probeRound(cr.bottom, 1),
      contentLeft: probeRound(cr.left, 1),
      contentRight: probeRound(cr.right, 1),
      slTop: slRect ? probeRound(slRect.top, 1) : null,
      slBottom: slRect ? probeRound(slRect.bottom, 1) : null,
      slLeft: slRect ? probeRound(slRect.left, 1) : null,
      slRight: slRect ? probeRound(slRect.right, 1) : null,
      isTail,
      tailGapPx,
      overflowTopPx: slRect ? probeRound(Math.max(0, rr.top - slRect.top), 1) : 0,
      overflowBottomPx: slRect ? probeRound(Math.max(0, slRect.bottom - rr.bottom), 1) : 0,
      contentLines: slRect ? Math.max(1, Math.round(slRect.height / Math.max(1, unitRowH))) : 0,
      boxH: probeRound(rowBoxH(line), 1),
      sliceTopVis: entry?.sliceTopVis ?? null,
      sliceCharsPerVis: entry?.sliceCharsPerVis ?? null,
      sliceMeasuredLines: entry?.sliceMeasuredLines ?? null,
    });
  }
  rows.sort((a, b) => Number(a.line) - Number(b.line));
  intervals.sort((a, b) => a.top - b.top);
  const merged: { top: number; bot: number }[] = [];
  for (const iv of intervals) {
    const last = merged[merged.length - 1];
    if (last && iv.top <= last.bot + 1) last.bot = Math.max(last.bot, iv.bot);
    else merged.push({ ...iv });
  }
  const gaps: { top: number; bottom: number; height: number }[] = [];
  let cursor = viewTop;
  for (const iv of merged) {
    if (iv.top - cursor > 2) {
      gaps.push({ top: probeRound(cursor, 1), bottom: probeRound(iv.top, 1), height: probeRound(iv.top - cursor, 1) });
    }
    if (iv.bot > cursor) cursor = iv.bot;
  }
  if (viewBottom - cursor > 2) {
    gaps.push({ top: probeRound(cursor, 1), bottom: probeRound(viewBottom, 1), height: probeRound(viewBottom - cursor, 1) });
  }
  let covered = 0;
  for (const iv of merged) covered += Math.max(0, iv.bot - iv.top);
  const vpHeight = Math.max(1, viewBottom - viewTop);
  const coveragePct = probeRound((Math.min(vpHeight, covered) / vpHeight) * 100, 1);
  // Sample points: a blank band/gap fails hit testing into painted text.
  const fx = [0.2, 0.5, 0.8];
  const fy = [0.05, 0.25, 0.5, 0.75, 0.95];
  let noTextPoints = 0;
  const blankPoints: Record<string, unknown>[] = [];
  for (const fxv of fx) {
    for (const fyv of fy) {
      const px = viewLeft + (viewRight - viewLeft) * fxv;
      const py = viewTop + (viewBottom - viewTop) * fyv;
      const el = document.elementFromPoint(px, py) as HTMLElement | null;
      let hasText = false;
      if (el) {
        const rowEl = el.closest?.('.row') as HTMLElement | null;
        if (rowEl && rowsEl.contains(rowEl)) {
          const sl = rowEl.querySelector('.sl') as HTMLElement | null;
          if (sl) {
            const srr = sl.getBoundingClientRect();
            if (
              (sl.textContent ?? '').length > 0 &&
              px >= srr.left - 1 &&
              px <= srr.right + 1 &&
              py >= srr.top - 1 &&
              py <= srr.bottom + 1
            ) {
              hasText = true;
            }
          } else {
            const ct = rowEl.querySelector('.ct') as HTMLElement | null;
            if (ct && (ct.textContent ?? '').length > 0) hasText = true;
          }
        }
      }
      if (!hasText) {
        noTextPoints++;
        if (blankPoints.length < 8) {
          blankPoints.push({
            x: probeRound(px, 1),
            y: probeRound(py, 1),
            el: el ? String(el.className || el.tagName) : 'null',
          });
        }
      }
    }
  }
  const first = firstVisible();
  let hscroll: Record<string, unknown> | null = null;
  for (const ln of [first, ...(rows as Record<string, any>[]).map((r) => Number(r.line))]) {
    const e = lineCache.get(ln);
    if (!e?.sliced) continue;
    const hm = horizontalMetrics(e);
    const st = entrySliceStats(e);
    hscroll = {
      line: ln,
      totalChars: st.totalChars,
      naturalPx: probeRound(hm.naturalPx, 1),
      effectivePx: probeRound(hm.effectivePx, 1),
      scale: probeRound(hm.scale, 4),
      charWidthPx: probeRound(hm.charWidthPx, 3),
      contentWidth: probeRound(contentWidth, 1),
      contentWidthApplied,
      scrollWidth: scroller.scrollWidth,
      scrollLeft: probeRound(scroller.scrollLeft, 1),
      clientWidth: scroller.clientWidth,
      maxKnownLineCols: probeRound(maxKnownLineCols, 1),
      asciiCellPx: probeRound(asciiCellPx, 3),
      gutterWidthPx,
    };
    break;
  }
  const rowKeys = Array.from(rowEls.keys()).sort((a, b) => a - b);
  const briefLines =
    rowKeys.length <= 12 ? rowKeys : rowKeys.slice(0, 6).concat(rowKeys.slice(-6));
  const rowElsBrief = briefLines.map((line) => {
    const rr = rowEls.get(line)!.root.getBoundingClientRect();
    return {
      line,
      top: probeRound(rr.top, 1),
      bottom: probeRound(rr.bottom, 1),
      textLen: (rowEls.get(line)!.ct.textContent ?? '').length,
    };
  });
  const firstNow = firstVisible();
  const naturalWrap = wrapPerLine()
    ? wrapSpacerHeight(rowTops, estRowH(), totalLines, WRAP_SPACER_MAX, lastLineSlotPx())
    : 0;
  // Probe-only diagnostics for jump/landing triage (never in production).
  const diag = {
    scrollTop: probeRound(scroller.scrollTop, 1),
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
    viewportH,
    unitRowH,
    estRowH: probeRound(estRowH(), 2),
    effectiveChars,
    wrapPerLine: wrapPerLine(),
    rowTopsLen: rowTops.length,
    rowTopsTail: rowTops.length > 0 ? rowTops.slice(-2).map((v) => probeRound(v, 1)) : [],
    naturalWrap: probeRound(naturalWrap, 1),
    spacerH: probeRound(spacerH, 1),
    firstNow,
    firstTop: probeRound(scrollToY(firstNow), 1),
    lastTop: probeRound(topOfLine(totalLines - 1, rowTops, estRowH()), 1),
    lastRender: lastRenderGeom
      ? {
          first: lastRenderGeom.first,
          translateY: probeRound(lastRenderGeom.translateY, 1),
          lo: lastRenderGeom.lo,
          hi: lastRenderGeom.hi,
        }
      : null,
    rowsTransform: rowsEl.style.transform,
    rowElsSize: rowEls.size,
    rowElsBrief,
    pendingJump: pendingWrapJumpLine ? { line: pendingWrapJumpLine.line } : null,
  };
  return {
    viewport: {
      top: probeRound(viewTop, 1),
      bottom: probeRound(viewBottom, 1),
      left: probeRound(viewLeft, 1),
      right: probeRound(viewRight, 1),
      width: probeRound(viewRight - viewLeft, 1),
      height: probeRound(viewBottom - viewTop, 1),
      clientWidth: scroller.clientWidth,
      clientHeight: scroller.clientHeight,
      scrollTop: probeRound(scroller.scrollTop, 1),
      scrollLeft: probeRound(scroller.scrollLeft, 1),
      scrollWidth: scroller.scrollWidth,
      scrollHeight: scroller.scrollHeight,
    },
    coveragePct,
    gaps,
    noTextPoints,
    blankPoints,
    rows,
    firstLine: first,
    domRows: rowEls.size,
    sliceRepliesApplied,
    pendingSliceLines: [...sliceInflight.keys()],
    lineCacheChars,
    totalLines,
    bodyClass: document.body.className,
    wrap: wrapPerLine(),
    fullWrap,
    wordWrap,
    maxChars,
    unitRowH,
    sliceStartFirst: rows.length > 0 ? rows[0].sliceStart : -1,
    hscroll,
    pendingHitReveal: pendingHitReveal ? { ...pendingHitReveal } : null,
    pendingMark: pendingMark ? { ...pendingMark } : null,
    effectiveChars,
    diag,
  };
}
function probeAuditFilled(a: Record<string, any>, minCoveragePct: number): boolean {
  return (
    a.coveragePct >= minCoveragePct &&
    a.noTextPoints === 0 &&
    Array.isArray(a.rows) &&
    a.rows.length > 0
  );
}
function probeAuditBrief(a: Record<string, any>): Record<string, unknown> {
  return {
    coveragePct: a.coveragePct,
    gaps: a.gaps,
    noTextPoints: a.noTextPoints,
    blankPoints: a.blankPoints,
    firstLine: a.firstLine,
    domRows: a.domRows,
    rows: (a.rows as Record<string, any>[]).slice(0, 6).map((r) => ({
      line: r.line,
      top: r.top,
      bottom: r.bottom,
      sliced: r.sliced,
      sliceStart: r.sliceStart,
      sliceEnd: r.sliceEnd,
      total: r.total,
      textLen: r.textLen,
      isTail: r.isTail,
      tailGapPx: r.tailGapPx,
      overflowTopPx: r.overflowTopPx,
      overflowBottomPx: r.overflowBottomPx,
    })),
  };
}

// First-screen paint timeline (monitored via render hook until the viewport is
// covered by painted text; used for the open→first-visible metric).
let probeFirstFillAt = -1;
let probeFirstFillEpoch = -1;
let probeFirstFillSummary: Record<string, unknown> | null = null;
let probeMonitorBusy = false;
let probeMonitorPaused = false;
let probeMonitorDeadline = probeLoadAt + 6000;
function probeScheduleFillMonitor(): void {
  if (probeFirstFillAt >= 0 || probeMonitorBusy || probeMonitorPaused || binaryMode) return;
  if (performance.now() > probeMonitorDeadline) return;
  probeMonitorBusy = true;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      probeMonitorBusy = false;
      if (probeFirstFillAt >= 0 || probeMonitorPaused || binaryMode) return;
      const at = performance.now();
      const audit = probeVisibleAudit();
      if (initReceived && probeAuditFilled(audit, 95)) {
        probeFirstFillAt = at;
        probeFirstFillEpoch = performance.timeOrigin + at;
        probeFirstFillSummary = probeAuditBrief(audit);
      } else if (performance.now() < probeMonitorDeadline) {
        window.setTimeout(() => probeScheduleFillMonitor(), 30);
      }
    });
  });
}
probeRenderHook = () => {
  probeScheduleFillMonitor();
};
probeScheduleFillMonitor();

async function probeWaitPainted(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const timeoutMs = Math.max(50, binaryProbeParamNumber(params, 'timeoutMs', 4000));
  const minCoveragePct = binaryProbeParamNumber(params, 'minCoveragePct', 95);
  const requireLineRaw = params.requireLine;
  const requireLine =
    typeof requireLineRaw === 'number' && Number.isFinite(requireLineRaw)
      ? Math.floor(requireLineRaw)
      : undefined;
  const requireNoText = binaryProbeParamBool(params, 'requireNoText', true);
  const requireMark = binaryProbeParamBool(params, 'requireMark', false);
  const requireSliceCharRaw = params.requireSliceChar;
  const requireSliceChar =
    typeof requireSliceCharRaw === 'number' && Number.isFinite(requireSliceCharRaw)
      ? Math.floor(requireSliceCharRaw)
      : undefined;
  const start = performance.now();
  let audit = probeVisibleAudit();
  let ok = false;
  let iterations = 0;
  while (performance.now() - start < timeoutMs) {
    iterations++;
    await probeRaf();
    audit = probeVisibleAudit();
    let lineOk = true;
    const visibleRows = (audit.rows as Record<string, any>[]).filter(
      (r) =>
        Number(r.bottom) > Number(audit.viewport.top) + 1 &&
        Number(r.top) < Number(audit.viewport.bottom) - 1,
    );
    if (requireLine !== undefined) {
      const row = visibleRows.find((r) => r.line === requireLine);
      lineOk = !!row && Number(row.textLen) > 0;
    }
    if (requireSliceChar !== undefined) {
      const row = visibleRows.find((r) => r.line === requireLine) ?? visibleRows[0];
      lineOk =
        lineOk &&
        !!row &&
        row.sliced === true &&
        Number(row.sliceStart) <= requireSliceChar &&
        Number(row.sliceEnd) >= requireSliceChar;
    }
    if (requireMark) {
      const row = visibleRows.find((r) => r.line === requireLine) ?? visibleRows[0];
      lineOk = lineOk && !!row && Number(row.markCount) > 0 && row.markVisible === true;
    }
    const noTextOk = !requireNoText || audit.noTextPoints === 0;
    if (audit.coveragePct >= minCoveragePct && noTextOk && lineOk) {
      ok = true;
      break;
    }
  }
  if (ok) {
    await probeDoubleRaf();
    await binaryProbeSleep(0);
    audit = probeVisibleAudit();
  }
  const now = performance.now();
  const lt = probeLongTasksBetween(start, now);
  return {
    ok,
    iterations,
    elapsedMs: probeRound(now - start),
    epoch: performance.timeOrigin + now,
    minCoveragePct,
    requireLine: requireLine ?? -1,
    audit,
    longTasks: lt.length,
    longTaskDurations: lt.map((e) => probeRound(e.duration)),
    longTaskMax: lt.length > 0 ? probeRound(Math.max(...lt.map((e) => e.duration))) : 0,
    firstFillMs: probeFirstFillAt >= 0 ? probeRound(probeFirstFillAt - probeLoadAt) : -1,
    firstFillEpoch: probeFirstFillEpoch,
    firstFillSummary: probeFirstFillSummary,
    loadEpoch: performance.timeOrigin + probeLoadAt,
  };
}

function textPerfRenderWorkStats(): Record<string, unknown> {
  return {
    renderCount: textPerfRenderMs.length,
    renderP95: textPerfP95(textPerfRenderMs),
    renderMax: textPerfMax(textPerfRenderMs),
    layoutReadsDuringRender: textPerfLayoutReads,
  };
}

let textPerfRenderMs: number[] = [];
let textPerfFrameMs: number[] = [];
let textPerfLayoutReads = 0;

/** D3 renderCore stage breakdown (probe-only): ids match the mark() calls in
 * renderCoreImpl; stage 0 is the residual "other" bucket (row removal,
 * positionTextRow, transform, missing-row request, scheduling). */
const STAGE_NAMES = ['other', 'selCapture', 'fillRow', 'slice', 'wrapMeasure', 'contentWidth', 'selRestore'];
const STAGE_COUNT_NAMES = ['rowsLooped', 'rowsNew', 'fillChanged', 'fillUnchanged', 'rowsRetained', 'rowsSliced'];
interface ProbeStageRender {
  total: number;
  stages: number[];
  counts: number[];
  created: number;
  textWrites: number;
  appends: number;
}
let probeStageRenders: ProbeStageRender[] = [];
let probeStageOpen = -1;
let probeStageLast = 0;
let probeStageCurStages: number[] = new Array(STAGE_NAMES.length).fill(0);
let probeStageCurCounts: number[] = new Array(STAGE_COUNT_NAMES.length).fill(0);

function textPerfStageSummary(): Record<string, unknown> {
  const recs = probeStageRenders;
  const n = recs.length;
  if (n === 0) return { renders: 0 };
  const sorted = recs.slice().sort((a, b) => a.total - b.total);
  const p95 = sorted[Math.min(n - 1, Math.floor(0.95 * (n - 1)))];
  const stagesAvg: Record<string, number> = {};
  const stagesAtP95: Record<string, number> = {};
  for (let k = 0; k < STAGE_NAMES.length; k++) {
    stagesAvg[STAGE_NAMES[k]] = +(recs.reduce((s, r) => s + r.stages[k], 0) / n).toFixed(3);
    stagesAtP95[STAGE_NAMES[k]] = +(p95.stages[k] ?? 0).toFixed(3);
  }
  const countSums = new Array<number>(STAGE_COUNT_NAMES.length).fill(0);
  let created = 0;
  let textWrites = 0;
  let appends = 0;
  for (const r of recs) {
    for (let k = 0; k < countSums.length; k++) countSums[k] += r.counts[k];
    created += r.created;
    textWrites += r.textWrites;
    appends += r.appends;
  }
  const countsAvg: Record<string, number> = {};
  STAGE_COUNT_NAMES.forEach((name, k) => {
    countsAvg[name] = +(countSums[k] / n).toFixed(2);
  });
  return {
    renders: n,
    totalAtP95: +p95.total.toFixed(3),
    stagesAtP95,
    stagesAvg,
    countsAvg,
    nodesAtP95: { created: p95.created, textWrites: p95.textWrites, appends: p95.appends },
    nodesAvg: { created: +(created / n).toFixed(2), textWrites: +(textWrites / n).toFixed(2), appends: +(appends / n).toFixed(2) },
  };
}

function probePerfDiag(): Record<string, unknown> {
  const mem = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory;
  return {
    uptimeMs: probeRound(performance.now()),
    domNodes: document.getElementsByTagName('*').length,
    lineCache: lineCache.size,
    rowEls: rowEls.size,
    heapMB: mem && typeof mem.usedJSHeapSize === 'number' ? Math.round(mem.usedJSHeapSize / 1048576) : -1,
  };
}

function textPerfReads(c: BinaryProbeCounts): number {
  return (
    c.readClientHeight +
    c.readClientWidth +
    c.readOffsetWidth +
    c.readOffsetHeight +
    c.readScrollWidth +
    c.readScrollHeight +
    c.readGbr
  );
}

/** Returned when a timing bucket is empty so callers fail their threshold
 * instead of treating "no samples" as a passing 0ms (T12b P0-14). */
const NO_SAMPLES_MS = 1_000_000_000;
function textPerfP95(values: number[]): number {
  if (values.length === 0) return NO_SAMPLES_MS;
  const s = values.slice().sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.floor(0.95 * (s.length - 1)));
  return Math.round(s[idx] * 100) / 100;
}

function textPerfMax(values: number[]): number {
  if (values.length === 0) return NO_SAMPLES_MS;
  return Math.round(Math.max(...values) * 100) / 100;
}

function textPerfResetState(): void {
  textPerfRenderMs = [];
  textPerfFrameMs = [];
  textPerfLayoutReads = 0;
  probeStageRenders = [];
  probeStageOpen = -1;
  probeMonitorPaused = true;
}

function textPerfReset(): Record<string, unknown> {
  textPerfResetState();
  return { ok: true };
}

function textPerfStatsData(): Record<string, unknown> {
  return {
    renderCount: textPerfRenderMs.length,
    renderP95: textPerfP95(textPerfRenderMs),
    renderMax: textPerfMax(textPerfRenderMs),
    frameP95: textPerfP95(textPerfFrameMs),
    frameMax: textPerfMax(textPerfFrameMs),
    layoutReadsDuringRender: textPerfLayoutReads,
  };
}

renderProfiler = {
  begin(): number {
    binaryProbeCounts = emptyBinaryProbeCounts();
    textRenderActive = true;
    probeStageCurStages = new Array(STAGE_NAMES.length).fill(0);
    probeStageCurCounts = new Array(STAGE_COUNT_NAMES.length).fill(0);
    probeStageOpen = -1;
    probeStageLast = performance.now();
    return 0;
  },
  end(_token: number, ms: number): void {
    const endNow = performance.now();
    if (probeStageOpen >= 1) probeStageCurStages[probeStageOpen] += endNow - probeStageLast;
    probeStageOpen = -1;
    textRenderActive = false;
    textPerfRenderMs.push(ms);
    textPerfLayoutReads += textPerfReads(binaryProbeCounts);
    let stageSum = 0;
    for (let k = 1; k < STAGE_NAMES.length; k++) stageSum += probeStageCurStages[k];
    const stages = probeStageCurStages.slice();
    stages[0] = Math.max(0, ms - stageSum);
    probeStageRenders.push({
      total: ms,
      stages,
      counts: probeStageCurCounts.slice(),
      created: binaryProbeCounts.created,
      textWrites: binaryProbeCounts.rowTextWrites,
      appends: binaryProbeCounts.rowAppends,
    });
  },
  mark(id: number): void {
    const now = performance.now();
    if (probeStageOpen >= 1) probeStageCurStages[probeStageOpen] += now - probeStageLast;
    probeStageOpen = id >= 1 && id < STAGE_NAMES.length ? id : -1;
    probeStageLast = now;
  },
  count(id: number): void {
    if (id >= 0 && id < probeStageCurCounts.length) probeStageCurCounts[id]++;
  },
};

async function textPerfWaitRow(line: number, timeoutMs = 5000): Promise<{ root: HTMLElement; ln: HTMLElement; ct: HTMLElement } | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = rowEls.get(line);
    if (r && (r.ct.textContent ?? '').length > 0) return r;
    await binaryProbeSleep(10);
  }
  return rowEls.get(line);
}

async function textPerfScrollSteps(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const n = Math.max(1, Math.floor(binaryProbeParamNumber(params, 'n', 16)));
  const delta = binaryProbeParamNumber(params, 'delta', 400);
  await probeDoubleRaf();
  textPerfResetState();
  const start = performance.now();
  const work: number[] = [];
  const intervals: number[] = [];
  let prev = await probeRaf();
  for (let i = 0; i < n; i++) {
    await new Promise<void>((resolve) => {
      requestAnimationFrame((ts) => {
        intervals.push(ts - prev);
        prev = ts;
        const t0 = performance.now();
        setScrollerTop(scroller.scrollTop + delta);
        render();
        // Include the style/layout work the browser must do before painting
        // this frame (a huge row with a wrong slice shows up here).
        void scroller.scrollHeight;
        work.push(performance.now() - t0);
        resolve();
      });
    });
  }
  // Let the last frame paint and the longtask observer deliver its entries.
  await probeDoubleRaf();
  await binaryProbeSleep(0);
  const now = performance.now();
  const lt = probeLongTasksBetween(start, now);
  const frameWorkP95 = textPerfP95(work);
  const frameWorkMax = textPerfMax(work);
  const frameIntervalP95 = textPerfP95(intervals);
  const frameIntervalMax = textPerfMax(intervals);
  return {
    ...textPerfRenderWorkStats(),
    frames: work.length,
    frameWorkP95,
    frameWorkMax,
    frameIntervalP95,
    frameIntervalMax,
    // Backwards-compatible frame fields now carry the paint-frame work.
    frameP95: frameWorkP95,
    frameMax: frameWorkMax,
    longTasks: lt.length,
    longTaskDurations: lt.map((e) => probeRound(e.duration)),
    longTaskMax: lt.length > 0 ? probeRound(Math.max(...lt.map((e) => e.duration))) : 0,
    elapsedMs: probeRound(now - start),
  };
}

async function textPerfDragGrow(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const startLine = Math.max(0, Math.floor(binaryProbeParamNumber(params, 'startLine', 0)));
  const startChar = Math.max(0, Math.floor(binaryProbeParamNumber(params, 'startChar', 8)));
  const targetCount = Math.max(1, Math.floor(binaryProbeParamNumber(params, 'targetCount', 30)));
  const xMode = binaryProbeParamString(params, 'xMode', 'scrollbar');
  const sel = window.getSelection();
  if (!sel) throw new Error('text perf: no selection');
  await probeDoubleRaf();
  if (sel.rangeCount > 0) sel.removeAllRanges();
  // Bring the start line to the viewport top so the anchor is rendered.
  setScrollerTop(scrollToY(startLine));
  render();
  await probeDoubleRaf();
  let r0 = await textPerfWaitRow(startLine);
  if (!r0) {
    // One retry after the host batch for the window lands.
    render();
    r0 = await textPerfWaitRow(startLine);
  }
  if (!r0) throw new Error(`text perf dragGrow: start row ${startLine} missing`);
  const p0 = cellPositionAt(r0.ct, startChar);
  if (!p0) throw new Error('text perf dragGrow: no start position');
  sel.setBaseAndExtent(p0.node, p0.offset, p0.node, p0.offset);
  await probeRaf();
  r0.ct.dispatchEvent(
    new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      composed: true,
      button: 0,
      buttons: 1,
      clientX: viewportClientLeft + 40,
      clientY: viewportClientTop + 4,
      pointerId: 99,
      pointerType: 'mouse',
      view: window,
    }),
  );
  // Selection-drag measurement starts after the start row is in place: the
  // initial positioning render is not part of selection expansion.
  textPerfResetState();
  const actionStart = performance.now();
  const frameWork: number[] = [];
  const frameIntervals: number[] = [];
  let monitorRunning = true;
  const monitorFrame = (ts: number): void => {
    if (monitorPrevTs > 0) frameIntervals.push(ts - monitorPrevTs);
    monitorPrevTs = ts;
    if (monitorRunning) requestAnimationFrame(monitorFrame);
  };
  let monitorPrevTs = await probeRaf();
  requestAnimationFrame(monitorFrame);
  let steps = 0;
  let missedTargets = 0;
  let rearmed = 0;
  // Blur-gated re-arm (T12b P1-6): only a real window blur during the gesture
  // justifies re-arming the synthetic drag; any other mid-measure deactivation
  // is a real production interruption and aborts the sample instead of being
  // masked by an unconditional re-arm.
  let blurEvents = 0;
  let consumedBlurs = 0;
  let interrupted = 0;
  const probeBlurListener = (): void => {
    blurEvents++;
  };
  window.addEventListener('blur', probeBlurListener, true);
  const rowTopViewportOf = (line: number): number => {
    const g = lastRenderGeom;
    return g
      ? viewportClientTop + g.translateY + topRelativeToFirst(line, g.first, g.baseTop) - scroller.scrollTop
      : viewportClientTop;
  };
  try {
  for (let step = 1; step < targetCount; step++) {
    const nextLine = startLine + step;
    if (nextLine >= totalLines) break;
    let target = rowEls.get(nextLine);
    const targetTop = rowTopViewportOf(nextLine);
    const targetInView =
      !!target &&
      (target.ct.textContent ?? '').length > 0 &&
      targetTop >= viewportClientTop - 1 &&
      targetTop < viewportClientTop + viewportH - 4;
    if (!targetInView) {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          const t0 = performance.now();
          setScrollerTop(scrollToY(nextLine));
          render();
          void scroller.scrollHeight;
          frameWork.push(performance.now() - t0);
          resolve();
        });
      });
      target = await textPerfWaitRow(nextLine, 4000);
      // Let any initial slice reply land and paint before dragging onto it.
      await probeDoubleRaf();
    }
    if (!target) {
      missedTargets++;
      steps++;
      continue;
    }
    const rowTopViewport = rowTopViewportOf(nextLine);
    const rowHpx = rowBoxH(nextLine);
    const y = Math.min(
      viewportClientTop + viewportH - 3,
      Math.max(viewportClientTop + 3, rowTopViewport + Math.min(unitRowH * 0.5, rowHpx * 0.5)),
    );
    let x: number;
    if (xMode === 'scrollbar') x = viewportClientLeft + viewportW + 2;
    else if (xMode === 'gutter') x = viewportClientLeft + 8;
    else x = viewportClientLeft + Math.min(120, viewportW * 0.5);
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        const t0 = performance.now();
        // The synthetic drag has no real OS pointer: an external window blur
        // can end the production drag mid-benchmark. Re-arm ONLY after a real
        // blur of this gesture window; any other deactivation is a genuine
        // production interruption and aborts the measurement (T12b P1-6).
        if (!textDragActive) {
          if (blurEvents > consumedBlurs) {
            consumedBlurs = blurEvents;
            textDragActive = true;
            textDragPointerId = 99;
            rearmed++;
          } else {
            interrupted++;
          }
        }
        window.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            composed: true,
            buttons: 1,
            clientX: x,
            clientY: y,
            pointerId: 99,
            pointerType: 'mouse',
            view: window,
          }),
        );
        // Selection paint/layout work the browser would do this frame.
        void scroller.scrollHeight;
        frameWork.push(performance.now() - t0);
        resolve();
      });
    });
    if (interrupted > 0) break;
    steps++;
  }
  window.dispatchEvent(
    new PointerEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      composed: true,
      buttons: 0,
      clientX: viewportClientLeft + 10,
      clientY: viewportClientTop + 10,
      pointerId: 99,
      pointerType: 'mouse',
      view: window,
    }),
  );
  await probeDoubleRaf();
  await binaryProbeSleep(0);
  monitorRunning = false;
  const now = performance.now();
  const anchorLine = sel.anchorNode ? textRowLineOfNode(sel.anchorNode) : null;
  const focusLine = sel.focusNode ? textRowLineOfNode(sel.focusNode) : null;
  const anchorChar =
    anchorLine !== null && sel.anchorNode ? charOffsetInRowNode(sel.anchorNode, sel.anchorOffset, anchorLine) : null;
  const focusChar =
    focusLine !== null && sel.focusNode ? charOffsetInRowNode(sel.focusNode, sel.focusOffset, focusLine) : null;
  const selText = sel.toString();
  let slicedLinesInSelection = 0;
  if (anchorLine !== null && focusLine !== null) {
    const lo = Math.min(anchorLine, focusLine);
    const hi = Math.max(anchorLine, focusLine);
    for (const [ln, e] of lineCache) {
      if (e.sliced && ln >= lo && ln <= hi) slicedLinesInSelection++;
    }
  }
  const lt = probeLongTasksBetween(actionStart, now);
  const frameWorkP95 = textPerfP95(frameWork);
  const frameWorkMax = textPerfMax(frameWork);
  const frameIntervalP95 = textPerfP95(frameIntervals);
  const frameIntervalMax = textPerfMax(frameIntervals);
  return {
    steps,
    missedTargets,
    rearmed,
    renderCount: textPerfRenderMs.length,
    renderP95: textPerfP95(textPerfRenderMs),
    renderMax: textPerfMax(textPerfRenderMs),
    layoutReadsDuringRender: textPerfLayoutReads,
    frames: frameWork.length,
    frameWorkP95,
    frameWorkMax,
    frameIntervalP95,
    frameIntervalMax,
    scrollFrameP95: frameWorkP95,
    scrollFrameMax: frameWorkMax,
    longTasks: lt.length,
    longTaskDurations: lt.map((e) => probeRound(e.duration)),
    longTaskMax: lt.length > 0 ? probeRound(Math.max(...lt.map((e) => e.duration))) : 0,
    domRows: rowEls.size,
    anchorLine: anchorLine ?? -1,
    focusLine: focusLine ?? -1,
    anchorChar: anchorChar ?? -1,
    focusChar: focusChar ?? -1,
    selLines: selText.length > 0 ? selText.split('\n').length : 0,
    selTextLen: selText.length,
    selCollapsed: sel.isCollapsed,
    slicedLinesInSelection,
    sliceRepliesApplied,
    elapsedMs: probeRound(now - actionStart),
    interrupted,
    stages: textPerfStageSummary(),
    diag: probePerfDiag(),
  };
  } finally {
    window.removeEventListener('blur', probeBlurListener, true);
  }
}
async function textPerfSlicedDrag(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const line = Math.max(0, Math.floor(binaryProbeParamNumber(params, 'line', 0)));
  const steps = Math.max(1, Math.floor(binaryProbeParamNumber(params, 'steps', 12)));
  const delta = binaryProbeParamNumber(params, 'delta', 280);
  const sel = window.getSelection();
  if (!sel) throw new Error('textSlicedDrag: no selection');
  await probeDoubleRaf();
  if (sel.rangeCount > 0) sel.removeAllRanges();
  setScrollerTop(scrollToY(line));
  render();
  await probeDoubleRaf();
  // Wait for the top-of-line slice (and any in-flight rebuild) to settle so
  // the drag anchor node is not detached mid-gesture by a late slice reply.
  for (let i = 0; i < 300; i++) {
    const e = lineCache.get(line);
    if (e?.sliced && (e.sliceStart ?? 0) === 0 && !sliceInflight.has(line)) break;
    await probeRaf();
  }
  let r = await textPerfWaitRow(line, 5000);
  if (!r) throw new Error(`textSlicedDrag: line ${line} not rendered`);
  await probeDoubleRaf();
  r = rowEls.get(line) ?? r;
  const entry = lineCache.get(line);
  if (!entry?.sliced) throw new Error(`textSlicedDrag: line ${line} is not sliced`);
  const p0 = cellPositionAt(r.ct, (entry.sliceStart ?? 0) + 5);
  if (!p0) throw new Error('textSlicedDrag: no start position');
  sel.setBaseAndExtent(p0.node, p0.offset, p0.node, p0.offset);
  await probeRaf();
  r.ct.dispatchEvent(
    new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      composed: true,
      button: 0,
      buttons: 1,
      clientX: viewportClientLeft + 40,
      clientY: viewportClientTop + 4,
      pointerId: 98,
      pointerType: 'mouse',
      view: window,
    }),
  );
  textPerfResetState();
  const actionStart = performance.now();
  const frameWork: number[] = [];
  const frameIntervals: number[] = [];
  const frameIntervalsAll: number[] = [];
  let prevTs = await probeRaf();
  let prevStepWaited = false;
  let missedTargets = 0;
  let rearmed = 0;
  let interrupted = 0;
  let waitFramesMax = 0;
  let waitMsMax = 0;
  let waitFramesTotal = 0;
  let waitMsTotal = 0;
  let waitTimeouts = 0;
  const PROBE_SLICE_WAIT_MAX_FRAMES = 300;
  // Blur-gated re-arm, same rule as textPerfDragGrow (T12b P1-6): only a real
  // window blur justifies re-arming; anything else is a genuine interruption
  // and aborts the measurement instead of masking it.
  let blurEvents = 0;
  let consumedBlurs = 0;
  const probeBlurListener = (): void => {
    blurEvents++;
  };
  window.addEventListener('blur', probeBlurListener, true);
  const hitCovered = (): boolean => {
    const rNow = rowEls.get(line);
    const slNow = rNow ? (rNow.ct.querySelector('.sl') as HTMLElement | null) : null;
    if (!slNow || (slNow.textContent ?? '').length === 0) return false;
    const sr = slNow.getBoundingClientRect();
    const px = viewportClientLeft + viewportW - 2; // clamped caret x (right-1 zone)
    const py = viewportClientTop + Math.floor(viewportH * 0.5);
    return py >= sr.top - 1 && py <= sr.bottom + 1 && px <= sr.right + 1;
  };
  try {
    for (let i = 0; i < steps; i++) {
      await new Promise<void>((resolve) => {
        requestAnimationFrame((ts) => {
          // D2: an interval spanning a slice-coverage wait is NOT a rendered
          // frame gap — the wait is reported separately (waitFramesMax /
          // waitMsMax / waitTimeouts). Only consecutive active frames count.
          // frameIntervalsAll keeps the raw consecutive-rAF gaps for evidence.
          if (!prevStepWaited) frameIntervals.push(ts - prevTs);
          frameIntervalsAll.push(ts - prevTs);
          prevTs = ts;
          prevStepWaited = false;
          const t0 = performance.now();
          setScrollerTop(scroller.scrollTop + delta);
          render();
          const x = viewportClientLeft + viewportW + 2;
          const y = viewportClientTop + Math.floor(viewportH * 0.5);
          if (!textDragActive) {
            if (blurEvents > consumedBlurs) {
              consumedBlurs = blurEvents;
              textDragActive = true;
              textDragPointerId = 98;
              rearmed++;
            } else {
              interrupted++;
            }
          }
          window.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              cancelable: true,
              composed: true,
              buttons: 1,
              clientX: x,
              clientY: y,
              pointerId: 98,
              pointerType: 'mouse',
              view: window,
            }),
          );
          void scroller.scrollHeight;
          frameWork.push(performance.now() - t0);
          resolve();
        });
      });
      if (interrupted > 0) break;
      if (!rowEls.get(line)) missedTargets++;
      // Synchronize the gesture with the slice feed: the next pointermove
      // hit-tests at the CURRENT scroll position, and until the slice reply
      // covering that band lands, caretRangeFromPoint falls on blank row
      // space and the clamped endpoint degenerates (pre-fix production wrote
      // slice char 0 here, collapsing the drag to the anchor's 5 chars).
      // Wait (bounded, outside the measured frame) until the rendered slice
      // actually covers the hit point; covered-hit moves keep the benchmark
      // representative of a real feed-paced drag.
      let waitedFrames = 0;
      const waitStart = performance.now();
      while (!hitCovered()) {
        if (waitedFrames >= PROBE_SLICE_WAIT_MAX_FRAMES) {
          waitTimeouts++;
          break;
        }
        await probeRaf();
        waitedFrames++;
      }
      if (waitedFrames > 0) {
        const waitMs = performance.now() - waitStart;
        waitFramesTotal += waitedFrames;
        waitMsTotal += waitMs;
        if (waitedFrames > waitFramesMax) waitFramesMax = waitedFrames;
        if (waitMs > waitMsMax) waitMsMax = waitMs;
        prevStepWaited = true; // next step's rAF gap spans these waiting frames
      }
    }
    // Feed-paced final position: if the last step's pointermove ran before the
    // covering slice reply landed, its hit-test clamped to the old slice end
    // (probe-observed 18,508-char selection instead of 19,300). Wait outside
    // the measured frames for the settled slice, then re-dispatch the same
    // final pointermove so the selection matches the final pointer position.
    if (prevStepWaited && interrupted === 0) {
      let settleFrames = 0;
      while (!hitCovered() && settleFrames < PROBE_SLICE_WAIT_MAX_FRAMES) {
        await probeRaf();
        settleFrames++;
      }
      if (hitCovered()) {
        const fx = viewportClientLeft + viewportW + 2;
        const fy = viewportClientTop + Math.floor(viewportH * 0.5);
        window.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            composed: true,
            buttons: 1,
            clientX: fx,
            clientY: fy,
            pointerId: 98,
            pointerType: 'mouse',
            view: window,
          }),
        );
        await probeRaf();
      }
    }
    window.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        composed: true,
        buttons: 0,
        clientX: viewportClientLeft + 10,
        clientY: viewportClientTop + 10,
        pointerId: 98,
        pointerType: 'mouse',
        view: window,
      }),
    );
    await probeDoubleRaf();
    await binaryProbeSleep(0);
  } finally {
    window.removeEventListener('blur', probeBlurListener, true);
  }
  const now = performance.now();
  const anchorLine = sel.anchorNode ? textRowLineOfNode(sel.anchorNode) : null;
  const focusLine = sel.focusNode ? textRowLineOfNode(sel.focusNode) : null;
  const selText = sel.toString();
  let slicedLinesInSelection = 0;
  if (anchorLine !== null && focusLine !== null) {
    const lo = Math.min(anchorLine, focusLine);
    const hi = Math.max(anchorLine, focusLine);
    for (const [ln, e] of lineCache) {
      if (e.sliced && ln >= lo && ln <= hi) slicedLinesInSelection++;
    }
  }
  const lt = probeLongTasksBetween(actionStart, now);
  const frameWorkP95 = textPerfP95(frameWork);
  const entryNow = lineCache.get(line);
  const capturedEnd = captureTextSelection();
  const plainEnd = capturedEnd
    ? {
        anchorLine: capturedEnd.anchor.line,
        anchorChar: capturedEnd.anchor.char,
        focusLine: capturedEnd.focus.line,
        focusChar: capturedEnd.focus.char,
      }
    : null;
  return {
    steps,
    missedTargets,
    rearmed,
    interrupted,
    renderCount: textPerfRenderMs.length,
    renderP95: textPerfP95(textPerfRenderMs),
    renderMax: textPerfMax(textPerfRenderMs),
    layoutReadsDuringRender: textPerfLayoutReads,
    frames: frameWork.length,
    frameWorkP95,
    frameWorkMax: textPerfMax(frameWork),
    frameIntervalP95: textPerfP95(frameIntervals),
    frameIntervalMax: textPerfMax(frameIntervals),
    intervalSamples: frameIntervals.length,
    frameIntervalAllP95: textPerfP95(frameIntervalsAll),
    frameIntervalAllMax: textPerfMax(frameIntervalsAll),
    waitFramesMax,
    waitMsMax: +waitMsMax.toFixed(2),
    waitFramesTotal,
    waitMsTotal: +waitMsTotal.toFixed(2),
    waitTimeouts,
    longTasks: lt.length,
    longTaskDurations: lt.map((e) => probeRound(e.duration)),
    longTaskMax: lt.length > 0 ? probeRound(Math.max(...lt.map((e) => e.duration))) : 0,
    domRows: rowEls.size,
    anchorLine: anchorLine ?? -1,
    focusLine: focusLine ?? -1,
    selTextLen: selText.length,
    selCollapsed: sel.isCollapsed,
    slicedLinesInSelection,
    sliceRepliesApplied,
    elapsedMs: probeRound(now - actionStart),
    selDiag: {
      sliceStart: entryNow?.sliceStart ?? -1,
      sliceEnd: entryNow?.sliceEnd ?? -1,
      liveRange: liveSelectionCharRangeForLine(line),
      captured: plainEnd,
      anchorConnected: sel.anchorNode ? sel.anchorNode.isConnected : false,
      pendingSel: pendingSelRestore
        ? {
            anchorLine: pendingSelRestore.anchor.line,
            anchorChar: pendingSelRestore.anchor.char,
            focusLine: pendingSelRestore.focus.line,
            focusChar: pendingSelRestore.focus.char,
          }
        : null,
    },
  };
}

async function textPerfEdgeDrag(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const count = Math.max(1, Math.floor(binaryProbeParamNumber(params, 'count', 10)));
  const pressLine = Math.max(0, Math.floor(binaryProbeParamNumber(params, 'pressLine', 0)));
  const xMode = binaryProbeParamString(params, 'xMode', 'scrollbar');
  textPerfResetState();
  let r = rowEls.get(pressLine);
  if (!r) {
    setScrollerTop(scrollToY(pressLine));
    render();
    r = await textPerfWaitRow(pressLine, 3000);
  }
  if (!r) throw new Error(`text perf edgeDrag: press line ${pressLine} missing`);
  const xp = Math.min(viewportClientLeft + viewportW - 2, viewportClientLeft + 40);
  const yp = Math.min(
    viewportClientTop + viewportH - 2,
    Math.max(viewportClientTop + 2, viewportClientTop + Math.min(unitRowH * 0.5, rowBoxH(pressLine) * 0.5)),
  );
  r.ct.dispatchEvent(
    new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      composed: true,
      button: 0,
      buttons: 1,
      clientX: xp,
      clientY: yp,
      pointerId: 77,
      pointerType: 'mouse',
      view: window,
    }),
  );
  const x =
    xMode === 'gutter'
      ? viewportClientLeft + 10
      : xMode === 'rightEdge'
        ? viewportClientLeft + viewportW - 2
        : viewportClientLeft + viewportW + 2;
  const moves: number[] = [];
  let gbrTotal = 0;
  let lastY = yp;
  await probeDoubleRaf();
  for (let i = 0; i < count; i++) {
    const y = viewportClientTop + 6 + ((i + 1) / (count + 1)) * Math.max(1, viewportH - 12);
    lastY = y;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        binaryProbeCounts = emptyBinaryProbeCounts();
        binaryProbeActive = true;
        const t0 = performance.now();
        try {
          window.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              cancelable: true,
              composed: true,
              buttons: 1,
              clientX: x,
              clientY: y,
              pointerId: 77,
              pointerType: 'mouse',
              view: window,
            }),
          );
        } finally {
          binaryProbeActive = false;
        }
        moves.push(performance.now() - t0);
        gbrTotal += binaryProbeCounts.readGbr;
        resolve();
      });
    });
  }
  window.dispatchEvent(
    new PointerEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      composed: true,
      buttons: 0,
      clientX: x,
      clientY: lastY,
      pointerId: 77,
      pointerType: 'mouse',
      view: window,
    }),
  );
  return {
    domRows: rowEls.size,
    gbrCount: gbrTotal,
    gbrPerMove: Math.round((gbrTotal / count) * 100) / 100,
    moveP95: textPerfP95(moves),
  };
}

/** Integration case for T12b item 9: a live selection on a sliced long row
 * must survive a slice-reply rebuild of that row without collapsing. */
async function textPerfSliceSelectionRebuild(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const line = Math.max(0, Math.floor(binaryProbeParamNumber(params, 'line', 0)));
  const selLen = Math.max(1, Math.floor(binaryProbeParamNumber(params, 'selLen', 120)));
  const scrollDelta = binaryProbeParamNumber(params, 'scrollDelta', 360);
  const timeoutMs = Math.max(50, binaryProbeParamNumber(params, 'timeoutMs', 4000));
  const sel = window.getSelection();
  if (!sel) throw new Error('slice selection probe: no selection');
  await probeDoubleRaf();
  if (sel.rangeCount > 0) sel.removeAllRanges();
  setScrollerTop(scrollToY(line));
  render();
  await probeDoubleRaf();
  for (let i = 0; i < 300; i++) {
    const e = lineCache.get(line);
    if (e?.sliced && (e.sliceStart ?? 0) === 0 && !sliceInflight.has(line)) break;
    await probeRaf();
  }
  let r = await textPerfWaitRow(line, 4000);
  if (!r) throw new Error(`slice selection probe: line ${line} not rendered`);
  const entryBefore = lineCache.get(line);
  if (!entryBefore?.sliced) throw new Error(`slice selection probe: line ${line} is not sliced`);
  const beforeStart = entryBefore.sliceStart ?? 0;
  const beforeEnd = entryBefore.sliceEnd ?? entryBefore.text.length;
  // Select a range fully inside the currently rendered slice prefix.
  const fromChar = Math.min(beforeEnd - 2, beforeStart + 40);
  const toChar = Math.min(beforeEnd, fromChar + selLen);
  const p1 = cellPositionAt(r.ct, fromChar);
  const p2 = cellPositionAt(r.ct, toChar);
  if (!p1 || !p2) throw new Error('slice selection probe: no selection positions');
  sel.setBaseAndExtent(p1.node, p1.offset, p2.node, p2.offset);
  const capturedBefore = captureTextSelection();
  const selRangeBefore = liveSelectionCharRangeForLine(line);
  const repliesBefore = sliceRepliesApplied;
  const revBefore = entryBefore.sliceRev ?? 0;
  // Scroll inside the same tall row: the viewport band changes so the webview
  // requests a new slice, whose reply rebuilds this row's DOM.
  setScrollerTop(scrollToY(line) + scrollDelta);
  render();
  const selRangeAfterScrollRender = liveSelectionCharRangeForLine(line);
  const selCollapsedAfterScrollRender = sel.isCollapsed;
  const deadline = performance.now() + timeoutMs;
  let rebuilt = false;
  let firstRebuild: Record<string, unknown> | null = null;
  while (performance.now() < deadline) {
    await probeRaf();
    const e = lineCache.get(line);
    if (e && (e.sliceRev ?? 0) !== revBefore && sliceRepliesApplied > repliesBefore) {
      rebuilt = true;
      firstRebuild = {
        sliceStart: e.sliceStart ?? 0,
        sliceEnd: e.sliceEnd ?? e.text.length,
        sliceRev: e.sliceRev ?? 0,
        selCollapsed: sel.isCollapsed,
        selRange: liveSelectionCharRangeForLine(line),
        selTextLen: sel.toString().length,
      };
      break;
    }
  }
  if (rebuilt) {
    // Let the rebuild paint and any selection restore finish.
    await probeDoubleRaf();
    await binaryProbeSleep(0);
  }
  const entryAfter = lineCache.get(line);
  const capturedAfter = captureTextSelection();
  const selText = sel.toString();
  const plainSel = (s: SavedSel | null): Record<string, unknown> | null =>
    s
      ? {
          anchorLine: s.anchor.line,
          anchorChar: s.anchor.char,
          focusLine: s.focus.line,
          focusChar: s.focus.char,
        }
      : null;
  return {
    line,
    rebuilt,
    repliesBefore,
    repliesAfter: sliceRepliesApplied,
    sliceBefore: [beforeStart, beforeEnd],
    sliceAfter: entryAfter
      ? [entryAfter.sliceStart ?? 0, entryAfter.sliceEnd ?? entryAfter.text.length]
      : [-1, -1],
    sliceRevBefore: revBefore,
    sliceRevAfter: entryAfter ? entryAfter.sliceRev ?? 0 : -1,
    selCollapsed: sel.isCollapsed,
    selRangeCount: sel.rangeCount,
    selTextLen: selText.length,
    capturedBefore: plainSel(capturedBefore),
    capturedAfter: plainSel(capturedAfter),
    selRangeBefore,
    selRangeAfterScrollRender,
    selCollapsedAfterScrollRender,
    firstRebuild,
    anchorConnected: sel.anchorNode ? sel.anchorNode.isConnected : false,
    focusConnected: sel.focusNode ? sel.focusNode.isConnected : false,
    lineAfter: firstVisible(),
  };
}

/** Async scroll inside a huge line then audit the visible band after paint. */
async function textPerfScrollTo(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const scrollTop = binaryProbeParamNumber(params, 'scrollTop', NaN);
  const scrollLeft = binaryProbeParamNumber(params, 'scrollLeft', NaN);
  if (Number.isFinite(scrollTop)) setScrollerTop(Math.max(0, scrollTop));
  if (Number.isFinite(scrollLeft)) setScrollerLeft(Math.max(0, scrollLeft));
  render();
  await probeDoubleRaf();
  await binaryProbeSleep(0);
  return { audit: probeVisibleAudit(), scrollTop: scroller.scrollTop, scrollLeft: scroller.scrollLeft };
}

function textPerfCopy(): Record<string, unknown> {
  const ok = copyCurrentSelectionToHost();
  return { execOk: ok, sent: ok };
}

/** T12b item 7: Ctrl+C inside a focused input/dialog must never be hijacked
 * by the sliced-row copy handler. */
function probeCopyGuard(): Record<string, unknown> {
  const active = document.activeElement as HTMLElement | null;
  searchInput.focus();
  const ev = new Event('copy', { bubbles: true, cancelable: true });
  const dispatchResult = searchInput.dispatchEvent(ev);
  const prevented = ev.defaultPrevented || dispatchResult === false;
  return {
    prevented,
    activeTag: active ? active.tagName : '',
    activeInDialog: !!active && dialogLayer.contains(active),
    searchValue: searchInput.value,
  };
}

/** D6-d: dispatch a real ClipboardEvent('copy') with a DataTransfer stub so the
 * production window copy handler runs through its actual event path (sliced
 * row -> preventDefault + host copyRangeText; normal row -> untouched). */
function probeDispatchCopyEvent(params: Record<string, unknown>): Record<string, unknown> {
  const target = binaryProbeParamString(params, 'target', 'body');
  const el = target === 'input' ? searchInput : document.body;
  let dt: DataTransfer | null = null;
  try {
    dt = new DataTransfer();
  } catch {
    dt = null;
  }
  let ev: ClipboardEvent;
  try {
    ev = dt
      ? new ClipboardEvent('copy', { bubbles: true, cancelable: true, composed: true, clipboardData: dt })
      : new ClipboardEvent('copy', { bubbles: true, cancelable: true, composed: true });
  } catch (e) {
    return { error: String(e) };
  }
  const before = ev.clipboardData ? ev.clipboardData.getData('text/plain') : '';
  const res = el.dispatchEvent(ev);
  return {
    prevented: ev.defaultPrevented || res === false,
    targetTag: el.tagName,
    hasClipboardData: !!ev.clipboardData,
    before,
    after: ev.clipboardData ? ev.clipboardData.getData('text/plain') : '',
  };
}

/** D6-i: per-rAF scrollTop samples for a short window after a jump lands. */
async function probeSampleScrollTop(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const durationMs = Math.max(50, binaryProbeParamNumber(params, 'durationMs', 500));
  const start = performance.now();
  const first = scroller.scrollTop;
  let min = first;
  let max = first;
  let frames = 0;
  while (performance.now() - start < durationMs) {
    await probeRaf();
    const v = scroller.scrollTop;
    if (v < min) min = v;
    if (v > max) max = v;
    frames++;
  }
  const last = scroller.scrollTop;
  return {
    start: +first.toFixed(1),
    min: +min.toFixed(1),
    max: +max.toFixed(1),
    last: +last.toFixed(1),
    dropPx: +(first - min).toFixed(1),
    frames,
  };
}

function probeToastState(): Record<string, unknown> {
  const nodes = Array.from(toastLayer.children).map((n) => ({
    text: n.textContent ?? '',
    cls: (n as HTMLElement).className ?? '',
  }));
  return { count: nodes.length, text: toastLayer.textContent ?? '', nodes };
}

/** T12b item 11: simulate a panel move (toolbar height change) and verify a
 * pointerdown refreshes the cached scroller clientLeft/clientTop geometry. */
function probeViewportMove(): Record<string, unknown> {
  const srBefore = scroller.getBoundingClientRect();
  const cachedBefore = { left: viewportClientLeft, top: viewportClientTop };
  const prevPad = document.body.style.paddingTop;
  document.body.style.paddingTop = '37px';
  const srAfter = scroller.getBoundingClientRect();
  const x = srAfter.left + 20;
  const y = srAfter.top + Math.min(10, Math.max(1, srAfter.height - 2));
  const target = (rowsEl.firstElementChild as HTMLElement | null) ?? rowsEl;
  const down = new PointerEvent('pointerdown', {
    bubbles: true,
    cancelable: true,
    button: 0,
    buttons: 1,
    clientX: x,
    clientY: y,
    pointerId: 123,
    pointerType: 'mouse',
  });
  target.dispatchEvent(down);
  window.dispatchEvent(
    new PointerEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 0,
      clientX: x,
      clientY: y,
      pointerId: 123,
      pointerType: 'mouse',
    }),
  );
  const cachedAfter = { left: viewportClientLeft, top: viewportClientTop };
  document.body.style.paddingTop = prevPad;
  refreshViewportMetrics();
  return {
    rectTopBefore: probeRound(srBefore.top, 1),
    rectTopAfter: probeRound(srAfter.top, 1),
    deltaTop: probeRound(srAfter.top - srBefore.top, 1),
    cachedBefore,
    cachedAfter,
    refreshed: Math.abs(cachedAfter.top - srAfter.top) <= 1 && Math.abs(cachedAfter.left - srAfter.left) <= 1,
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
        case 'key': {
          // K6 read-only cursor: dispatch a key on the focused scroller and
          // return the resulting cursor/scroll state (no synthetic scrolling —
          // the viewer's own key handlers must produce any scroll movement).
          const key = binaryProbeParamString(params, 'key', 'ArrowRight');
          scroller.focus();
          scroller.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
          data = binaryProbeSnapshot();
          break;
        }
        case 'fillStats': {
          // K3 binary-sig counters: fillBinaryRow invocations vs actual rebuilds.
          if (binaryProbeParamBool(params, 'reset', false) && binaryFillStats) {
            binaryFillStats.calls = 0;
            binaryFillStats.rebuilds = 0;
          }
          const vr = visibleRange();
          data = {
            calls: binaryFillStats ? binaryFillStats.calls : -1,
            rebuilds: binaryFillStats ? binaryFillStats.rebuilds : -1,
            rowCount: rowEls.size,
            visibleLo: vr.lo,
            visibleHi: vr.hi,
            rowH,
          };
          break;
        }
        case 'clickModeToggle': {
          // Reply first, then click on the next task: the host re-initializes
          // the same panel's webview html when it processes toggleMode, so the
          // reply must land before this document is replaced.
          const label = modeToggleBtn.textContent ?? '';
          data = {
            binary: binaryMode,
            label,
            title: modeToggleBtn.title,
            toolbarFirst: toolbar.firstElementChild === modeToggleBtn,
          };
          window.setTimeout(() => modeToggleBtn.click(), 0);
          break;
        }
        case 'textPerfReset':
          data = textPerfReset();
          break;
        case 'textPerfStats':
          data = textPerfStatsData();
          break;
        case 'textScrollSteps':
          data = await textPerfScrollSteps(params ?? {});
          break;
        case 'textDragGrow':
          data = await textPerfDragGrow(params ?? {});
          break;
        case 'textSlicedDrag':
          data = await textPerfSlicedDrag(params ?? {});
          break;
        case 'textEdgeDrag':
          data = await textPerfEdgeDrag(params ?? {});
          break;
        case 'textCopy':
          data = textPerfCopy();
          break;
        case 'visibleAudit':
          await probeDoubleRaf();
          data = probeVisibleAudit();
          break;
        case 'waitPainted':
          data = await probeWaitPainted(params ?? {});
          break;
        case 'paintTimeline':
          data = {
            firstFillAt: probeFirstFillAt,
            firstFillMs: probeFirstFillAt >= 0 ? probeRound(probeFirstFillAt - probeLoadAt) : -1,
            firstFillEpoch: probeFirstFillEpoch,
            loadEpoch: performance.timeOrigin + probeLoadAt,
            readyEpoch: probeReadyAt >= 0 ? performance.timeOrigin + probeReadyAt : -1,
            initEpoch: probeInitAt >= 0 ? performance.timeOrigin + probeInitAt : -1,
            firstLinesEpoch: probeFirstLinesAt >= 0 ? performance.timeOrigin + probeFirstLinesAt : -1,
            firstFillSummary: probeFirstFillSummary,
            longTasks: probeLongTasks.map((e) => ({
              start: probeRound(e.start),
              duration: probeRound(e.duration),
            })),
          };
          break;
        case 'textScrollTo':
          data = await textPerfScrollTo(params ?? {});
          break;
        case 'setFontPx':
          // Zoom without a wheel gesture: exercises applyRowMetrics' font-metric
          // refresh for nowrap (T12b P1-10). 0 restores the theme size.
          data = (() => {
            const px = binaryProbeParamNumber(params ?? {}, 'px', 0);
            applyFontSize(px > 0 ? px : 0, undefined);
            return { applied: currentFontPx() };
          })();
          break;
        case 'textSliceSelectionRebuild':
          data = await textPerfSliceSelectionRebuild(params ?? {});
          break;
        case 'openSearchDialog':
          openDialog('find');
          data = { open: true, activeTag: (document.activeElement as HTMLElement | null)?.tagName ?? '' };
          break;
        case 'copyGuard':
          data = probeCopyGuard();
          break;
        case 'closeDialog':
          closeDialog();
          data = { ok: true };
          break;
        case 'toastState':
          data = probeToastState();
          break;
        case 'dispatchCopyEvent':
          data = probeDispatchCopyEvent(params ?? {});
          break;
        case 'sampleScrollTop':
          data = await probeSampleScrollTop(params ?? {});
          break;
        case 'viewportMove':
          data = probeViewportMove();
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
