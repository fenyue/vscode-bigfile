/**
 * Binary (hex) mode message types + tiny row math, shared by the extension
 * host (viewerPanel.ts) and the webview (webview/main.ts).
 *
 * Pure types and functions only — no imports — so both bundles can reference
 * it without pulling dependencies, exactly like protocol.ts. protocol.ts
 * itself stays frozen for the text-mode wire vocabulary (encoding ids); the
 * binary mode adds its own message set here, and the text messages (`init`,
 * `reload`, `config`) carry `mode`/`bytesPerRow` as extra properties.
 */

/** One rendered hex row: bytesPerRow slots, the last row may be short.
 * Arrays are mutable webview-side: the optimistic edit path writes the typed
 * byte straight into the cached row (hexfile convention). */
export interface BinaryRowJson {
  /** Absolute byte offset of the row start (row index × bytesPerRow). */
  readonly offset: number;
  /** Effective byte values (pending edits win over disk), one per real byte. */
  bytes: number[];
  /** Column indices whose byte carries a pending edit. */
  edited: number[];
  /** One display cell per byte: the decoded character sits on the byte that
   * completes it; continuation bytes are ''. */
  text: string[];
}

// ---- webview → host (binary mode) ----

export interface ReqRowsMsg {
  type: 'reqRows';
  firstRow: number;
  count: number;
  /** Optional mode stamp: a stale webview's request cannot be served in the
   * other mode. Omitted by older webviews (host falls back to its own mode). */
  mode?: 'text' | 'binary';
}
export interface SelectionChangedMsg {
  type: 'selectionChanged';
  /** Absolute byte offsets; the host keeps the selection in session memory. */
  anchor: number;
  focus: number;
}
export interface CopyRequestMsg {
  type: 'copyRequest';
  /** hex = "DE AD" byte string; text = decoded content. */
  format: 'hex' | 'text';
}
export interface EditByteMsg {
  type: 'editByte';
  /** Absolute byte offset (overwrite semantics; length never changes). */
  offset: number;
  value: number;
}
export interface GotoOffsetRequestMsg {
  type: 'gotoOffsetRequest';
  /** Absolute byte offset parsed webview-side (decimal / 0x hex / K M G). */
  offset: number;
  /** Optional mode stamp (see ReqRowsMsg.mode). */
  mode?: 'text' | 'binary';
}

/** T8a: explicit mode flag the binary webview attaches to the shared text
 * `search` message (protocol.ts's SearchMsg stays frozen for text mode).
 * true = parse the needle strictly as hex bytes; false = encode as text.
 * Optional on the wire: text-mode search messages omit it. */
export interface BinarySearchExtras {
  hexMode?: boolean;
}

/** Integration-test probe: host asks the webview for its live DOM state
 * (body mode class + status bar text). Never sent in normal operation. */
export interface ProbeWebviewMsg {
  type: 'probeWebview';
  /** Test-only setters: applied before the probe snapshot is read. */
  setScrollLeft?: number;
}

/** T11c integration probe: test-only binary-selection actions driven by the
 * integration suite through the raw webview channel. The host never sends
 * these in normal operation; the webview installs its measurement hooks only
 * when the first action arrives. */
export interface BinaryTestActionMsg {
  type: 'binaryTestAction';
  id: number;
  action: string;
  params?: Record<string, unknown>;
}

/** Reply to BinaryTestActionMsg: ok=false carries the thrown error stack. */
export interface BinaryTestResultMsg {
  type: 'binaryTestResult';
  id: number;
  ok: boolean;
  data?: unknown;
  error?: string;
}
/** Reply to ProbeWebviewMsg — the real VSCode webview reports what it has. */
export interface WebviewProbeMsg {
  type: 'webviewProbe';
  bodyClass: string;
  statusText: string;
  /** Computed display of the bottom #status bar (K7: none in binary mode). */
  statusDisplay: string;
  binary: boolean;
  /** Byte offset of the top visible hex row; -1 outside binary mode (T8c). */
  topByte: number;
  /** `.cell.gap` count in the top visible hex row (grouping hot-switch probe). */
  firstRowGapCount: number;
  /** Natural width of one hex row: gutter + hex cells + ascii cells (px).
   * T9b layout probe — must follow bytesPerRow/bytesPerGroup/font changes. */
  rowContentWidth: number;
  /** Scroller scrollWidth/clientWidth (horizontal overflow probe, T9b). */
  scrollWidth: number;
  clientWidth: number;
  /** Scroller scrollTop in px (anchor probe across config hot-switches). */
  scrollTop: number;
  /** Scroller scrollLeft in px (T9c horizontal position preservation). */
  scrollLeft: number;
  /** Scroller viewport height in px (text wrap/nowrap layout probes). */
  clientHeight: number;
  /** 0-based line/row index of the first visible row (layout probe). */
  firstLine: number;
  /** First visible row's getBoundingClientRect().top in viewport px. */
  firstRowTop: number;
  /** Scroller's getBoundingClientRect().top in viewport px. */
  scrollerTop: number;
  /** First visible row's rendered box height in px. */
  rowHeight: number;
  /** Toolbar textContent (read-only badge / segmented status probe). */
  toolbarText: string;
  /** Binary visible window [visibleLo, visibleHi) and uncached row count. */
  visibleLo: number;
  visibleHi: number;
  visibleMissingRows: number;
  /** Count of reload messages handled (probe synchronization). */
  reloadCount: number;
  /** Last binary reqRows range emitted, and total emitted count (T9c). */
  lastReqRowsFirstRow: number;
  lastReqRowsCount: number;
  reqRowsSent: number;
}

export type BinaryWebviewToHostMsg =
  | ReqRowsMsg
  | SelectionChangedMsg
  | CopyRequestMsg
  | { type: 'cutRequest' }
  | { type: 'pasteRequest' }
  /** T8b: undo the latest pending overwrite edit (edit mode only; an empty
   * stack is a silent no-op host-side). */
  | { type: 'undo' }
  | EditByteMsg
  | GotoOffsetRequestMsg
  | WebviewProbeMsg;

// ---- host → webview (binary mode) ----

export interface RowsMsg {
  type: 'rows';
  firstRow: number;
  rows: readonly BinaryRowJson[];
  totalRows: number;
  size: number;
  /** Grid the batch was served on: the webview drops a batch whose bpr no
   * longer matches its own (hot config change mid-flight) instead of keying
   * stale offsets into the new grid and never refetching. */
  bytesPerRow: number;
}
export interface SelectionSetMsg {
  type: 'selectionSet';
  /** Host-initiated selection change (paste) — the webview mirrors it. */
  anchor: number;
  focus: number;
}
/** Bytes [from, to] changed host-side (cut/paste): drop cached rows covering
 * them; the render loop re-requests them with the edits applied. */
export interface BytesEditedMsg {
  type: 'bytesEdited';
  from: number;
  to: number;
}

export type BinaryHostToWebviewMsg = RowsMsg | SelectionSetMsg | BytesEditedMsg | ProbeWebviewMsg;

// ---- row math (pure; unit-tested) ----

/** Total hex rows for a file of `size` bytes at `bytesPerRow`; degenerate
 * inputs (no bytes, no columns) fail closed to 0 rows. */
export function totalRowsFor(size: number, bytesPerRow: number): number {
  if (!(size > 0) || !(bytesPerRow > 0)) return 0;
  return Math.ceil(size / bytesPerRow);
}

/** Absolute byte offset → row index; degenerate inputs clamp to row 0. */
export function rowOfByte(offset: number, bytesPerRow: number): number {
  if (!Number.isFinite(offset) || offset < 0 || !(bytesPerRow > 0)) return 0;
  return Math.floor(offset / bytesPerRow);
}

/** Row index → byte offset of that row's first byte; degenerate inputs clamp to 0. */
export function byteOffsetOfRow(row: number, bytesPerRow: number): number {
  if (!Number.isFinite(row) || row < 0 || !(bytesPerRow > 0)) return 0;
  return Math.floor(row) * Math.floor(bytesPerRow);
}

/**
 * Largest index whose line-start offset is <= `offset` (binary search over
 * ascending known starts, e.g. a `lines` batch). Returns -1 when no start is
 * <= offset, or for empty/invalid input. Offsets beyond 2^31 stay exact.
 */
export function lineForByteOffset(offsets: readonly number[], offset: number): number {
  if (!Number.isFinite(offset) || offset < 0) return -1;
  let lo = 0;
  let hi = offsets.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = offsets[mid];
    if (typeof start === 'number' && Number.isFinite(start) && start >= 0 && start <= offset) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** Viewport re-anchor across a bytesPerRow hot-switch (config event): the
 * top row index only marks the same spot on the new grid if converted through
 * its byte offset first (row × old bpr → rowOfByte ÷ new bpr) — 16→32 halves
 * the index, 32→16 doubles it. Clamped to the file's row range; degenerate
 * grids fall back to row 0. */
export function reanchorRow(oldRow: number, oldBpr: number, newBpr: number, totalRows: number): number {
  if (!(oldBpr > 0) || !(newBpr > 0) || !(totalRows > 0)) return 0;
  const byteOffset = Math.max(0, Math.floor(oldRow)) * oldBpr;
  return Math.min(rowOfByte(byteOffset, newBpr), totalRows - 1);
}

/** Offset column width in hex digits: the file size's hex length, at least 8. */
export function offsetWidthFor(size: number): number {
  const hex = size > 0 ? Math.ceil(size).toString(16).length : 1;
  return Math.max(8, hex);
}

/** Legal bytesPerGroup values (viewbigfile.binary.bytesPerGroup: 1|2|4|8). */
export type BytesPerGroup = 1 | 2 | 4 | 8;

/** Fail-closed parse of the grouping setting: only the four literals pass,
 * anything else falls back to 1 (hexfile's default grouping). */
export function parseBytesPerGroup(v: unknown): BytesPerGroup {
  return v === 1 || v === 2 || v === 4 || v === 8 ? v : 1;
}

/** True when column `col` (0-based) closes a group before the row's last
 * column — the hexfile `.cell.gap` rule (no stray gap after the last byte). */
export function hasGroupGap(col: number, bytesPerRow: number, bytesPerGroup: number): boolean {
  if (!(bytesPerGroup > 0) || !(bytesPerRow > 0)) return false;
  return col % bytesPerGroup === bytesPerGroup - 1 && col < bytesPerRow - 1;
}

/** Contiguous row span for a `reqRows` batch: start row + row count. */
export interface RowRun {
  readonly firstRow: number;
  readonly count: number;
}

/**
 * First contiguous run of uncached rows inside [lo, hi). The webview asks
 * the host for exactly this run — not the whole visible window — so a
 * one-row scroll fetches one row, while disjoint gaps still fill one run per
 * reply (each rows reply re-renders and requests the next run).
 * Returns undefined when the window is empty/degenerate or fully cached.
 */
export function firstMissingRowRun(
  lo: number,
  hi: number,
  hasRow: (row: number) => boolean,
): RowRun | undefined {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return undefined;
  const start = Math.max(0, Math.floor(lo));
  const end = Math.min(Math.floor(hi), Number.MAX_SAFE_INTEGER);
  if (!(end > start)) return undefined;
  let first = -1;
  for (let r = start; r < end; r++) {
    if (!hasRow(r)) {
      first = r;
      break;
    }
  }
  if (first < 0) return undefined;
  let stop = first + 1;
  while (stop < end && !hasRow(stop)) stop++;
  return { firstRow: first, count: stop - first };
}

/** True when some in-flight request covers `run`'s start row. */
export function inflightCoversStart(runs: readonly RowRun[], run: RowRun): boolean {
  if (!(run.count > 0) || !Number.isFinite(run.firstRow)) return false;
  return runs.some((r) => r.firstRow <= run.firstRow && run.firstRow < r.firstRow + r.count);
}

/** Returns the new in-flight list when `run` should be sent, or undefined when
 * an existing request already covers its start (no duplicate reqRows). */
export function trackInflightRun(runs: readonly RowRun[], run: RowRun): RowRun[] | undefined {
  if (!(run.count > 0) || !Number.isFinite(run.firstRow)) return undefined;
  if (inflightCoversStart(runs, run)) return undefined;
  return [...runs, { firstRow: run.firstRow, count: run.count }];
}

/** Releases in-flight entries whose start row a `rows` reply covers. A reply
 * with an empty row list (host error path) still releases the entry starting
 * at its firstRow; unrelated concurrent requests stay tracked so their
 * duplicate-suppression survives an older reply arriving first. */
export function releaseInflightRuns(
  runs: readonly RowRun[],
  replyFirstRow: number,
  replyCount: number,
): RowRun[] {
  if (runs.length === 0) return [];
  if (!Number.isFinite(replyFirstRow)) return [...runs];
  const start = Math.max(0, Math.floor(replyFirstRow));
  const n = Number.isFinite(replyCount) && replyCount > 0 ? Math.floor(replyCount) : 0;
  const end = start + Math.max(1, n);
  return runs.filter((r) => !(r.firstRow >= start && r.firstRow < end));
}
