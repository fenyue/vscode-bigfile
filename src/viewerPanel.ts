/**
 * Webview panel host side: singleton-per-uri panel management, the message
 * protocol bridge, the edit session and the save pipeline.
 *
 * Security: the webview HTML carries a strict CSP with a per-panel nonce; the
 * bundled script is inlined with that nonce (red line #3 — a nonce-less script
 * is silently dropped). Untrusted content only ever travels through
 * postMessage and is rendered via textContent in the webview (red line #5).
 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { ChunkReader } from './chunkReader.js';
import { LineIndexer, bomLengthFor, DEFAULT_INITIAL_SLICE_CHARS } from './lineIndex.js';
import type { LinesResult, ScanProgress, SlicedLinesResult } from './lineIndex.js';
import { MAX_SLICE_CHARS, MIN_SLICE_CHARS } from './sliceLimits.js';
import { searchFile } from './searcher.js';
import {
  EditSession,
  applyPatchesInPlace,
  applyPatchesRewrite,
  copyBackupFile,
  fileUnchanged,
  patchesForHits,
  BytePatch,
} from './edits.js';
import { loadStrings, webviewStrings, BigFileStrings } from './i18n.js';
import {
  EncodingSetting,
  decodeTextRaw,
  decodeTextDisplay,
  decodeToByteCells,
  encodeText,
  encodingOptions,
  isUtf16,
  parseEncodingSetting,
  resolveAutoEncoding,
  scanCompatible,
} from './encoding.js';
import { HexEditorState } from './hexEditor.js';
import { searchBytes } from './searcherBytes.js';
import { bytesToHex, parseHexInput } from './hexFormat.js';
import { rowOfByte, totalRowsFor, parseBytesPerGroup } from './binaryProtocol.js';
import type {
  BinaryRowJson,
  BinarySearchExtras,
  BinaryWebviewToHostMsg,
  ProbeWebviewMsg,
  RowsMsg,
  WebviewProbeMsg,
} from './binaryProtocol.js';
import { detectLanguage } from './webview/highlight.js';
import { MAX_FONT_PX, MIN_FONT_PX } from './webview/zoom.js';
import type {
  TextEncoding,
  WebviewToHostMsg,
  LinesMsg,
  InitMsg,
  GotoOffsetMsg,
  ReloadMsg,
} from './protocol.js';

declare const __BIGFILE_PROBE__: boolean;

/** Minimum spacing between intermediate scanProgress posts (<=20Hz, T12b #7). */
const SCAN_PROGRESS_MIN_INTERVAL_MS = 50;

export interface ViewerConfig {
  autoOpenThresholdMB: number;
  maxLineDisplayChars: number;
  /** Raw `viewbigfile.encoding` setting ('auto' or an encoding id). */
  encoding: string;
  syntaxHighlight: boolean;
  wordWrap: boolean;
  /** 0 = auto (derive from viewport + maxLineDisplayChars); 1..100 fixed. */
  wrapLines: number;
  /** Save-time backup of the original file: ask / always / never. */
  saveBackup: 'ask' | 'always' | 'never';
  /** Binary (hex) view columns per row (viewbigfile.binary.bytesPerRow). */
  binaryBytesPerRow: number;
  /** Binary (hex) bytes per group (viewbigfile.binary.bytesPerGroup: 1|2|4|8). */
  binaryBytesPerGroup: number;
}

export type SaveResult = { ok: true } | { ok: false; error: string };

/** T11a test-only text probe request (never sent in normal operation). */
export interface TextProbeRequest {
  op:
    | 'snapshot'
    | 'setScroll'
    | 'markTextNodes'
    | 'selectRange'
    | 'clearSelection'
    | 'dragSelect'
    | 'dragAbort'
    | 'pointerCaptureProbe'
    | 'bodyKeyScroll'
    | 'scrollKey'
    | 'keyPress'
    | 'resetWidth'
    | 'hold';
  scrollTop?: number;
  scrollLeft?: number;
  render?: boolean;
  /** Probe-only: simulate a user-initiated scroll (classifier must invalidate). */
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

export interface TextProbeRow {
  line: number;
  top: number;
  left: number;
  height: number;
  bottom: number;
  textLen: number;
  spanH: number;
  renderedLines: number;
  rectLines: number;
  rectCols: number;
  contentLines: number;
  visAt: number;
  baseVis: number;
  overrideVis: number;
  boxH: number;
  ctWidth: number;
  ctScrollWidth: number;
  lineHeight: string;
  fontSize: string;
  inlineHeight: string;
  rawBytes: number;
  entryTotal: number;
  entryCols: number;
}

export interface TextProbeSelectionPoint {
  line: number | null;
  char: number | null;
  offset: number;
  connected: boolean;
  nodeType: number;
  parentClass: string;
}

export interface TextProbeSelection {
  rangeCount: number;
  textLen: number;
  collapsed: boolean;
  anchor: TextProbeSelectionPoint;
  focus: TextProbeSelectionPoint;
  contained: number[];
  rectCount: number;
}

export interface TextProbeStability {
  marked: number;
  same: number;
  changed: number;
  missing: number;
  changedLines: number[];
}

export interface TextProbeSnapshot {
  type: 'textProbeResult';
  seq: number;
  bodyClass: string;
  wrapPerLine: boolean;
  fullWrap: boolean;
  wordWrap: boolean;
  wrapLines: number;
  encoding: string;
  maxChars: number;
  effectiveChars: number;
  unitRowH: number;
  rowH: number;
  scrollTop: number;
  scrollLeft: number;
  scrollerTop: number;
  scrollerClientHeight: number;
  scrollerClientWidth: number;
  scrollHeight: number;
  scrollWidth: number;
  spacerH: number;
  contentWidth: number;
  totalLines: number;
  rows: TextProbeRow[];
  domOrder: number[];
  domOrderScrambled: boolean;
  selection: TextProbeSelection;
  nodeStability: TextProbeStability;
  lineCacheSize: number;
  lineColumnsCacheSize: number;
  statsRebuilds: number;
  dragActive: boolean;
  pointerCaptureProbe?: {
    captureCalls: number;
    releaseCalls: number;
    dragActiveDuringDown: boolean;
    dragActiveAfterUp: boolean;
  };
  userScrollCount?: number;
  degraded?: Record<string, number>;
  errors: string[];
}

/** Test-only bridge methods, installed on the prototype in dev/test builds. */
export interface BigFileViewerPanel {
  probeWebviewForTest(timeoutMs?: number, setScrollLeft?: number): Promise<WebviewProbeMsg>;
  probeTextForTest(req: TextProbeRequest, timeoutMs?: number): Promise<TextProbeSnapshot>;
  setCopyCapForTest(cap: number): void;
  viewColumnForTest(): number;
  resourceStatsForTest(): {
    panels: number;
    disposed: boolean;
    readerClosed: boolean;
    disposables: number;
    active: boolean;
  };
  setModeSwitchPromptForTest(
    fn:
      | ((
          title: string,
          detail: string,
          options: string[],
          items?: readonly { title: string; isCloseAffordance?: boolean }[],
        ) => string | undefined | Promise<string | undefined>)
      | undefined,
  ): void;
}

interface SearchHit {
  offset: number;
  length: number;
}

/**
 * Replace-dialog messages (T2). protocol.ts is frozen, so these two live next
 * to their only consumer; the handler switch unions them with WebviewToHostMsg.
 */
export interface ReplaceOneMsg {
  type: 'replaceOne';
  /** Index into the webview's current hit list (-1 → first hit). */
  index: number;
  replacement: string;
}
export interface ReplaceAllMsg {
  type: 'replaceAll';
  replacement: string;
}

/** Result of one replace batch (host bookkeeping + webview line repaints).
 * byteDelta = signed byte-length change the line's patches contributed — the
 * webview shifts every later line's byte offset by it (wrap row heights). */
interface ReplaceOutcome {
  replaced: number;
  skipped: number;
  updatedLines: { line: number; text: string; byteDelta: number }[];
  /** True when a mode switch/dispose invalidated the batch mid-apply. */
  aborted: boolean;
}

const MAX_HITS = 10000;
/** Character cap for a complete-line clipboard copy assembled from slices. */
const MAX_COPY_TEXT_CHARS = 64 * 1024 * 1024;
/** Copy/cut selection byte cap: a GB-scale selection must not be read into a
 * single Buffer (memory spike + clipboard limits). Beyond it the request is
 * refused with a toast (selectionTooLargeFmt). */
const SELECTION_MAX_BYTES = 16 << 20;
/** Bounds for a viewport-sized slice budget requested by the webview.
 * Shared with the webview's own window sizing (sliceLimits, T12b P1-15). */
/** sentinel: read through the end of the line (always clamped by the copy cap) */
const NUMBER_UNBOUNDED = Number.MAX_SAFE_INTEGER;
/** globalState key: persisted zoom (0 = follow the theme editor font size). */
const FONT_SIZE_KEY = 'viewbigfile.fontSize';
/** Live zoom for panels created in this session. Memento updates are async,
 * so reading globalState alone can return a stale size right after a reset. */
let sessionFontPx: number | undefined;
/** Serialized globalState zoom writes: an earlier step must never land after
 * a later reset and resurrect a stale persisted size. */
let fontPersist: PromiseLike<unknown> = Promise.resolve();

function persistFontPx(context: vscode.ExtensionContext, size: number): void {
  fontPersist = fontPersist.then(
    () => context.globalState.update(FONT_SIZE_KEY, size),
    () => context.globalState.update(FONT_SIZE_KEY, size),
  );
}

/** Strict persisted-zoom validation: only 0 (auto) or an integer 8..40. */
function isValidFontPx(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && (v === 0 || (v >= MIN_FONT_PX && v <= MAX_FONT_PX));
}

const panels = new Map<string, BigFileViewerPanel>();
let activePanel: BigFileViewerPanel | undefined;

export function activeViewerPanel(): BigFileViewerPanel | undefined {
  // A focused non-webview editor (e.g. a regular text tab beside the viewer)
  // owns the command surface; stale panel.active flags must not capture it.
  if (vscode.window.activeTextEditor) return undefined;
  return activePanel;
}

export function forEachPanel(fn: (p: BigFileViewerPanel) => void): void {
  for (const p of panels.values()) fn(p);
}

/**
 * One panel per file uri; re-opens (reveals) an existing one. `binary` picks
 * the rendering mode (T5b): a same-mode request reveals, a mode switch
 * replaces the panel — text and binary views of one file never share a
 * session, because edits and offsets mean different things in each.
 */
export function createOrShow(
  uri: vscode.Uri,
  context: vscode.ExtensionContext,
  config: ViewerConfig,
  binary = false,
  initialByteOffset?: number,
  viewColumn?: vscode.ViewColumn,
): BigFileViewerPanel {
  const key = uri.toString();
  const existing = panels.get(key);
  if (existing && existing.isBinaryMode() === binary) {
    existing.reveal();
    return existing;
  }
  if (existing) {
    existing.dispose();
    panels.delete(key); // disposeInternal may land on a later tick
  }
  const panel = new BigFileViewerPanel(uri, context, config, binary, initialByteOffset, viewColumn);
  if (!panel.disposed) panels.set(key, panel); // ctor disposes itself on open failure
  return panel;
}

const CSS = `
html, body { height: 100%; margin: 0; padding: 0; }
body { display: flex; flex-direction: column;
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: var(--vscode-editor-font-size, 13px);
  color: var(--vscode-foreground); background: var(--vscode-editor-background); }
#toolbar { display: flex; flex: 0 0 auto; flex-wrap: wrap; gap: 8px; align-items: center;
  padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35)); }
#toolbar .grow { flex: 1 1 auto; }
/* K8: group separator — a thin rule between button groups. */
#toolbar .sep { flex: 0 0 1px; align-self: stretch; margin: 3px 1px;
  background: var(--vscode-panel-border, rgba(128,128,128,.35)); }
#toolbar input[type=text] { flex: 0 1 220px; min-width: 90px; font: inherit;
  color: var(--vscode-input-foreground); background: var(--vscode-input-background);
  border: 1px solid var(--vscode-input-border, transparent); outline: none; padding: 2px 4px; }
/* Square outline buttons: no fill in any state — categories and the on/dirty
   states are told apart by border color and text color only. */
#toolbar button { font: inherit; color: var(--vscode-foreground);
  background: transparent; border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.6));
  padding: 2px 9px; cursor: pointer; border-radius: 0; }
#toolbar button.secondary { color: var(--vscode-foreground); }
/* K8 category colors: mode toggle = link blue (button-background is unreadable
   as text on dark themes); edit/save = warning; copy = green. */
#toolbar button.mode-toggle { color: var(--vscode-textLink-foreground, #3794ff);
  border-color: var(--vscode-textLink-foreground, #3794ff); font-weight: 600; }
#toolbar button.cat-edit { color: var(--vscode-editorWarning-foreground, #cca700);
  border-color: var(--vscode-editorWarning-foreground, #cca700); }
#toolbar button.cat-copy { color: var(--vscode-terminal-ansiGreen, #2ea043);
  border-color: var(--vscode-terminal-ansiGreen, #2ea043); }
#toolbar button.dirty { color: var(--vscode-editorWarning-foreground, #cca700);
  border-color: var(--vscode-editorWarning-foreground, #cca700); font-weight: 600; }
#toolbar button.on { outline: 1px solid var(--vscode-focusBorder, #007fd4); font-weight: 600; }
#toolbar button.wrap.on { outline: none; font-weight: 600;
  color: var(--vscode-textLink-foreground, #3794ff);
  border-color: var(--vscode-textLink-foreground, #3794ff); }
#toolbar .count { min-width: 70px; }
/* K8: the encoding selector uses the input family (matches the text fields). */
#toolbar select { font: inherit; color: var(--vscode-input-foreground, inherit);
  background: var(--vscode-input-background, #3c3c3c);
  border: 1px solid var(--vscode-input-border, rgba(128,128,128,.35));
  border-radius: 9px; padding: 2px 4px; }
#toolbar .status { color: var(--vscode-foreground); opacity: 1; min-width: 0;
  font-size: max(12px, var(--vscode-editor-font-size, 13px));
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 60ch; }
/* Zoom changes the row font through body.style.fontSize; the chrome keeps the
   theme font (floored at 13px) so toolbar/dialogs never shrink with the viewer text. */
#toolbar, .dialog, .toast { font-size: max(13px, var(--vscode-editor-font-size, 13px)); }
#scroller { flex: 1 1 auto; min-height: 0; position: relative; overflow: auto; outline: none; }
#status { display: none; flex: 0 0 auto; padding: 2px 8px; color: var(--vscode-foreground); opacity: 1;
  font-size: max(12px, var(--vscode-editor-font-size, 13px));
  white-space: pre; overflow: hidden; text-overflow: ellipsis;
  border-top: 1px solid var(--vscode-panel-border, #333); }
/* Field-level status colors: labels muted, values foreground, offset/selection accents. */
#toolbar .status .k, #status .k { color: var(--vscode-descriptionForeground, #888); }
#toolbar .status .v, #status .v { color: var(--vscode-foreground); }
#toolbar .status .off, #status .off { color: var(--vscode-symbolIcon-numberForeground, #b5cea8); }
#toolbar .status .sel, #status .sel { color: var(--vscode-editorInfo-foreground, #3794ff); }
#toolbar .status .dirty, #status .dirty { color: var(--vscode-editorWarning-foreground, #cca700); }
/* A scroll container needs focus for arrow/PageUp/PageDown; :focus-visible only,
   so a plain mouse click does not leave a permanent border. */
#scroller:focus-visible { outline: 1px solid var(--vscode-focusBorder, #007fd4); outline-offset: -1px; }
#spacer { position: absolute; top: 0; left: 0; right: 1px; }
#rows { position: absolute; top: 0; left: 0; right: 0; }
/* Two metrics, both written by applyRowMetrics(): --row-h is the full virtual
   row (× visual lines in wrap mode), --unit-row-h is one visual line at the
   current zoom. line-height must follow the unit, never the multi-line row. */
.row { position: absolute; left: 0; right: 0; height: var(--row-h, 18px); line-height: var(--unit-row-h, 18px);
  white-space: pre; display: flex; }
.row .ln { flex: 0 0 auto; min-width: 56px; padding-right: 10px; text-align: right;
  position: sticky; left: 0; z-index: 1;
  background: var(--vscode-editor-background);
  color: var(--vscode-editorLineNumber-foreground, #888); user-select: none; }
.row .ct { flex: 1 1 auto; min-width: 0; overflow: hidden; white-space: pre; tab-size: var(--tab-size, 4); }
body.wrap .row .ct { white-space: pre-wrap; overflow-wrap: anywhere; height: 100%; }
/* Sliced long lines (R6): only the visible band lives in the DOM, positioned
   at its estimated visual-line offset inside the virtual row box. */
.row .ct.sliced { position: relative; }
.row .ct.sliced .sl { position: absolute; left: 0; right: 0; top: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
body:not(.wrap) .row .ct.sliced .sl { right: auto; white-space: pre; }
/* Small-file wrap: natural row heights in normal flow (no huge blank gaps). */
body.fullwrap #rows { position: static; }
body.fullwrap #spacer { height: 0 !important; }
body.fullwrap .row { position: relative; left: auto; right: auto; top: auto !important;
  height: auto; min-height: var(--unit-row-h, 18px); }
body.fullwrap .row .ct { height: auto; }
/* Binary (hex) mode (T5b): one row = one bytesPerRow slice. The sticky gutter
   (.ln) shows the hex offset; .ct hosts the hex cells + ascii cells. */
body.binary .row .ct { display: flex; align-items: center; white-space: pre; }
body.binary #rows { user-select: none; }
.row .hex { flex: none; white-space: pre; }
.row .ascii { flex: none; margin-left: 2ch; white-space: pre; }
.cell { display: inline-block; width: 2ch; text-align: center; margin-right: 1ch; }
.cell.gap { margin-right: 2ch; } /* wider separator after each bytesPerGroup group */
.acell { display: inline-block; width: 1ch; text-align: center; }
.cell.empty, .acell.empty { opacity: 0.3; }
.cell.sel, .acell.sel { background: var(--vscode-editor-selectionBackground, rgba(51,153,255,.35)); }
.cell.mod, .acell.mod { color: var(--vscode-editorWarning-foreground, #f66); font-weight: 600; }
.cell.hit, .acell.hit { background: rgba(245,166,35,.45); color: inherit; }
.cell.cur, .acell.cur { outline: 1px solid var(--vscode-focusBorder, #007fd4); }
/* Hit-row tint: neutral faint grey on purpose — the user asked for a light
   grey row, and the amber theme tints (alpha >= .27) read as a dark slab
   behind a whole virtualized row. The word-level <mark> keeps its stronger
   amber so the matched text still pops against the grey row. */
.row.has-hit .ct { background: rgba(128,128,128,.16); }
/* Matched keyword: saturated amber-orange on purpose — the user wants a
   clearly visible yellow/orange keyword over the light-grey hit row, and the
   theme highlight variable varies per theme (it washed out here). */
.row mark { background: rgba(245,166,35,.45);
  color: inherit; }
.row .ct[contenteditable="true"] { background: var(--vscode-input-background, rgba(128,128,128,.15));
  outline: 1px solid var(--vscode-focusBorder, #007fd4); white-space: pre; overflow: visible; }
body.wrap .row .ct[contenteditable="true"] { white-space: pre-wrap; }
/* syntax tokens — theme-aware where VSCode exposes a variable, fixed otherwise */
.tok-comment { color: var(--vscode-debugTokenExpression-string, #6a9955); font-style: italic; }
.tok-string { color: var(--vscode-debugTokenExpression-string, #ce9178); }
.tok-number { color: var(--vscode-debugTokenExpression-number, #b5cea8); }
.tok-keyword { color: var(--vscode-debugTokenExpression-name, #569cd6); }
.tok-type { color: var(--vscode-debugTokenExpression-type, #4ec9b0); }
.tok-literal { color: var(--vscode-debugTokenExpression-boolean, #569cd6); }
.tok-prop { color: var(--vscode-symbolIcon-propertyForeground, #9cdcfe); }
.tok-log-error { color: var(--vscode-errorForeground, #f48771); font-weight: 600; }
.tok-log-warn { color: var(--vscode-editorWarning-foreground, #dcdcaa); font-weight: 600; }
.tok-log-info { color: var(--vscode-debugTokenExpression-type, #4ec9b0); }
.tok-log-debug { color: var(--vscode-descriptionForeground, #9d9d9d); }
.tok-time { color: var(--vscode-descriptionForeground, #808080); }
/* Top-anchored, draggable dialogs. The layer itself is click-transparent:
   with pointer-events on the full-screen layer, an open Find dialog used to
   swallow every click and dim the content (rgba .25 veil), blocking all
   interaction below until Esc. The dialog re-enables clicks for itself. */
#dialogLayer { position: fixed; inset: 0; display: none; align-items: flex-start;
  justify-content: center; pointer-events: none; z-index: 20; }
#dialogLayer.open { display: flex; }
.dialog { position: relative; min-width: 320px; max-width: min(760px, 92vw);
  margin-top: 38px; pointer-events: auto;
  background: var(--vscode-editorWidget-background, #252526);
  border: 1px solid var(--vscode-editorWidget-border, #454545); border-radius: 6px;
  box-shadow: 0 6px 24px rgba(0,0,0,.45); color: var(--vscode-foreground); }
.dialog .dlg-head { display: flex; align-items: center; gap: 6px; padding: 6px 8px;
  cursor: move; user-select: none;
  border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35)); }
.dialog .dlg-title { flex: 1 1 auto; font-weight: 600; }
.dialog .dlg-body { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 8px; }
.dialog input[type=text] { flex: 1 1 220px; min-width: 120px; font: inherit;
  color: var(--vscode-input-foreground); background: var(--vscode-input-background);
  border: 1px solid var(--vscode-input-border, transparent); outline: none; padding: 3px 5px; }
.dialog button { font: inherit; color: var(--vscode-button-foreground, #fff);
  background: var(--vscode-button-background, #0e639c); border: none; padding: 3px 9px; cursor: pointer; }
.dialog button.secondary { color: var(--vscode-button-secondaryForeground, #ccc);
  background: var(--vscode-button-secondaryBackground, #3a3d41); }
.dialog button.on { outline: 2px solid var(--vscode-button-background, #0e639c); }
.dialog button:disabled { opacity: .45; cursor: default; }
.dialog .close { margin-left: auto; } /* keep Close pinned to the right edge */
/* replace row: own full-width line under the search row (flex-basis 100%) */
.dialog .dlg-replace { display: flex; flex: 1 1 100%; gap: 6px; align-items: center; }
.dialog .count { min-width: 70px; white-space: nowrap; flex: none; color: var(--vscode-editorInfo-foreground, #3794ff);
  font-size: max(12px, var(--vscode-editor-font-size, 13px)); }
.dialog .chk { display: inline-flex; align-items: center; gap: 4px;
  font-size: max(12px, var(--vscode-editor-font-size, 13px)); white-space: nowrap; }
/* centered toasts (drag a toast to move it; it disappears after 3 s) */
#toastLayer { position: fixed; inset: 0; display: flex; flex-direction: column; gap: 8px;
  align-items: center; justify-content: center; pointer-events: none; z-index: 30; }
.toast { position: relative; pointer-events: auto; max-width: min(520px, 80vw);
  padding: 8px 12px; border-radius: 6px; cursor: move; user-select: none;
  background: var(--vscode-editorWidget-background, #252526);
  color: var(--vscode-foreground);
  border: 1px solid var(--vscode-editorWidget-border, #454545);
  box-shadow: 0 6px 24px rgba(0,0,0,.45); }
.toast.warn { border-color: var(--vscode-editorWarning-foreground, #cca700); }
.toast.error { border-color: var(--vscode-errorForeground, #f48771); }
/* T8a: binary (hex) visual parity with hexfile, scoped strictly to body.binary
   so the text-mode selectors above stay untouched. The mode class is toggled
   by the webview from init/config messages. */
body.binary { font-family: var(--vscode-editor-font-family, Consolas, monospace); }
/* K8: binary buttons stay visually identical to text mode — same square
   outline look and category colors; unclassified buttons use the plain frame. */
body.binary #toolbar button:not(.mode-toggle):not(.cat-edit):not(.cat-copy) {
  font: inherit; padding: 2px 9px; border-radius: 0; cursor: pointer;
  background: transparent; color: var(--vscode-foreground);
  border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.6)); }
body.binary #toolbar button.on { outline: 1px solid var(--vscode-focusBorder, #007fd4); font-weight: 600; }
body.binary #toolbar button.dirty { background: transparent;
  color: var(--vscode-editorWarning-foreground, #cca700); font-weight: 600; outline: none;
  border-color: var(--vscode-editorWarning-foreground, #cca700); }
/* K8: labels/badges are pills (rounded, backed) in both modes. */
body.binary #toolbar .mode, body.binary #toolbar .enc-label {
  font-size: max(12px, var(--vscode-editor-font-size, 13px)); opacity: 1; margin-left: 2px;
  padding: 1px 9px; border-radius: 9px;
  background: var(--vscode-button-secondaryBackground, #3a3d41); }
body.binary #toolbar .enc-label { color: var(--vscode-descriptionForeground, #888); }
body.binary #toolbar .mode { color: var(--vscode-foreground); }
body.binary #toolbar .mode.dirty { color: var(--vscode-editorWarning-foreground, #cca700); }
body.binary #toolbar select { font: inherit; padding: 1px 2px; }
/* K7: the bottom bar stays hidden in binary mode too — the segmented info
   (size/encoding/row/offset/selection) lives in the top toolbar status. */
body.binary #status { display: none; }
/* Rows above the shared .row rule get no change: only the binary grid adopts
   hexfile's 20px fallback, palette and spacing. */
body.binary .row { height: var(--row-h, 20px); line-height: var(--unit-row-h, 20px); }
body.binary .row .ln { color: var(--vscode-editorLineNumber-foreground, #7a8290); }
body.binary .row .hex { color: var(--vscode-editor-foreground, #d4d4d4); }
body.binary .row .ascii { margin-left: 16px; color: var(--vscode-terminal-ansiCyan, #4ec9b0); }
body.binary .cell { width: 2ch; text-align: center; margin-right: 1ch; }
body.binary .cell.gap { margin-right: 2ch; }
body.binary .acell { width: 1ch; text-align: center; }
/* K3: placeholder (not-yet-fetched) cells drop to a faint gray so the
   fill-in swap no longer flashes, yet stays recognizable as placeholder. */
body.binary .cell.empty, body.binary .acell.empty { opacity: 0.22;
  background: rgba(127,127,127,0.10); }
body.binary .cell.mod, body.binary .acell.mod { color: #f66; font-weight: 600; }
body.binary .cell.hit, body.binary .acell.hit {
  outline: 1px solid var(--vscode-editor-findMatchHighlightBorder, #d60); }
body.binary .cell.cur, body.binary .acell.cur { outline: 1px solid var(--vscode-focusBorder); }
/* K6: read-only browsing cursor — same cell, softer dashed frame so it never
   reads as an editing caret. */
body.binary .cell.cur.ro, body.binary .acell.cur.ro {
  outline: 1px dashed var(--vscode-focusBorder, #007fd4); }
/* T8b: binary context menu (DOM created lazily by the webview; hexfile parity) */
body.binary #ctxmenu { position: fixed; z-index: 30; display: none; min-width: 140px; padding: 4px 0;
  border-radius: 3px; font-size: 12px;
  background: var(--vscode-menu-background, #252526);
  color: var(--vscode-menu-foreground, #ccc);
  border: 1px solid var(--vscode-menu-border, #454545);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4); }
body.binary #ctxmenu .mi { padding: 3px 14px; cursor: pointer; white-space: nowrap; }
body.binary #ctxmenu .mi:hover { background: var(--vscode-menu-selectionBackground, #094771);
  color: var(--vscode-menu-selectionForeground, #fff); }
`;

interface PreparedModeResources {
  readonly reader: ChunkReader;
  readonly indexer: LineIndexer | undefined;
  readonly encoding: TextEncoding;
  readonly headSample: Buffer;
  readonly openedSize: number;
  readonly openedMtimeMs: number;
  readonly encodingSetting: EncodingSetting;
  readonly configEncoding: EncodingSetting;
  readonly settingInitialized: boolean;
}

interface ModeSnapshot {
  readonly binaryMode: boolean;
  readonly reader: ChunkReader | undefined;
  readonly indexer: LineIndexer | undefined;
  readonly encoding: TextEncoding;
  readonly encodingSetting: EncodingSetting;
  readonly configEncoding: EncodingSetting;
  readonly settingInitialized: boolean;
  readonly headSample: Buffer;
  readonly openedSize: number;
  readonly openedMtimeMs: number;
  readonly wordWrap: boolean;
  readonly wrapLines: number;
  readonly initialByteOffset: number | undefined;
  readonly initialOffsetEstimated: boolean;
  readonly hits: SearchHit[];
  readonly hitsTruncated: boolean;
  readonly lastSearch: { needle: string; caseSensitive: boolean } | undefined;
  readonly searchGen: number;
  readonly replaceBusy: boolean;
  readonly editEnabled: boolean;
  readonly hexSelection: { anchor: number; focus: number } | undefined;
  readonly html: string;
  readonly title: string;
}

export class BigFileViewerPanel {
  readonly uri: vscode.Uri;
  disposed = false; // ctor-failure signal for createOrShow
  private readonly panel: vscode.WebviewPanel;
  private readonly context: vscode.ExtensionContext;
  private readonly S: BigFileStrings;
  private readonly disposables: { dispose(): void }[] = [];
  private config: ViewerConfig;
  /** Persisted zoom: 0 = follow the theme editor font size, else explicit px. */
  private userFontPx = 0;

  private reader!: ChunkReader;
  private indexer!: LineIndexer;
  private encodingSetting: EncodingSetting = 'auto';
  /** False until the first openFile seeded `encodingSetting` from config. */
  private settingInitialized = false;
  /** Last `viewbigfile.encoding` value read from settings (hot-switch diffing). */
  private configEncoding: EncodingSetting = 'auto';
  private encoding: TextEncoding = 'utf8';
  /** Head sample (up to 64 KB) — re-resolves 'auto' and BOM skips. */
  private headSample: Buffer = Buffer.alloc(0);
  private syntaxHighlight = true;
  private language = 'plain';
  private tabSize = 4;
  private wordWrap = false;
  private wrapLines = 0;
  /** Last settings values; a toolbar toggle must survive unrelated config saves. */
  private configWordWrap = false;
  private configWrapLines = 0;
  /** Session wrap state preserved across same-panel binary ↔ text switches. */
  private savedTextWordWrap = false;
  private savedTextWrapLines = 0;
  private openedSize = 0;
  private openedMtimeMs = 0;

  private readonly session = new EditSession();
  private readonly overlay = new Map<number, string>(); // line → edited text
  /** Line → offsets of every pending patch covering it: one whole-line edit
   * patch, or several replace patches (T2). Cleared wholesale on re-edit. */
  private readonly linePatchOffset = new Map<number, number[]>();
  private editEnabled = false;

  // ---- binary (hex) mode (T5b) ----
  /** True when this panel renders fixed bytesPerRow hex rows instead of lines.
   * Mutable: the same webview panel switches modes in place (T12a). */
  private binaryMode: boolean;
  /** Hex columns per row (viewbigfile.binary.bytesPerRow: 8|16|32). */
  private bytesPerRow: number;
  /** Bytes per group (viewbigfile.binary.bytesPerGroup: 1|2|4|8). */
  private bytesPerGroup: ReturnType<typeof parseBytesPerGroup>;
  /** Pending byte overwrites (hexfile's HexEditorState; save patches in place). */
  private readonly hexEdits = new HexEditorState();
  /** Session-memory selection [anchor, focus] in absolute byte offsets. */
  private hexSelection: { anchor: number; focus: number } | undefined;

  private searchGen = 0;
  /** Generation bumped on mode switch/dispose: stale replace/edit continuations
   * from an old mode must not mutate the new mode's session or flags. */
  private modeGen = 0;
  private hits: SearchHit[] = [];
  /** Mirrors the webview's "truncated" flag for the last completed search. */
  private hitsTruncated = false;
  /** Needle/options of the last UI search — replace-all re-scans with them. */
  private lastSearch: { needle: string; caseSensitive: boolean } | undefined;
  /** True while a replace-all is running: save and further replaces must wait. */
  private replaceBusy = false;
  /** True while a save is running (backup gate prompt included): replaces and
   * re-entrant saves must wait, or they interleave with the patch snapshot,
   * the session clear and the reopen — a torn file lands on disk. */
  private saveBusy = false;
  /** Serialized inline line commits: a mode switch waits for them before
   * judging dirty/saving, so it cannot run ahead of the last editLine. */
  private editChain: Promise<void> = Promise.resolve();
  /** Re-entrancy guard: rapid double clicks must not prompt/switch twice. */
  private modeSwitchBusy = false;
  /** Mode-switch viewport offset (init carries it to the webview on re-init). */
  private initialByteOffset: number | undefined;
  /** True when initialByteOffset is an index estimate (target must label it). */
  private initialOffsetEstimated = false;
  /** Exact text-side viewport offset remembered while the panel is in binary
   * mode, so text→hex→text round trips return to the same line instead of
   * drifting upward by one line when the line start is not row-aligned. */
  private textReturnHint: { offset: number; binaryRowStart: number } | undefined;
  /** Original-coordinate offsets of hits already replaced (idempotency). */
  private readonly replacedOffsets = new Set<number>();
  /** Line → cumulative char delta replace patches contributed to the overlay
   * text; a value here marks the line as replace-owned (not user-edited). */
  private readonly replaceLineDelta = new Map<number, number>();

  private html = '';
  private webviewReady = false;
  private firstDataSent = false;
  /** Timestamp of the last posted scanProgress (throttle <=20Hz). */
  private lastScanProgressAt = 0;
  private readyPromise: Promise<void>;
  private resolveReady!: () => void;
  /** T11a text probe waiters live on the dev-only prototype hook so production
   * bundles keep no probe state fields at all. */

  constructor(
    uri: vscode.Uri,
    context: vscode.ExtensionContext,
    config: ViewerConfig,
    binary = false,
    initialByteOffset?: number,
    viewColumn?: vscode.ViewColumn,
  ) {
    this.uri = uri;
    this.context = context;
    this.config = config;
    this.binaryMode = binary;
    this.initialByteOffset =
      typeof initialByteOffset === 'number' &&
      Number.isFinite(initialByteOffset) &&
      initialByteOffset >= 0
        ? Math.floor(initialByteOffset)
        : undefined;
    this.bytesPerRow = config.binaryBytesPerRow;
    this.bytesPerGroup = parseBytesPerGroup(config.binaryBytesPerGroup);
    this.syntaxHighlight = config.syntaxHighlight !== false;
    const cfgWrap = config.wordWrap === true;
    const cfgWrapLines = Math.max(0, Math.min(100, Math.floor(config.wrapLines || 0)));
    this.configWordWrap = cfgWrap;
    this.configWrapLines = cfgWrapLines;
    this.savedTextWordWrap = cfgWrap;
    this.savedTextWrapLines = cfgWrapLines;
    // Binary rows are fixed hex slices: wrap/horizontal-text concepts do not
    // apply, and the webview keys its whole layout off wordWrap being false.
    this.wordWrap = binary ? false : cfgWrap;
    this.wrapLines = binary ? 0 : cfgWrapLines;
    this.language = detectLanguage(path.basename(uri.fsPath));
    this.tabSize = readEditorTabSize();
    this.S = loadStrings(vscode.env.language);
    const savedFont = sessionFontPx !== undefined ? sessionFontPx : context.globalState.get<number>(FONT_SIZE_KEY, 0);
    this.userFontPx = isValidFontPx(savedFont) ? savedFont : 0;
    this.readyPromise = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    this.panel = vscode.window.createWebviewPanel(
      'viewbigfile.viewer',
      this.panelTitle(),
      viewColumn ?? vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    this.attachHost();
    this.buildHtml();
    if (!this.openFile()) {
      this.panel.dispose(); // triggers disposeInternal
    }
  }

  private panelTitle(): string {
    return this.binaryMode
      ? this.S.binaryTitle(path.basename(this.uri.fsPath))
      : path.basename(this.uri.fsPath);
  }

  /** (Re)attach host-side listeners; paired with teardownHost() on mode switch. */
  private attachHost(): void {
    this.disposables.push(
      this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m)),
      this.panel.onDidChangeViewState((e) => {
        if (this.disposed) return;
        const isActive = e.webviewPanel.active;
        activePanel = isActive ? this : undefined;
        void vscode.commands.executeCommand('setContext', 'viewbigfileViewerFocused', isActive);
      }),
      this.panel.onDidDispose(() => this.disposeInternal()),
    );
  }

  private teardownHost(): void {
    for (const d of this.disposables.splice(0)) {
      try {
        d.dispose();
      } catch {
        /* already disposed */
      }
    }
  }

  private resetReadyForNewWebview(): void {
    // The old readyPromise is intentionally left pending: nothing awaits
    // getReady() across a mode switch (openPanel resolves it before switching;
    // integration checks poll waitSamePanelMode), and disposeInternal resolves
    // the live promise so real waiters cannot hang. Resolving it here would
    // wake waiters before the replacement webview has even sent `ready`.
    this.webviewReady = false;
    this.firstDataSent = false;
    this.readyPromise = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
  }

  // ---- lifecycle ----

  reveal(): void {
    if (!this.disposed) this.panel.reveal();
  }

  /** Close every live panel (integration-test cleanup: Windows keeps fds locked otherwise). */
  static disposeAll(): void {
    for (const p of panels.values()) p.dispose();
    panels.clear();
  }

  dispose(): void {
    this.panel.dispose();
  }

  private disposeInternal(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.searchGen++; // stop any in-flight search callbacks
    this.modeGen++; // stop any in-flight replace/switch continuations
    // A mode-switch replacement may already have registered a fresh panel for
    // this uri — only remove ourselves (dispose can land after the swap).
    if (panels.get(this.uri.toString()) === this) panels.delete(this.uri.toString());
    if (activePanel === this) {
      activePanel = undefined;
      void vscode.commands.executeCommand('setContext', 'viewbigfileViewerFocused', false);
    }
    void vscode.commands.executeCommand('setContext', 'viewbigfileEditable', false);
    this.indexer?.cancel();
    try {
      this.reader?.close();
    } catch {
      /* fd may already be gone after a rewrite */
    }
    this.teardownHost();
    if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__) {
      const state = (
        this as unknown as {
          __textProbePending?: Map<
            number,
            { resolve: (p: TextProbeSnapshot) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
          >;
        }
      ).__textProbePending;
      if (state) {
        for (const [, p] of state) {
          clearTimeout(p.timer);
          p.reject(new Error('text probe disposed'));
        }
        state.clear();
      }
    }
    this.resolveReady(); // never leave the test bridge hanging
  }

  private prepareModeResources(binary: boolean): PreparedModeResources {
    const st = fs.statSync(this.uri.fsPath);
    if (!st.isFile()) throw new Error('not a regular file');
    const reader = new ChunkReader(this.uri.fsPath);
    try {
      const headSample = this.readHeadSampleFrom(st.size);
      const settingInitialized = this.settingInitialized;
      const encodingSetting = settingInitialized
        ? this.encodingSetting
        : parseEncodingSetting(this.config.encoding);
      const configEncoding = settingInitialized ? this.configEncoding : encodingSetting;
      const encoding = encodingSetting === 'auto'
        ? resolveAutoEncoding(headSample)
        : encodingSetting;
      let indexer: LineIndexer | undefined;
      if (!binary) {
        indexer = new LineIndexer(reader, encoding, {
          bomLength: bomLengthFor(headSample, encoding),
        });
      }
      return {
        reader,
        indexer,
        encoding,
        headSample,
        openedSize: st.size,
        openedMtimeMs: st.mtimeMs,
        encodingSetting,
        configEncoding,
        settingInitialized: true,
      };
    } catch (e) {
      try {
        reader.close();
      } catch {
        /* ignore */
      }
      throw e;
    }
  }

  private startIndexer(idx: LineIndexer): void {
    idx.startScan((p: ScanProgress) => this.onScanProgress(p, idx));
  }

  private openFile(): boolean {
    try {
      // Replace any previous reader: a leaked fd locks rename-over-target on Windows.
      this.indexer?.cancel();
      const oldReader = this.reader;
      const prep = this.prepareModeResources(this.binaryMode);
      try {
        oldReader?.close();
      } catch {
        /* first open: not constructed yet */
      }
      this.indexer = undefined as unknown as LineIndexer;
      this.reader = prep.reader;
      this.indexer = prep.indexer as LineIndexer;
      this.encoding = prep.encoding;
      this.headSample = prep.headSample;
      this.openedSize = prep.openedSize;
      this.openedMtimeMs = prep.openedMtimeMs;
      this.encodingSetting = prep.encodingSetting;
      this.configEncoding = prep.configEncoding;
      this.settingInitialized = prep.settingInitialized;
      if (prep.indexer) this.startIndexer(prep.indexer);
      return true;
    } catch (e) {
      void vscode.window.showErrorMessage(this.S.openFailed(String(e)));
      return false;
    }
  }

  /** First 64 KB: BOM detection, UTF-16 parity, UTF-8 validation sample. */
  private readHeadSampleFrom(size: number): Buffer {
    const fd = fs.openSync(this.uri.fsPath, 'r');
    try {
      const len = Math.min(64 * 1024, Math.max(0, size));
      const b = Buffer.alloc(len);
      const n = len > 0 ? fs.readSync(fd, b, 0, len, 0) : 0;
      return b.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  }

  private onScanProgress(p: ScanProgress, source: LineIndexer): void {
    // An old indexer may still be draining after an encoding switch; never let
    // its progress overwrite the live indexer's numbers.
    if (this.disposed || source !== this.indexer) return;
    // Throttle intermediate progress to <=20Hz (T12b #7): each message used to
    // trigger a full relayout/render. The final scanDone report always lands.
    const now = Date.now();
    const finalReport = this.indexer.scanDone;
    if (!finalReport && now - this.lastScanProgressAt < SCAN_PROGRESS_MIN_INTERVAL_MS) return;
    this.lastScanProgressAt = now;
    this.post({
      type: 'scanProgress',
      bytesDone: p.bytesDone,
      totalBytes: p.totalBytes,
      lines: p.lines,
      totalLines: this.indexer.totalLines,
      maxLineBytes: p.maxLineBytes,
      scanDone: this.indexer.scanDone,
    });
  }

  private buildHtmlDocument(): string {
    const nonce = crypto.randomUUID();
    let bundle = '';
    try {
      bundle = fs.readFileSync(path.join(this.context.extensionPath, 'out', 'webview.bundle.js'), 'utf8');
    } catch {
      // dev tree without `npm run compile` — webview stays blank but host and
      // test bridge keep working; packaged vsix always ships the bundle
    }
    const csp = `default-src 'none'; style-src ${this.panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>${CSS}</style>
</head>
<body>
<div id="toolbar"></div>
<div id="scroller" tabindex="0"><div id="spacer"></div><div id="rows"></div></div>
<div id="status"></div>
<div id="dialogLayer"></div>
<div id="toastLayer"></div>
<script nonce="${nonce}">${bundle}</script>
</body>
</html>`;
  }

  private buildHtml(): void {
    this.html = this.buildHtmlDocument();
    this.panel.webview.html = this.html;
  }

  // ---- message handling ----

  private post(msg: unknown): void {
    if (this.disposed) return;
    void this.panel.webview.postMessage(msg);
  }

  private onMessage(e: unknown): void {
    if (this.disposed) return;
    if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__) {
      const rawType = (e as { type?: string } | null)?.type;
      if (rawType === 'textProbeResult') {
        const p = e as TextProbeSnapshot;
        const state = (
          this as unknown as {
            __textProbePending?: Map<
              number,
              { resolve: (p: TextProbeSnapshot) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
            >;
          }
        ).__textProbePending;
        const waiter = state?.get(p.seq);
        if (waiter) {
          clearTimeout(waiter.timer);
          state?.delete(p.seq);
          waiter.resolve(p);
        }
        return;
      }
      if (rawType === 'webviewProbe') {
        const resolvers = (
          this as unknown as { __webviewProbeResolvers?: ((p: WebviewProbeMsg) => void)[] }
        ).__webviewProbeResolvers;
        if (resolvers) for (const resolve of resolvers.splice(0)) resolve(e as WebviewProbeMsg);
        return;
      }
    }
    const m = e as WebviewToHostMsg | ReplaceOneMsg | ReplaceAllMsg | BinaryWebviewToHostMsg;
    switch (m.type) {
      case 'ready':
        this.webviewReady = true;
        {
          const init = this.initMsg();
          // Consume the one-shot switch offset so a host-driven webview reload
          // starts at the top instead of jumping back to an old location.
          this.initialByteOffset = undefined;
          this.initialOffsetEstimated = false;
          this.post(init);
          // A rollback re-inits the old mode's webview html; replay the
          // restored hit list so search results/highlights survive (the active
          // hit marker itself is reset).
          if (this.hits.length > 0) {
            this.post({ type: 'searchDone', hits: this.hits, truncated: this.hitsTruncated });
          }
        }
        this.checkReady();
        break;
      case 'reqLines': {
        if (this.binaryMode || (m.mode !== undefined && m.mode !== 'text')) break;
        const sliceChars = this.clampSliceChars((m as { sliceChars?: number }).sliceChars);
        // Generation guards (T12b P1-11): the host epoch (modeGen) drops
        // replies whose serving raced an encoding/mode change, and the
        // webview's own epoch is echoed back so a stale webview's reply
        // cannot repaint a reset cache.
        const hostGen = this.modeGen;
        const webviewGen = (m as { gen?: unknown }).gen;
        void this.serveLines(m.firstLine, m.count, sliceChars)
          .then((msg) => {
            if (this.disposed || this.binaryMode || this.modeGen !== hostGen) return;
            if (typeof webviewGen === 'number') (msg as LinesMsg).gen = webviewGen;
            this.post(msg);
            this.firstDataSent = true;
            this.checkReady();
          })
          .catch((e: unknown) => {
            // Never swallow a failed batch: an empty error reply lets the
            // webview clear its in-flight window and retry instead of staying
            // permanently blank.
            if (this.disposed || this.binaryMode || this.modeGen !== hostGen) return;
            this.post({
              type: 'lines',
              firstLine: Math.max(0, Math.floor(Number(m.firstLine) || 0)),
              lines: [],
              totals: [],
              offsets: [],
              totalLines: this.indexer?.totalLines ?? 0,
              scanDone: this.indexer?.scanDone ?? false,
              error: e instanceof Error ? e.message : String(e),
              ...(typeof webviewGen === 'number' ? { gen: webviewGen } : {}),
            });
          });
        break;
      }
      case 'reqRows':
        if (!this.binaryMode || (m.mode !== undefined && m.mode !== 'binary')) break;
        void this.serveRows(m.firstRow, m.count)
          .then((msg) => {
            this.post(msg);
            this.firstDataSent = true;
            this.checkReady();
          })
          .catch(() => {
            // A silent swallow leaves the webview's inflight key set forever —
            // its viewport would blank out and never re-request. An empty
            // batch still clears the key (reader swapped mid-save → the next
            // render refetches the window).
            if (this.disposed) return;
            this.post({
              type: 'rows',
              firstRow: Math.max(0, Math.floor(m.firstRow)),
              rows: [],
              totalRows: this.totalBinaryRows(),
              size: this.reader.size,
              bytesPerRow: this.bytesPerRow,
            });
          });
        break;
      case 'selectionChanged':
        // Session-memory selection (hexfile convention): pointer/keyboard
        // state stays in the webview; the host only needs the range.
        if (
          Number.isFinite(m.anchor) && Number.isFinite(m.focus) &&
          m.anchor >= 0 && m.focus >= 0 && m.anchor < 2 ** 53 && m.focus < 2 ** 53
        ) {
          this.hexSelection = { anchor: Math.floor(m.anchor), focus: Math.floor(m.focus) };
        } else {
          this.hexSelection = undefined;
        }
        break;
      case 'copyRequest':
        void this.copySelection(m.format === 'text' ? 'text' : 'hex');
        break;
      case 'cutRequest':
        void this.cutSelection();
        break;
      case 'pasteRequest':
        void this.pasteClipboard();
        break;
      case 'undo':
        this.handleBinaryUndo();
        break;
      case 'editByte':
        this.handleEditByte(m.offset, m.value);
        break;
      case 'gotoOffsetRequest':
        if (!this.binaryMode || (m.mode !== undefined && m.mode !== 'binary')) break;
        this.gotoBinaryOffset(m.offset);
        break;
      case 'reqLinesAtOffset':
        if (this.binaryMode || (m.mode !== undefined && m.mode !== 'text')) break;
        if (
          m.initialLocate === true &&
          !this.binaryMode &&
          this.indexer &&
          !this.indexer.scanDone &&
          !this.indexer.isOffsetScanned(m.offset)
        ) {
          const line = this.indexer.estimateLineAtOffset(m.offset);
          this.post({
            type: 'initialEstimate',
            offset: m.offset,
            line,
            totalLines: this.indexer.totalLines,
          });
          this.firstDataSent = true;
          this.checkReady();
          break;
        }
        {
          // Same epoch guards as reqLines (T12b P1-11): a reply served after an
          // encoding/mode swap must never repaint the other epoch's cache.
          const hostGen = this.modeGen;
          const webviewGen = (m as { gen?: unknown }).gen;
          void this.serveLinesAtOffset(m.offset, m.count, this.clampSliceChars(m.sliceChars))
            .then((msg) => {
              if (this.disposed || this.binaryMode || this.modeGen !== hostGen) return;
              if (typeof webviewGen === 'number') (msg as LinesMsg).gen = webviewGen;
              this.post(msg);
              this.firstDataSent = true;
              this.checkReady();
            })
            .catch((e: unknown) => {
              if (this.disposed || this.binaryMode || this.modeGen !== hostGen) return;
              this.post({
                type: 'lines',
                firstLine: 0,
                lines: [],
                totals: [],
                offsets: [],
                totalLines: this.indexer?.totalLines ?? 0,
                scanDone: this.indexer?.scanDone ?? false,
                error: e instanceof Error ? e.message : String(e),
                ...(typeof webviewGen === 'number' ? { gen: webviewGen } : {}),
              });
            });
        }
        break;
      case 'lineOffsetRequest':
        if (this.binaryMode || (m.mode !== undefined && m.mode !== 'text')) break;
        void this.serveLineOffset(m.line);
        break;
      case 'search': {
        // Binary mode adds an explicit hexMode flag (BinarySearchExtras on the
        // shared search message); the text path ignores it entirely.
        const extra = m as typeof m & BinarySearchExtras;
        void this.runSearch(m.needle, m.caseSensitive, this.binaryMode && extra.hexMode === true);
        break;
      }
      case 'searchNext':
        void this.jumpHit(m.fromOffset, 1);
        break;
      case 'searchPrev':
        void this.jumpHit(m.fromOffset, -1);
        break;
      case 'replaceOne':
        void this.handleReplaceOne(m.index, m.replacement);
        break;
      case 'replaceAll':
        void this.handleReplaceAll(m.replacement);
        break;
      case 'editToggle':
        void this.toggleEdit();
        break;
      case 'editLine':
        this.queueEditLine(m.line, m.newContent);
        break;
      case 'save':
        void this.handleSave();
        break;
      case 'toggleMode':
        void this.handleToggleModeRequest(
          m.target,
          m.topByteOffset,
          m.topLine,
          m.topLineInnerOffset,
          m.topByteOffsetExact,
        );
        break;
      case 'copyText':
        // webview clipboard access is unreliable — always via the host
        void vscode.env.clipboard.writeText(m.text);
        break;
      case 'reqLineSlice':
        if (this.binaryMode || (m.mode !== undefined && m.mode !== 'text')) break;
        void this.serveLineSlice(m.id, m.line, m.charStart, m.charCount, m.gen);
        break;
      case 'copyRangeText':
        if (this.binaryMode) break;
        void this.copyRangeText(m).catch(() => undefined);
        break;
      case 'setEncoding':
        this.setEncoding(m.setting);
        break;
      case 'gotoLineRequest':
        // 0-based from the webview dialog; clamp to the known line range
        this.gotoLine(m.line);
        break;
      case 'setWordWrap':
        this.setWordWrap(m.enabled === true);
        break;
      case 'setFontSize': {
        // fail-closed: a malformed size must never reach globalState
        if (!isValidFontPx(m.size)) break;
        this.userFontPx = m.size;
        sessionFontPx = m.size;
        persistFontPx(this.context, m.size);
        // every open viewer shares the persisted zoom — keep them in sync
        forEachPanel((p) => {
          if (p === this) return;
          p.userFontPx = m.size;
          p.post({ type: 'fontSize', size: m.size });
        });
        break;
      }
    }
  }

  /** Binary-mode extras riding on the frozen init/reload/config messages. */
  private binaryExtras(): { mode: 'text' | 'binary'; bytesPerRow: number; bytesPerGroup: number } {
    return {
      mode: this.binaryMode ? 'binary' : 'text',
      bytesPerRow: this.bytesPerRow,
      bytesPerGroup: this.bytesPerGroup,
    };
  }

  /** Total hex rows for the current file size (binary mode's virtual "lines"). */
  private totalBinaryRows(): number {
    return totalRowsFor(this.reader?.size ?? 0, this.bytesPerRow);
  }

  private initMsg(): InitMsg {
    return {
      type: 'init',
      size: this.reader.size,
      encoding: this.encoding,
      encodingSetting: this.encodingSetting,
      encodingOptions: encodingOptions(this.S.auto),
      totalLines: this.binaryMode ? this.totalBinaryRows() : this.indexer.totalLines,
      scanDone: this.binaryMode ? true : this.indexer.scanDone,
      maxLineDisplayChars: Math.floor(this.config.maxLineDisplayChars),
      maxLineBytes: this.indexer?.maxLineBytes ?? 0,
      tabSize: this.tabSize,
      syntaxHighlight: this.syntaxHighlight,
      language: this.language,
      wordWrap: this.wordWrap,
      wrapLines: this.wrapLines,
      editMode: this.editEnabled,
      dirty: this.session.dirty,
      fontSize: this.userFontPx,
      strings: webviewStrings(this.S),
      ...(this.initialByteOffset !== undefined ? { initialByteOffset: this.initialByteOffset } : {}),
      ...(this.initialOffsetEstimated ? { initialOffsetEstimated: true } : {}),
      ...this.binaryExtras(),
    } as InitMsg;
  }

  private reloadMsg(): ReloadMsg {
    return {
      type: 'reload',
      size: this.reader.size,
      encoding: this.encoding,
      encodingSetting: this.encodingSetting,
      encodingOptions: encodingOptions(this.S.auto),
      totalLines: this.binaryMode ? this.totalBinaryRows() : this.indexer.totalLines,
      scanDone: this.binaryMode ? true : this.indexer.scanDone,
      maxLineBytes: this.indexer?.maxLineBytes ?? 0,
      tabSize: this.tabSize,
      syntaxHighlight: this.syntaxHighlight,
      language: this.language,
      wordWrap: this.wordWrap,
      wrapLines: this.wrapLines,
      ...this.binaryExtras(),
    } as ReloadMsg;
  }

  private checkReady(): void {
    if (this.webviewReady && this.firstDataSent) this.resolveReady();
  }

  private maxChars(): number {
    const v = Math.floor(this.config.maxLineDisplayChars);
    if (!Number.isFinite(v) || v <= 0) return 0; // 0 = unlimited display (R6)
    return Math.max(16, v);
  }

  private clipText(s: string): string {
    const max = this.maxChars();
    if (max === 0) return s;
    return s.length > max ? s.slice(0, max) : s;
  }

  private clampSliceChars(raw: unknown): number | undefined {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return Math.max(MIN_SLICE_CHARS, Math.min(MAX_SLICE_CHARS, Math.floor(n)));
  }

  private async serveLines(firstLine: number, count: number, sliceChars?: number): Promise<LinesMsg> {
    if (this.maxChars() === 0) {
      const sliced = await this.indexer.getLinesSliced(
        firstLine,
        count,
        sliceChars ?? DEFAULT_INITIAL_SLICE_CHARS,
      );
      return this.toSlicedLinesMsg(sliced);
    }
    const res = await this.indexer.getLines(firstLine, count, this.maxChars());
    return this.toLinesMsg(res);
  }

  private async serveLinesAtOffset(
    offset: number,
    count: number,
    sliceChars?: number,
  ): Promise<LinesMsg> {
    if (this.maxChars() === 0) {
      const sliced = await this.indexer.getLinesAtOffsetSliced(
        offset,
        count,
        sliceChars ?? DEFAULT_INITIAL_SLICE_CHARS,
      );
      return this.toSlicedLinesMsg(sliced);
    }
    const res = await this.indexer.getLinesAtOffset(offset, count, this.maxChars());
    return this.toLinesMsg(res);
  }

  /** Resolve a text line's start offset for the webview's pre-switch lookup.
   * Never invents a zero: an unknown line reports offset -1 with exact:false,
   * an estimator value carries exact:false so the target can label it. */
  private async serveLineOffset(line: number): Promise<void> {
    if (!this.indexer || this.binaryMode) {
      this.post({ type: 'lineOffset', line, offset: -1, exact: false });
      return;
    }
    let info: { offset: number; exact: boolean } | undefined;
    try {
      info = await this.indexer.lineOffsetInfo(line);
    } catch {
      info = undefined;
    }
    if (!info || !Number.isFinite(info.offset) || info.offset < 0) {
      this.post({ type: 'lineOffset', line, offset: -1, exact: false });
      return;
    }
    const maxOff = Math.max(0, (this.reader?.size ?? 0) - 1);
    this.post({
      type: 'lineOffset',
      line,
      offset: Math.min(Math.floor(info.offset), maxOff),
      exact: info.exact,
    });
  }

  private toLinesMsg(res: LinesResult): LinesMsg {
    const lines = res.lines.slice();
    const totals = res.totals.slice();
    for (let i = 0; i < lines.length; i++) {
      const edited = this.overlay.get(res.firstLine + i);
      if (edited !== undefined) {
        lines[i] = this.clipText(edited);
        totals[i] = edited.length;
      }
    }
    return {
      type: 'lines',
      firstLine: res.firstLine,
      lines,
      totals,
      offsets: res.offsets,
      totalLines: this.indexer.totalLines,
      scanDone: this.indexer.scanDone,
    };
  }

  private toSlicedLinesMsg(res: SlicedLinesResult): LinesMsg {
    const lines = res.lines.slice();
    const totals = res.totals.slice();
    const partial = res.partial.slice();
    const contentBytes = res.contentBytes.slice();
    const totalEstimated = res.totalEstimated ? res.totalEstimated.slice() : undefined;
    for (let i = 0; i < lines.length; i++) {
      const edited = this.overlay.get(res.firstLine + i);
      if (edited !== undefined) {
        // Edited lines live in memory in full: never slice them.
        lines[i] = edited;
        totals[i] = edited.length;
        partial[i] = false;
        contentBytes[i] = this.encodeText(edited).length;
        if (totalEstimated) totalEstimated[i] = false;
      }
    }
    return {
      type: 'lines',
      firstLine: res.firstLine,
      lines,
      totals,
      offsets: res.offsets,
      totalLines: this.indexer.totalLines,
      scanDone: this.indexer.scanDone,
      partial,
      contentBytes,
      ...(totalEstimated ? { totalEstimated } : {}),
    };
  }

  /** On-demand slice service for long lines (R6). */
  private async serveLineSlice(
    id: number,
    line: number,
    charStart: number,
    charCount: number,
    gen?: number,
  ): Promise<void> {
    if (this.disposed || this.binaryMode || !this.indexer) return;
    const modeGen = this.modeGen;
    const echo = typeof gen === 'number' && Number.isFinite(gen) ? { gen } : {};
    const s = Math.max(0, Math.floor(Number(charStart) || 0));
    try {
      const overlay = this.overlay.get(line);
      if (overlay !== undefined) {
        const n = Number.isFinite(charCount) && charCount >= 0 ? Math.floor(charCount) : overlay.length;
        const text = overlay.slice(s, s + n);
        this.post({
          type: 'lineSlice',
          id,
          line,
          charStart: s,
          text,
          total: overlay.length,
          done: s + text.length >= overlay.length,
          totalEstimated: false,
          ...echo,
        });
        return;
      }
      const r = await this.indexer.getLineSlice(line, charStart, charCount);
      if (this.disposed || this.binaryMode || this.modeGen !== modeGen) return;
      this.post({
        type: 'lineSlice',
        id,
        line: r.line,
        charStart: r.charStart,
        text: r.text,
        total: r.total,
        done: r.done,
        ...(r.totalEstimated !== undefined ? { totalEstimated: r.totalEstimated } : {}),
        ...(r.nextOffset >= 0 ? { nextOffset: r.nextOffset } : {}),
        ...echo,
      });
    } catch (e: unknown) {
      if (this.disposed || this.binaryMode || this.modeGen !== modeGen) return;
      this.post({
        type: 'lineSlice',
        id,
        line,
        charStart: s,
        text: '',
        total: -1,
        done: false,
        error: e instanceof Error ? e.message : String(e),
        ...echo,
      });
    }
  }

  /** Assemble the selected character range from full line sources and write it
   * to the clipboard. Sliced endpoint lines expand to their full text when the
   * webview flags them (Ctrl+C must copy the complete line, not the DOM slice).
   * Reads are bounded per line by the remaining copy budget; failures and
   * truncation surface as toasts and never escape as unhandled rejections. */
  private async copyRangeText(m: {
    fromLine: number;
    fromChar: number;
    toLine: number;
    toChar: number;
    expandFrom?: boolean;
    expandTo?: boolean;
  }): Promise<void> {
    if (this.disposed || this.binaryMode || !this.indexer) return;
    try {
      await this.copyRangeTextInner(m);
    } catch (e: unknown) {
      if (this.disposed || this.binaryMode) return;
      this.post({
        type: 'toast',
        text: this.S.copyFailed(e instanceof Error ? e.message : String(e)),
        kind: 'error',
      });
    }
  }

  private async copyRangeTextInner(m: {
    fromLine: number;
    fromChar: number;
    toLine: number;
    toChar: number;
    expandFrom?: boolean;
    expandTo?: boolean;
  }): Promise<void> {
    const totalLines = Math.max(0, this.indexer.totalLines);
    if (totalLines <= 0) return;
    let fromLine = Math.max(0, Math.min(totalLines - 1, Math.floor(m.fromLine)));
    let toLine = Math.max(0, Math.min(totalLines - 1, Math.floor(m.toLine)));
    let fromChar = Math.max(0, Math.floor(m.fromChar) || 0);
    let toChar = Math.max(0, Math.floor(m.toChar) || 0);
    let expandFrom = m.expandFrom === true;
    let expandTo = m.expandTo === true;
    if (fromLine > toLine || (fromLine === toLine && fromChar > toChar)) {
      const tl = fromLine;
      fromLine = toLine;
      toLine = tl;
      const tc = fromChar;
      fromChar = toChar;
      toChar = tc;
      const ef = expandFrom;
      expandFrom = expandTo;
      expandTo = ef;
    }
    const parts: string[] = [];
    let copied = 0;
    let truncated = false;
    let copyCapChars = MAX_COPY_TEXT_CHARS;
    if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__) {
      const ov = (this as unknown as { __copyCapForTest?: number }).__copyCapForTest;
      if (typeof ov === 'number' && ov > 0) copyCapChars = Math.floor(ov);
    }
    for (let line = fromLine; line <= toLine; line++) {
      const isFirst = line === fromLine;
      const isLast = line === toLine;
      const start = isFirst && !expandFrom ? fromChar : 0;
      let count: number;
      if (isFirst && isLast) {
        if (expandTo) count = NUMBER_UNBOUNDED;
        else count = Math.max(0, toChar - start);
      } else if (isLast && !expandTo) {
        count = Math.max(0, toChar);
      } else {
        count = NUMBER_UNBOUNDED;
      }
      const remaining = copyCapChars - copied;
      // Ask for at most one char beyond the remaining budget: enough to know
      // whether the selection was truncated without reading the rest of a
      // huge line into memory.
      const want =
        count === NUMBER_UNBOUNDED ? remaining + 1 : Math.min(count, remaining + 1);
      let text: string;
      let done = true;
      const overlay = this.overlay.get(line);
      if (overlay !== undefined) {
        text = overlay.slice(start, start + want);
        done = start + text.length >= overlay.length;
      } else {
        const r = await this.indexer.getLineSlice(line, start, want);
        text = r.text;
        done = r.done;
      }
      if (text.length > remaining) {
        text = text.slice(0, remaining);
        truncated = true;
      }
      parts.push(text);
      copied += text.length;
      if (count === NUMBER_UNBOUNDED && !done && text.length >= remaining) {
        truncated = true;
      }
      if (copied >= copyCapChars) {
        if (line < toLine) truncated = true;
        break;
      }
    }
    const out = parts.join('\n');
    try {
      await vscode.env.clipboard.writeText(out);
    } catch (e: unknown) {
      if (!this.disposed) {
        this.post({
          type: 'toast',
          text: this.S.copyFailed(e instanceof Error ? e.message : String(e)),
          kind: 'error',
        });
      }
      return;
    }
    if (truncated && !this.disposed) {
      this.post({
        type: 'toast',
        text: this.S.copyTruncated(copyCapChars),
        kind: 'warn',
      });
    }
  }

  // ---- search ----

  private async runSearch(needle: string, caseSensitive: boolean, hexMode = false): Promise<void> {
    if (this.replaceBusy) return; // hit offsets are mutating — search after the replace settles
    if (this.binaryMode) return this.runBinarySearch(needle, hexMode); // byte-domain needle (T5b)
    this.lastSearch = { needle, caseSensitive };
    const hits = await this.searchCore(needle, caseSensitive, true);
    if (hits !== undefined) {
      this.hitsTruncated = hits.length >= MAX_HITS;
      this.post({ type: 'searchDone', hits, truncated: this.hitsTruncated });
    }
  }

  private async searchCore(needle: string, caseSensitive: boolean, ui: boolean): Promise<SearchHit[] | undefined> {
    if (this.disposed) return undefined;
    if (needle.length === 0) return [];
    if (isUtf16(this.encoding) && !caseSensitive) {
      void vscode.window.showErrorMessage(this.S.utf16CaseInsensitive);
      return [];
    }
    const gen = ++this.searchGen;
    const hits: SearchHit[] = [];
    try {
      await searchFile(
        this.reader,
        { needle, caseSensitive, encoding: this.encoding },
        {
          onHit: (offset, length) => hits.push({ offset, length }),
          shouldStop: () => this.disposed || gen !== this.searchGen || hits.length >= MAX_HITS,
          onProgress: (bytesDone, totalBytes) => {
            if (ui && gen === this.searchGen) this.post({ type: 'searchProgress', bytesDone, totalBytes });
          },
        },
      );
    } catch (e) {
      if (gen === this.searchGen && !this.disposed) {
        void vscode.window.showErrorMessage(this.S.searchFailed(String(e)));
      }
      return undefined;
    }
    if (gen !== this.searchGen) return undefined; // superseded
    this.hits = hits;
    return hits;
  }

  private async jumpHit(fromOffset: number, dir: 1 | -1): Promise<void> {
    const arr = this.hits;
    if (this.disposed || arr.length === 0) return;
    let idx = -1;
    if (dir > 0) {
      for (let i = 0; i < arr.length; i++) {
        if (arr[i].offset > fromOffset) {
          idx = i;
          break;
        }
      }
      if (idx < 0) idx = 0; // wrap around
    } else {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].offset < fromOffset) {
          idx = i;
          break;
        }
      }
      if (idx < 0) idx = arr.length - 1; // wrap around
    }
    const h = arr[idx];
    if (this.binaryMode) {
      // Binary hits jump by row: no line index, no decoded mark — the byte
      // offset itself drives both the scroll target and the hit highlight.
      const msg: GotoOffsetMsg = {
        type: 'gotoOffset',
        offset: h.offset,
        length: h.length,
        index: idx,
        total: arr.length,
        line: rowOfByte(h.offset, this.bytesPerRow),
        charStart: 0,
        charEnd: 0,
      };
      this.post(msg);
      return;
    }
    let loc = { line: 0, charStart: 0, charEnd: 0 };
    try {
      loc = await this.locateHit(h);
    } catch {
      /* stale reader (mid-save reload) — jump without a precise mark */
    }
    const msg: GotoOffsetMsg = {
      type: 'gotoOffset',
      offset: h.offset,
      length: h.length,
      index: idx,
      total: arr.length,
      line: loc.line,
      charStart: loc.charStart,
      charEnd: loc.charEnd,
    };
    this.post(msg);
  }

  private async locateHit(h: SearchHit): Promise<{ line: number; charStart: number; charEnd: number }> {
    const r = await this.indexer.getLinesAtOffset(h.offset, 1);
    if (r.lines.length === 0) return { line: 0, charStart: 0, charEnd: 0 };
    const line = r.firstLine;
    if (this.overlay.has(line)) return { line, charStart: 0, charEnd: 0 };
    const lineOff = r.offsets[0];
    const prefixBytes = Math.max(0, Math.min(h.offset - lineOff, 1 << 24));
    const prefix = prefixBytes > 0 ? this.decodeBytes(await this.reader.read(lineOff, prefixBytes)) : '';
    const hitText = h.length > 0 ? this.decodeBytes(await this.reader.read(h.offset, Math.min(h.length, 1 << 24))) : '';
    return { line, charStart: prefix.length, charEnd: prefix.length + hitText.length };
  }

  // ---- search replace (T2) ----

  /** Replaces the webview's current hit, then jumps to the next remaining one.
   * Holds replaceBusy across its awaits — same contract as replace-all — so a
   * second replace or a save cannot interleave with the patch being applied. */
  private async handleReplaceOne(index: number, replacement: string): Promise<void> {
    if (this.disposed || this.replaceBusy || this.modeSwitchBusy) return;
    if (!this.editEnabled) {
      this.post({ type: 'toast', text: this.S.editDisabled, kind: 'warn' });
      return;
    }
    // A save in flight (its backup prompt included) must not race a patch.
    if (this.saveBusy) {
      this.post({ type: 'toast', text: this.S.saveInProgress, kind: 'warn' });
      return;
    }
    const hit = this.hits[index];
    if (!hit || this.replacedOffsets.has(hit.offset)) return;
    const gen = this.modeGen;
    this.replaceBusy = true;
    try {
      await this.replaceOneBusy(hit, replacement, gen);
    } finally {
      if (this.modeGen === gen) this.replaceBusy = false;
    }
  }

  private async replaceOneBusy(hit: SearchHit, replacement: string, gen: number): Promise<void> {
    let insert: Buffer;
    try {
      insert = this.encodeText(replacement);
    } catch (e) {
      this.post({ type: 'toast', text: String(e), kind: 'error' });
      return;
    }
    let r: ReplaceOutcome;
    try {
      r = await this.applyHitReplacements([hit], insert, replacement, gen);
    } catch (e) {
      void vscode.window.showErrorMessage(this.S.replaceFailed(String(e)));
      return;
    }
    if (r.aborted || this.disposed || this.modeGen !== gen) return;
    if (r.replaced === 0) {
      if (r.skipped > 0) this.post({ type: 'toast', text: this.S.replaceSkipped(r.skipped), kind: 'warn' });
      return;
    }
    for (const u of r.updatedLines) {
      this.post({ type: 'lineUpdated', line: u.line, text: this.clipText(u.text), total: u.text.length, byteDelta: u.byteDelta });
    }
    this.post({ type: 'dirty', dirty: this.session.dirty });
    // Consume hits overlapping the replaced range (self-overlapping needles
    // like "aa"): their bytes were rewritten, a second patch would overlap.
    const end = hit.offset + hit.length;
    this.hits = this.hits.filter((h) => h === hit || h.offset + h.length <= hit.offset || h.offset >= end);
    this.post({ type: 'searchDone', hits: this.hits, truncated: this.hitsTruncated });
    await this.jumpHit(hit.offset, 1); // "replace and move to the next match"
  }

  /**
   * Replace-all: rounds of ≤MAX_HITS fresh hits → batch patches, until a scan
   * finds nothing past the processed watermark (a truncated round re-runs).
   * Every round scans the reader (original bytes — session patches are not on
   * disk yet), so hit offsets are stable across rounds.
   */
  private async handleReplaceAll(replacement: string): Promise<void> {
    if (this.disposed || this.replaceBusy || this.modeSwitchBusy) return;
    if (!this.editEnabled) {
      this.post({ type: 'toast', text: this.S.editDisabled, kind: 'warn' });
      return;
    }
    // A save in flight (its backup prompt included) must not race a patch.
    if (this.saveBusy) {
      this.post({ type: 'toast', text: this.S.saveInProgress, kind: 'warn' });
      return;
    }
    const params = this.lastSearch;
    if (!params || params.needle.length === 0) return;
    if (isUtf16(this.encoding) && !params.caseSensitive) {
      void vscode.window.showErrorMessage(this.S.utf16CaseInsensitive);
      return;
    }
    let insert: Buffer;
    try {
      insert = this.encodeText(replacement);
    } catch (e) {
      this.post({ type: 'toast', text: String(e), kind: 'error' });
      return;
    }
    const gen = this.modeGen;
    this.replaceBusy = true;
    this.searchGen++; // cancel any in-flight UI search — hit offsets are about to move
    let total = 0;
    let skipped = 0;
    let watermark = -1; // original-coordinate end of the last processed hit
    try {
      if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__) {
        const gate = (this as unknown as { __replaceGateForTest?: Promise<void> }).__replaceGateForTest;
        if (gate) await gate;
        if (this.disposed || this.modeGen !== gen) return;
      }
      for (;;) {
        // Generation gate before each fresh scan batch: a mode switch/dispose
        // that happened while a chunk was in flight stops the loop cold.
        if (this.disposed || this.modeGen !== gen) return;
        const batch: SearchHit[] = [];
        let batchEnd = -1;
        await searchFile(
          this.reader,
          { needle: params.needle, caseSensitive: params.caseSensitive, encoding: this.encoding },
          {
            onHit: (offset, length) => {
              // Greedy leftmost: drop matches inside an already-kept one and
              // everything replaced earlier (replace-one or a previous round).
              if (offset <= watermark || offset < batchEnd || this.replacedOffsets.has(offset)) return;
              batch.push({ offset, length });
              batchEnd = offset + length;
            },
            shouldStop: () => this.disposed || this.modeGen !== gen || batch.length >= MAX_HITS,
          },
        );
        if (this.disposed || this.modeGen !== gen) return;
        if (batch.length === 0) break;
        // Check again right before mutating: applyHitReplacements validates per
        // patch as well, but skipping the call avoids any work on a stale mode.
        if (this.disposed || this.modeGen !== gen) return;
        const r = await this.applyHitReplacements(batch, insert, replacement, gen);
        if (r.aborted || this.disposed || this.modeGen !== gen) return;
        total += r.replaced;
        skipped += r.skipped;
        const last = batch[batch.length - 1];
        watermark = last.offset + last.length;
        if (batch.length < MAX_HITS) break; // scan reached EOF — nothing left behind
      }
    } catch (e) {
      if (!this.disposed) void vscode.window.showErrorMessage(this.S.replaceFailed(String(e)));
    } finally {
      if (this.modeGen === gen) this.replaceBusy = false;
    }
    if (this.disposed || this.modeGen !== gen) return;
    this.hits = [];
    this.post({ type: 'dirty', dirty: this.session.dirty });
    if (total > 0) this.post(this.reloadMsg()); // repaint every affected line via the overlay
    const text =
      skipped > 0 ? `${this.S.replaceAllDone(total)} · ${this.S.replaceSkipped(skipped)}` : this.S.replaceAllDone(total);
    this.post({ type: 'toast', text, kind: 'info' });
  }

  /**
   * Shared replace core: one original-coordinate patch per hit (patchesForHits)
   * plus the matching overlay text for each affected line, composed in the
   * decoded domain through the existing edit chain (overlay + linePatchOffset).
   * Line offsets are never recomputed here — display shifts ride on
   * replaceLineDelta the same way line edits ride on linePatchOffset.
   */
  private async applyHitReplacements(
    hits: readonly SearchHit[],
    insert: Buffer,
    replacement: string,
    gen: number,
  ): Promise<ReplaceOutcome> {
    const sorted = [...hits].sort((a, b) => a.offset - b.offset);
    const patches = patchesForHits(sorted, insert);
    let replaced = 0;
    let skipped = 0;
    const updatedLines: { line: number; text: string; byteDelta: number }[] = [];
    // Per-line composition state: hits arrive ascending, so consecutive hits
    // on one line are spliced into the same base text (cursor + delta math).
    let line = -1;
    let lineEnd = -1;
    let text = '';
    let charCursor = 0; // original-domain chars of the line consumed up to byteCursor
    let byteCursor = -1; // original-coordinate read cursor inside the line
    let delta = 0; // cumulative char delta prior replacements contributed
    let byteDelta = 0; // cumulative BYTE delta of this line's patches (drives the webview's lineOffsets shift)
    let pendingOffsets: number[] = [];
    let dirty = false;
    let aborted = false;
    const flushLine = (): void => {
      if (!dirty || aborted) return;
      if (this.disposed || this.modeGen !== gen) {
        aborted = true;
        return;
      }
      this.overlay.set(line, text);
      this.linePatchOffset.set(line, pendingOffsets);
      this.replaceLineDelta.set(line, delta);
      updatedLines.push({ line, text, byteDelta });
      dirty = false;
    };
    for (let i = 0; i < sorted.length; i++) {
      // Generation gate before each patch: a mode switch clears the session
      // and swaps the indexer, so an old batch must not keep patching.
      if (this.disposed || this.modeGen !== gen) {
        aborted = true;
        break;
      }
      const hit = sorted[i];
      if (this.replacedOffsets.has(hit.offset)) {
        skipped++;
        continue;
      }
      if (hit.offset < byteCursor || hit.offset >= lineEnd) {
        flushLine();
        const r = await this.indexer.getLinesAtOffset(
          hit.offset,
          1,
          this.maxChars() > 0 ? this.maxChars() : 1,
        );
        const span = r.lines.length > 0 ? await this.indexer.lineSpan(r.firstLine) : undefined;
        if (!span || r.offsets.length === 0) {
          skipped++;
          line = -1;
          lineEnd = -1;
          byteCursor = -1;
          continue;
        }
        line = r.firstLine;
        lineEnd = span.offset + span.contentBytes + span.terminatorBytes;
        const priorDelta = this.replaceLineDelta.get(line);
        if (this.overlay.has(line) && priorDelta === undefined) {
          // The user rewrote this line by hand: original-coordinate hit
          // positions have no meaning inside that text — leave it untouched.
          skipped++;
          line = -1;
          lineEnd = -1;
          byteCursor = -1;
          continue;
        }
        text =
          priorDelta !== undefined && this.overlay.has(line)
            ? (this.overlay.get(line) as string) // base already carries earlier replacements
            : this.decodeBytes(await this.reader.read(span.offset, span.contentBytes));
        charCursor = 0;
        byteCursor = span.offset;
        delta = priorDelta ?? 0;
        byteDelta = 0;
        pendingOffsets = [...(this.linePatchOffset.get(line) ?? [])];
      }
      if (hit.offset > byteCursor) {
        charCursor += this.decodeBytes(await this.reader.read(byteCursor, hit.offset - byteCursor)).length;
        byteCursor = hit.offset;
      }
      const hitChars = this.decodeBytes(await this.reader.read(hit.offset, hit.length)).length;
      if (this.disposed || this.modeGen !== gen) {
        aborted = true;
        break;
      }
      const start = charCursor + delta;
      text = text.slice(0, start) + replacement + text.slice(start + hitChars);
      delta += replacement.length - hitChars;
      byteDelta += insert.length - hit.length; // insert is the shared encoded buffer
      charCursor += hitChars;
      byteCursor = hit.offset + hit.length;
      this.session.applyPatch(patches[i]);
      pendingOffsets.push(patches[i].offset);
      this.replacedOffsets.add(hit.offset);
      replaced++;
      dirty = true;
    }
    flushLine();
    return { replaced, skipped, updatedLines, aborted };
  }

  // ---- editing ----

  /** Confirmation copy for toggleEdit: binary mode is overwrite editing, not
   * whole-line replacement, so it must never reuse the text-mode warning. */
  private editConfirmStrings(): { title: string; detail: string } {
    return this.binaryMode
      ? { title: this.S.editWarnTitleBinary, detail: this.S.editWarnDetailBinary }
      : { title: this.S.editWarnTitle, detail: this.S.editWarnDetail };
  }

  async toggleEdit(): Promise<void> {
    if (this.disposed) return;
    if (!this.editEnabled) {
      const prompt = this.editConfirmStrings();
      const pick = await vscode.window.showWarningMessage(prompt.title, { modal: true, detail: prompt.detail }, this.S.editEnable);
      if (pick !== this.S.editEnable) return;
    }
    this.setEditEnabled(!this.editEnabled);
  }

  private setEditEnabled(v: boolean): void {
    this.editEnabled = v;
    void vscode.commands.executeCommand('setContext', 'viewbigfileEditable', v);
    this.post({ type: 'editMode', enabled: v });
  }

  /** Serialize inline line commits and keep the rollback contract: the webview
   * already replaced the DOM text, but a rejected commit applies nothing. */
  private queueEditLine(line: number, newContent: string): void {
    this.editChain = this.editChain.then(async () => {
      try {
        await this.handleEditLine(line, newContent);
      } catch (err) {
        const prev = this.overlay.get(line);
        if (prev !== undefined) {
          this.post({ type: 'lineUpdated', line, text: this.clipText(prev), total: prev.length });
        } else {
          try {
            const cap = this.maxChars();
            const r = await this.indexer.getLines(line, 1, cap > 0 ? cap : Infinity);
            if (r.lines.length > 0) {
              this.post({ type: 'lineUpdated', line, text: r.lines[0], total: r.totals[0] });
            }
          } catch {
            /* reader may be mid-save; the next fetch repaints the row */
          }
        }
        void vscode.window.showErrorMessage(this.S.editFailed(String(err)));
      }
    });
  }

  private async handleEditLine(line: number, newContent: string): Promise<void> {
    if (this.disposed) throw new Error('panel disposed');
    if (!this.editEnabled) throw new Error(this.S.editDisabled);
    const span = await this.indexer.lineSpan(line);
    if (!span) throw new Error(`line ${line + 1} does not exist`);
    // Encode BEFORE touching the pending session: a lossy encoding throws, and
    // removing the previous patch first would silently drop that earlier edit.
    const term = span.terminatorBytes > 0
      ? await this.reader.read(span.offset + span.contentBytes, span.terminatorBytes)
      : Buffer.alloc(0);
    const encoded = this.encodeText(newContent);
    // Re-editing replaces, never overlaps: drop every pending patch that
    // covers this line first — the whole-line edit patch AND any search-replace
    // patches (T2) inside it. Their occurrences are gone with the old text.
    const oldOffsets = this.linePatchOffset.get(line);
    if (oldOffsets !== undefined) {
      for (const off of oldOffsets) this.session.removePatch(off);
      for (const off of oldOffsets) this.replacedOffsets.delete(off);
      this.replaceLineDelta.delete(line);
    }
    const patch: BytePatch = {
      offset: span.offset,
      deleteLength: span.contentBytes + span.terminatorBytes,
      insert: Buffer.concat([encoded, term]),
    };
    this.session.applyPatch(patch);
    this.linePatchOffset.set(line, [span.offset]);
    this.overlay.set(line, newContent);
    // byteDelta: same terminator on both sides — encoded vs original content
    // bytes; the webview shifts later lineOffsets by it (wrap heights).
    this.post({
      type: 'lineUpdated',
      line,
      text: this.clipText(newContent),
      total: newContent.length,
      byteDelta: encoded.length - span.contentBytes,
    });
    this.post({ type: 'dirty', dirty: this.session.dirty });
  }

  private encodeText(text: string): Buffer {
    const r = encodeText(text, this.encoding);
    if (r.lossy) throw new Error(this.S.editEncodingUnsupported(this.encoding));
    return r.buf;
  }

  private decodeBytes(raw: Buffer): string {
    return decodeTextRaw(raw, this.encoding);
  }

  // ---- save ----

  /**
   * Save is exclusive: the backup gate is a NON-modal prompt, so while it
   * waits a replace could otherwise start and interleave with the patch
   * snapshot / session clear / reopen — tearing what lands on disk. Re-entrant
   * saves are refused the same way.
   */
  async handleSave(): Promise<SaveResult> {
    if (this.disposed) return { ok: false, error: 'panel disposed' };
    if (this.saveBusy) {
      const r: SaveResult = { ok: false, error: this.S.saveInProgress };
      this.post({ type: 'saveDone', ok: false, error: r.error });
      return r;
    }
    this.saveBusy = true;
    try {
      return await this.doSave();
    } finally {
      this.saveBusy = false;
    }
  }

  private async doSave(): Promise<SaveResult> {
    if (this.disposed) return { ok: false, error: 'panel disposed' };
    if (this.binaryMode) return this.handleBinarySave();
    if (!this.editEnabled) {
      const r: SaveResult = { ok: false, error: this.S.editDisabled };
      this.post({ type: 'saveDone', ok: false, error: r.error });
      return r;
    }
    if (!this.session.dirty) {
      this.post({ type: 'saveDone', ok: true });
      return { ok: true };
    }
    // red line #4: refuse to write when the file changed on disk since open
    if (!(await fileUnchanged(this.uri.fsPath, this.openedSize, this.openedMtimeMs))) {
      const r: SaveResult = { ok: false, error: this.S.fileChangedOnDisk };
      this.post({ type: 'saveDone', ok: false, error: r.error });
      return r;
    }
    // Save must not race a running replace-all (patches are still mutating).
    if (this.replaceBusy) {
      const r: SaveResult = { ok: false, error: this.S.replaceInProgress };
      this.post({ type: 'saveDone', ok: false, error: r.error });
      return r;
    }
    // Backup gate (T2): per setting, before any byte is written.
    const gate = await this.runBackupGate();
    if (gate) {
      this.post({ type: 'saveDone', ok: false, error: gate.error });
      return gate;
    }
    const patches = [...this.session.patches];
    const sameLength = patches.every((p) => p.deleteLength === p.insert.length);
    if (!sameLength) {
      // Windows: rename over a target we still hold open (ChunkReader fd)
      // fails with EPERM — close the reader first; openFile() below rebuilds.
      this.reader.close();
    }
    try {
      if (sameLength) {
        await applyPatchesInPlace(this.uri.fsPath, patches);
      } else {
        await applyPatchesRewrite(this.uri.fsPath, patches);
      }
    } catch (e) {
      // Restore the reader (its LRU may be stale after partial in-place
      // writes, and the rewrite path closed it up front).
      this.openFile();
      const r: SaveResult = { ok: false, error: String(e) };
      this.post({ type: 'saveDone', ok: false, error: r.error });
      return r;
    }
    this.session.clear();
    this.overlay.clear();
    this.linePatchOffset.clear();
    this.replacedOffsets.clear();
    this.replaceLineDelta.clear();
    this.searchGen++; // in-flight search reads a stale fd — cancel it
    this.openFile(); // reopen: fresh size/mtime, fresh reader + index scan
    if (this.disposed) return { ok: true };
    this.post({ type: 'saveDone', ok: true });
    this.post({ type: 'dirty', dirty: false });
    this.post(this.reloadMsg());
    return { ok: true };
  }

  /**
   * Backup gate shared by the text and binary save paths (T2): per setting,
   * before any byte is written. A failed or declined backup aborts the save —
   * the file stays exactly as it was. Returns null to proceed, else the
   * refusing result (the caller reports it to the webview).
   */
  private async runBackupGate(): Promise<{ ok: false; error: string } | null> {
    if (this.config.saveBackup === 'never') return null;
    let doBackup = this.config.saveBackup === 'always';
    if (this.config.saveBackup === 'ask') {
      const pick = await vscode.window.showWarningMessage(
        this.S.backupAskTitle,
        this.S.backupAndSave,
        this.S.saveWithoutBackup,
        this.S.cancel,
      );
      if (pick === this.S.backupAndSave) doBackup = true;
      else if (pick !== this.S.saveWithoutBackup) return { ok: false, error: this.S.cancel };
    }
    if (!doBackup) return null;
    try {
      // TOCTOU-safe (never overwrite): the final copy re-checks existence via
      // COPYFILE_EXCL and re-derives a ms/sequence suffix when taken.
      await copyBackupFile(this.uri.fsPath, new Date());
    } catch (e) {
      return { ok: false, error: this.S.backupFailed(String(e)) };
    }
    return null;
  }

  // ---- binary (hex) mode (T5b) ----

  private binaryDirty(): boolean {
    return this.hexEdits.editCount > 0;
  }

  /**
   * Binary rows (port of the hex viewer's buildRows): ONE contiguous read of
   * [start-8, end+8) — a multi-byte character straddling a row boundary must
   * decode with its neighbouring bytes, or it degrades to U+FFFD; the context
   * is decoded but clipped away so every row keeps exactly bytesPerRow slots.
   * Pending overwrite edits win over the on-disk bytes, context included.
   */
  private async serveRows(firstRow: number, count: number): Promise<RowsMsg> {
    const bpr = this.bytesPerRow;
    const totalRows = this.totalBinaryRows();
    const size = this.reader.size;
    if (!this.binaryMode) {
      // A stale text-mode webview must never be served hex rows from a
      // switching panel (and text mode has no row cache to consume them).
      return { type: 'rows', firstRow: 0, rows: [], totalRows: 0, size, bytesPerRow: bpr };
    }
    if (totalRows <= 0 || !Number.isFinite(firstRow)) {
      return { type: 'rows', firstRow: 0, rows: [], totalRows, size, bytesPerRow: bpr };
    }
    const first = Math.max(0, Math.min(Math.floor(firstRow), totalRows - 1));
    const n = Math.max(0, Math.min(Math.floor(count), totalRows - first));
    if (n <= 0) {
      return { type: 'rows', firstRow: first, rows: [], totalRows, size, bytesPerRow: bpr };
    }
    const start = first * bpr;
    const end = Math.min(size, (first + n) * bpr);
    const ctx = 8; // >= the longest encoded character (4 bytes) + slack
    const readStart = Math.max(0, start - ctx);
    const readEnd = Math.min(size, end + ctx);
    const disk = await this.reader.read(readStart, readEnd - readStart);
    const effective = Buffer.alloc(disk.length);
    for (let i = 0; i < disk.length; i++) {
      effective[i] = this.hexEdits.getByte(readStart + i, disk[i]);
    }
    const cells = decodeToByteCells(effective, this.encoding);
    const rows: BinaryRowJson[] = [];
    for (let r = first; r < first + n; r++) {
      const offset = r * bpr;
      const len = Math.min(bpr, size - offset);
      const from = offset - readStart;
      const bytes: number[] = new Array<number>(len);
      const edited: number[] = [];
      for (let i = 0; i < len; i++) {
        bytes[i] = effective[from + i];
        if (this.hexEdits.isModified(offset + i)) edited.push(i);
      }
      rows.push({ offset, bytes, edited, text: cells.slice(from, from + len) });
    }
    return { type: 'rows', firstRow: first, rows, totalRows, size, bytesPerRow: bpr };
  }

  /**
   * Binary search: `hexMode` true parses the input strictly as a hex byte
   * string ("DE AD", "0xdead…"); false encodes it as text with the panel
   * encoding. Empty, invalid or unencodable needles clear the hit list with a
   * warning. The Buffer needle drives searcherBytes over readDirect (a scan
   * never pollutes the viewport LRU).
   */
  private async runBinarySearch(input: string, hexMode: boolean): Promise<void> {
    if (this.disposed || this.replaceBusy) return;
    // Any call supersedes in-flight scans — including the early exits below
    // (empty input, invalid hex, lossy text): bump the generation BEFORE the
    // checks so an older scan can never land hits after this one cleared them.
    this.searchGen++;
    let needle: Buffer | undefined;
    if (hexMode) {
      // Checked "Hex bytes": strict parse (no text fallback).
      if (input.trim().length === 0) {
        this.hits = [];
        this.hitsTruncated = false;
        this.post({ type: 'toast', text: this.S.emptySearch, kind: 'warn' });
        this.post({ type: 'searchDone', hits: [], truncated: false });
        return;
      }
      const hex = parseHexInput(input);
      if (hex === null) {
        this.hits = [];
        this.hitsTruncated = false;
        this.post({ type: 'toast', text: this.S.invalidHex(input), kind: 'warn' });
        this.post({ type: 'searchDone', hits: [], truncated: false });
        return;
      }
      needle = hex;
    } else {
      // Unchecked: encode as text using the panel encoding (lossy → warn).
      const encoded = encodeText(input, this.encoding);
      if (encoded.lossy) {
        this.hits = [];
        this.hitsTruncated = false;
        this.post({ type: 'toast', text: this.S.binarySearchUnsupported(this.encoding), kind: 'warn' });
        this.post({ type: 'searchDone', hits: [], truncated: false });
        return;
      }
      needle = encoded.buf;
    }
    if (needle.length === 0) {
      this.hits = [];
      this.hitsTruncated = false;
      this.post({ type: 'toast', text: this.S.emptySearch, kind: 'warn' });
      this.post({ type: 'searchDone', hits: [], truncated: false });
      return;
    }
    const gen = this.searchGen;
    const hits: SearchHit[] = [];
    try {
      await searchBytes(this.reader, needle, {
        onHit: (offset, length) => hits.push({ offset, length }),
        shouldStop: () => this.disposed || gen !== this.searchGen || hits.length >= MAX_HITS,
        onProgress: (bytesDone, totalBytes) => {
          if (gen === this.searchGen) this.post({ type: 'searchProgress', bytesDone, totalBytes });
        },
      });
    } catch (e) {
      if (gen === this.searchGen && !this.disposed) {
        void vscode.window.showErrorMessage(this.S.searchFailed(String(e)));
      }
      return;
    }
    if (gen !== this.searchGen) return; // superseded by a newer search/save
    this.hitsTruncated = hits.length >= MAX_HITS;
    this.hits = hits;
    this.post({ type: 'searchDone', hits, truncated: this.hitsTruncated });
  }

  /** Paste helper (clipboard is tried as hex first, then the panel encoding);
   * Find search no longer uses this — it has an explicit hexMode flag (T8a). */
  private binaryNeedleOf(text: string): Buffer | undefined {
    const hex = parseHexInput(text);
    if (hex !== null) return hex;
    const encoded = encodeText(text, this.encoding);
    return encoded.lossy ? undefined : encoded.buf;
  }

  /** 0-based goto (binary Ctrl+G): byte offset → hex row scroll target. */
  private gotoBinaryOffset(offset: number): void {
    if (this.disposed || !this.binaryMode || !Number.isFinite(offset) || offset < 0) return;
    const totalRows = Math.max(1, this.totalBinaryRows());
    const row = Math.min(rowOfByte(Math.floor(offset), this.bytesPerRow), totalRows - 1);
    this.post({ type: 'gotoLine', line: row });
  }

  /** Stores a pending byte; false when offset/value is out of range. */
  private setPendingByte(offset: number, value: number): boolean {
    if (!Number.isInteger(offset) || offset < 0 || offset >= this.reader.size) return false;
    if (!Number.isInteger(value) || value < 0 || value > 0xff) return false;
    this.hexEdits.setByte(offset, value);
    return true;
  }

  /** Webview keystroke (hex nibble / ascii char): store + report dirty. The
   * webview already applied the byte optimistically — no repaint needed. A
   * rejected byte posts NO dirty: the session did not change, and a false
   * dirty flag would make the toolbar offer a save that edits nothing. */
  private handleEditByte(offset: number, value: number): void {
    if (this.disposed || !this.editEnabled) return;
    if (this.setPendingByte(offset, value)) this.post({ type: 'dirty', dirty: true });
  }

  /** T8b Ctrl+Z: revert the last pending overwrite. An empty stack is a silent
   * no-op (no dirty message, no repaint); a hit refreshes dirty state and asks
   * the webview to refetch the affected row so the disk value reappears. */
  private handleBinaryUndo(): void {
    if (this.disposed || !this.binaryMode || !this.editEnabled) return;
    // A save in flight snapshots and clears hexEdits: an undo landing mid-save
    // would either be dropped by the post-save reload or race the patches.
    if (this.saveBusy) return;
    const entry = this.hexEdits.undo();
    if (entry === null) return;
    this.post({ type: 'dirty', dirty: this.binaryDirty() });
    this.post({ type: 'bytesEdited', from: entry.offset, to: entry.offset });
  }

  // ---- binary clipboard (T5b) ----

  /** True when the current selection exceeds the copy/cut byte cap. */
  private selectionTooLarge(): boolean {
    const sel = this.hexSelection;
    if (!sel || this.reader.size === 0) return false;
    const lo = Math.max(0, Math.min(sel.anchor, sel.focus));
    const hi = Math.min(this.reader.size - 1, Math.max(sel.anchor, sel.focus));
    return hi >= lo && hi - lo + 1 > SELECTION_MAX_BYTES;
  }

  /** Copy the selection as hex ("DE AD") or decoded text; empty → noSelection. */
  private async copySelection(format: 'hex' | 'text'): Promise<string> {
    if (this.selectionTooLarge()) {
      this.post({ type: 'toast', text: this.S.selectionTooLargeFmt(SELECTION_MAX_BYTES), kind: 'warn' });
      return '';
    }
    const text = await this.selectionText(format);
    if (text.length > 0) {
      await vscode.env.clipboard.writeText(text);
    } else {
      this.post({ type: 'toast', text: this.S.noSelection, kind: 'warn' });
    }
    return text;
  }

  /** Selection bytes with pending edits overlaid; undefined when empty or
   * above SELECTION_MAX_BYTES (callers toast — this stays silent so the cap
   * holds no matter who calls). */
  private async selectionBuffer(): Promise<Buffer | undefined> {
    const sel = this.hexSelection;
    if (!sel || this.reader.size === 0) return undefined;
    const lo = Math.max(0, Math.min(sel.anchor, sel.focus));
    const hi = Math.min(this.reader.size - 1, Math.max(sel.anchor, sel.focus));
    if (hi < lo) return undefined;
    if (hi - lo + 1 > SELECTION_MAX_BYTES) return undefined;
    const disk = await this.reader.read(lo, hi - lo + 1);
    const out = Buffer.alloc(disk.length);
    for (let i = 0; i < disk.length; i++) out[i] = this.hexEdits.getByte(lo + i, disk[i]);
    return out;
  }

  private async selectionText(format: 'hex' | 'text'): Promise<string> {
    const buf = await this.selectionBuffer();
    if (buf === undefined || buf.length === 0) return '';
    return format === 'hex' ? bytesToHex(buf, ' ') : decodeTextDisplay(buf, this.encoding);
  }

  /**
   * Cut = copy the selection as hex, then overwrite the selected bytes with
   * 0x00 (overwrite-only semantics: never changes the file length). Hard-
   * gated on edit mode; the selection is kept so the user can see the result.
   */
  private async cutSelection(): Promise<boolean> {
    if (this.disposed) return false;
    if (!this.editEnabled) {
      this.post({ type: 'toast', text: this.S.editDisabled, kind: 'warn' });
      return false;
    }
    const sel = this.hexSelection;
    if (sel === undefined || this.reader.size === 0) {
      this.post({ type: 'toast', text: this.S.noSelection, kind: 'warn' });
      return false;
    }
    const lo = Math.max(0, Math.min(sel.anchor, sel.focus));
    const hi = Math.min(this.reader.size - 1, Math.max(sel.anchor, sel.focus));
    if (hi - lo + 1 > SELECTION_MAX_BYTES) {
      this.post({ type: 'toast', text: this.S.selectionTooLargeFmt(SELECTION_MAX_BYTES), kind: 'warn' });
      return false;
    }
    const buf = await this.selectionBuffer();
    if (buf === undefined || buf.length === 0) {
      this.post({ type: 'toast', text: this.S.noSelection, kind: 'warn' });
      return false;
    }
    await vscode.env.clipboard.writeText(bytesToHex(buf, ' '));
    for (let offset = lo; offset <= hi; offset++) this.setPendingByte(offset, 0x00);
    this.post({ type: 'dirty', dirty: true });
    this.post({ type: 'bytesEdited', from: lo, to: hi });
    this.post({ type: 'toast', text: this.S.cutDoneFmt(hi - lo + 1), kind: 'info' });
    return true;
  }

  /**
   * Paste at the selection start (no selection → offset 0). The clipboard is
   * tried as a strict hex byte string first, otherwise it is encoded with the
   * panel encoding; a payload that would cross EOF is refused.
   */
  private async pasteClipboard(clipboardText?: string): Promise<boolean> {
    if (this.disposed) return false;
    if (!this.editEnabled) {
      this.post({ type: 'toast', text: this.S.editDisabled, kind: 'warn' });
      return false;
    }
    const raw = clipboardText ?? (await vscode.env.clipboard.readText());
    if (raw.length === 0) {
      this.post({ type: 'toast', text: this.S.pasteEmpty, kind: 'warn' });
      return false;
    }
    const payload = this.binaryNeedleOf(raw);
    if (payload === undefined || payload.length === 0) {
      this.post({
        type: 'toast',
        text: payload === undefined ? this.S.pasteUnsupportedFmt(this.encoding) : this.S.pasteEmpty,
        kind: payload === undefined ? 'error' : 'warn',
      });
      return false;
    }
    const sel = this.hexSelection;
    const target = sel === undefined ? 0 : Math.max(0, Math.min(sel.anchor, sel.focus));
    if (target + payload.length > this.reader.size) {
      this.post({
        type: 'toast',
        text: this.S.pasteTooLong(payload.length, this.reader.size - target),
        kind: 'error',
      });
      return false;
    }
    for (let i = 0; i < payload.length; i++) this.setPendingByte(target + i, payload[i]);
    this.hexSelection = { anchor: target, focus: target + payload.length - 1 };
    this.post({ type: 'selectionSet', anchor: target, focus: target + payload.length - 1 });
    this.post({ type: 'bytesEdited', from: target, to: target + payload.length - 1 });
    this.post({ type: 'dirty', dirty: true });
    this.post({ type: 'toast', text: this.S.pasteDoneFmt(payload.length), kind: 'info' });
    return true;
  }

  /**
   * Binary save: HexEditorState patches are always same-length overwrites, so
   * only the in-place writer applies. Same guards as the text path: edit
   * mode, the on-disk guard, the T2 backup gate. openFile() rebuilds the
   * reader (dropping its possibly stale LRU) and the size/mtime baseline.
   */
  private async handleBinarySave(): Promise<SaveResult> {
    if (!this.editEnabled) {
      const r: SaveResult = { ok: false, error: this.S.editDisabled };
      this.post({ type: 'saveDone', ok: false, error: r.error });
      return r;
    }
    if (this.hexEdits.editCount === 0) {
      this.post({ type: 'saveDone', ok: true });
      return { ok: true };
    }
    // red line #4: refuse to write when the file changed on disk since open
    if (!(await fileUnchanged(this.uri.fsPath, this.openedSize, this.openedMtimeMs))) {
      const r: SaveResult = { ok: false, error: this.S.fileChangedOnDisk };
      this.post({ type: 'saveDone', ok: false, error: r.error });
      return r;
    }
    const gate = await this.runBackupGate();
    if (gate) {
      this.post({ type: 'saveDone', ok: false, error: gate.error });
      return gate;
    }
    try {
      await applyPatchesInPlace(this.uri.fsPath, this.hexEdits.toPatches());
    } catch (e) {
      this.openFile();
      const r: SaveResult = { ok: false, error: String(e) };
      this.post({ type: 'saveDone', ok: false, error: r.error });
      return r;
    }
    this.hexEdits.clear();
    this.searchGen++; // in-flight binary searches read a stale fd — cancel
    this.openFile(); // fresh reader + fresh size/mtime
    if (this.disposed) return { ok: true };
    this.post({ type: 'saveDone', ok: true });
    this.post({ type: 'dirty', dirty: false });
    this.post(this.reloadMsg());
    return { ok: true };
  }

  // ---- mode switch (T12a) ----

  /** Command/toolbar entry: the webview reports its viewport via `toggleMode`;
   * the host recomputes the landing byte offset from the top line. */
  requestModeSwitch(target?: 'text' | 'binary'): void {
    if (this.disposed || !this.webviewReady) return;
    const want = target ?? (this.binaryMode ? 'text' : 'binary');
    if ((want === 'binary') === this.binaryMode) return;
    this.post({ type: 'requestModeSwitch', target: want });
  }

  private captureModeState(): ModeSnapshot {
    return {
      binaryMode: this.binaryMode,
      reader: this.reader,
      indexer: this.indexer as LineIndexer | undefined,
      encoding: this.encoding,
      encodingSetting: this.encodingSetting,
      configEncoding: this.configEncoding,
      settingInitialized: this.settingInitialized,
      headSample: this.headSample,
      openedSize: this.openedSize,
      openedMtimeMs: this.openedMtimeMs,
      wordWrap: this.wordWrap,
      wrapLines: this.wrapLines,
      initialByteOffset: this.initialByteOffset,
      initialOffsetEstimated: this.initialOffsetEstimated,
      hits: this.hits,
      hitsTruncated: this.hitsTruncated,
      lastSearch: this.lastSearch,
      searchGen: this.searchGen,
      replaceBusy: this.replaceBusy,
      editEnabled: this.editEnabled,
      hexSelection: this.hexSelection,
      html: this.html,
      title: this.panel.title,
    };
  }

  private restoreModeState(s: ModeSnapshot): void {
    this.binaryMode = s.binaryMode;
    this.reader = s.reader as ChunkReader;
    this.indexer = s.indexer as LineIndexer;
    this.encoding = s.encoding;
    this.encodingSetting = s.encodingSetting;
    this.configEncoding = s.configEncoding;
    this.settingInitialized = s.settingInitialized;
    this.headSample = s.headSample;
    this.openedSize = s.openedSize;
    this.openedMtimeMs = s.openedMtimeMs;
    this.wordWrap = s.wordWrap;
    this.wrapLines = s.wrapLines;
    this.initialByteOffset = s.initialByteOffset;
    this.initialOffsetEstimated = s.initialOffsetEstimated;
    this.hits = s.hits;
    this.hitsTruncated = s.hitsTruncated;
    this.lastSearch = s.lastSearch;
    this.searchGen = s.searchGen;
    this.replaceBusy = s.replaceBusy;
    this.editEnabled = s.editEnabled;
    this.hexSelection = s.hexSelection;
    this.html = s.html;
    if (!this.disposed) this.panel.title = s.title;
    void vscode.commands.executeCommand('setContext', 'viewbigfileEditable', s.editEnabled);
  }

  /** Reset every mode-dependent state bucket, then install the freshly
   * prepared resources for the target mode. The generation bump invalidates
   * any old-mode replace/search continuation that is still awaiting I/O. */
  private applyPreparedMode(
    targetBinary: boolean,
    prep: PreparedModeResources,
    offset: number,
    offsetExact: boolean,
  ): void {
    this.modeGen++;
    this.searchGen++;
    this.hits = [];
    this.hitsTruncated = false;
    this.lastSearch = undefined;
    this.replaceBusy = false;
    this.session.clear();
    this.overlay.clear();
    this.linePatchOffset.clear();
    this.replacedOffsets.clear();
    this.replaceLineDelta.clear();
    this.hexEdits.clear();
    this.hexSelection = undefined;
    this.editChain = Promise.resolve();
    this.editEnabled = false;
    void vscode.commands.executeCommand('setContext', 'viewbigfileEditable', false);
    this.binaryMode = targetBinary;
    this.reader = prep.reader;
    this.indexer = prep.indexer as LineIndexer;
    this.encoding = prep.encoding;
    this.encodingSetting = prep.encodingSetting;
    this.configEncoding = prep.configEncoding;
    this.settingInitialized = prep.settingInitialized;
    this.headSample = prep.headSample;
    this.openedSize = prep.openedSize;
    this.openedMtimeMs = prep.openedMtimeMs;
    this.wordWrap = targetBinary ? false : this.savedTextWordWrap;
    this.wrapLines = targetBinary ? 0 : this.savedTextWrapLines;
    this.initialByteOffset = Math.max(0, Math.floor(offset));
    this.initialOffsetEstimated = !offsetExact;
  }

  private reportModeSwitchFailure(e: unknown): void {
    const text = this.S.modeSwitchOpenFailed(String(e));
    if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__) {
      (this as unknown as { __lastModeSwitchErrorForTest?: string }).__lastModeSwitchErrorForTest = text;
    }
    this.post({ type: 'toast', text, kind: 'error' });
    void vscode.window.showErrorMessage(text);
  }

  private async handleToggleModeRequest(
    target: unknown,
    topByteOffset: unknown,
    topLine: unknown,
    topLineInnerOffset: unknown,
    topByteOffsetExact: unknown,
  ): Promise<void> {
    if (target !== 'text' && target !== 'binary') return; // fail-closed
    const valid =
      typeof topByteOffset === 'number' && Number.isFinite(topByteOffset) && topByteOffset >= 0;
    const offset = valid ? Math.floor(topByteOffset as number) : 0;
    await this.switchMode(
      target,
      offset,
      topLine,
      topLineInnerOffset,
      valid && topByteOffsetExact !== false,
    );
  }

  /** Test/observability: record why a mode switch was refused (probe builds). */
  private noteModeSwitchRejection(text: string): void {
    if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__) {
      (this as unknown as { __lastModeSwitchRejectionForTest?: string }).__lastModeSwitchRejectionForTest = text;
    }
    this.post({ type: 'toast', text, kind: 'warn' });
  }

  /** Shift a pre-save byte offset by the session patches that precede it. */
  private shiftOffsetByPatches(
    offset: number,
    patches: readonly BytePatch[],
  ): { offset: number; exact: boolean } {
    let shifted = offset;
    let exact = true;
    for (const p of patches) {
      if (p.offset + p.deleteLength <= offset) {
        shifted += p.insert.length - p.deleteLength;
      } else if (p.offset < offset) {
        // Patch overlaps the anchor: the shift is only an estimate.
        shifted += p.insert.length - p.deleteLength;
        exact = false;
      }
    }
    return { offset: Math.max(0, shifted), exact };
  }

  /**
   * Switch mode inside the SAME WebviewPanel: confirm/save, prepare the new
   * mode's resources, swap state + listeners + HTML (new nonce, webview
   * re-inits carrying the converted initial offset), title, then release the
   * old mode's reader/indexer. Any failure before the new webview is live
   * leaves the old mode untouched; a failure mid-commit rolls back to the old
   * mode resources (never half-initialized).
   */
  private async switchMode(
    target: 'text' | 'binary',
    topByteOffset: number,
    topLine?: unknown,
    topLineInnerOffset?: unknown,
    topByteOffsetExact = true,
  ): Promise<void> {
    if (this.disposed) return;
    const targetBinary = target === 'binary';
    if (targetBinary === this.binaryMode) return;
    if (this.modeSwitchBusy) return;
    this.modeSwitchBusy = true;
    try {
      // Inline edits travel asynchronously: wait for the last one before
      // judging dirty state or running the save path.
      await this.editChain;
      if (this.disposed) return;
      // A replace-all is mutating patch offsets batch by batch; switching
      // mid-flight would drop or misalign those edits — refuse with a notice.
      if (this.replaceBusy) {
        this.noteModeSwitchRejection(this.S.replaceInProgress);
        return;
      }
      if (this.saveBusy) {
        this.noteModeSwitchRejection(this.S.saveInProgress);
        return;
      }
      if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__) {
        const fail = (this as unknown as { __modeSwitchFailForTest?: () => void }).__modeSwitchFailForTest;
        if (fail) fail();
      }
      const inner =
        typeof topLineInnerOffset === 'number' &&
        Number.isFinite(topLineInnerOffset) &&
        topLineInnerOffset > 0
          ? Math.floor(topLineInnerOffset)
          : 0;
      const topLineNum =
        typeof topLine === 'number' && Number.isFinite(topLine) && topLine >= 0
          ? Math.floor(topLine)
          : undefined;
      // Resolve the text line start BEFORE saving and remember whether it is
      // exact: after a rewrite the old index is gone, and an estimator value
      // must never be presented as a known offset.
      let lineStart: number | undefined;
      let lineStartExact = false;
      if (!this.binaryMode && topLineNum !== undefined && this.indexer) {
        try {
          const info = await this.indexer.lineOffsetInfo(topLineNum);
          if (info && Number.isFinite(info.offset) && info.offset >= 0) {
            lineStart = info.offset;
            lineStartExact = info.exact;
          }
        } catch {
          lineStart = undefined;
        }
        if (lineStart === undefined) {
          try {
            const est = this.indexer.offsetOfLine(topLineNum);
            if (Number.isFinite(est) && est >= 0) {
              lineStart = est;
              lineStartExact = false;
            }
          } catch {
            lineStart = undefined;
          }
        }
      }
      // An inline edit may have arrived while the line lookup awaited: wait
      // again and re-read dirty state so it cannot be missed by the save path.
      await this.editChain;
      if (this.disposed) return;
      if (this.replaceBusy) {
        this.noteModeSwitchRejection(this.S.replaceInProgress);
        return;
      }
      const hostDirty = this.binaryMode ? this.binaryDirty() : this.session.dirty;
      let saved = false;
      let savedPatches: BytePatch[] = [];
      let savedPrefixDelta = 0;
      if (hostDirty) {
        const choice = await this.confirmModeSwitchDirty();
        if (this.disposed || choice === 'cancel') return;
        if (choice === 'save') {
          savedPatches = this.binaryMode ? [] : [...this.session.patches];
          const res = await this.handleSave();
          if (!res.ok || this.disposed) return;
          saved = true;
          if (lineStart !== undefined && Number.isFinite(lineStart)) {
            for (const p of savedPatches) {
              if (p.offset < lineStart) savedPrefixDelta += p.insert.length - p.deleteLength;
            }
          }
        } else {
          this.clearPendingEdits();
        }
      }
      if (this.disposed) return;
      const baseOffset = Number.isFinite(topByteOffset) && topByteOffset >= 0 ? Math.floor(topByteOffset) : 0;
      let nextOffset = baseOffset;
      let nextExact = topByteOffsetExact;
      if (targetBinary) {
        if (lineStart !== undefined && lineStartExact) {
          let start = Math.max(0, Math.floor(lineStart));
          if (saved) start += savedPrefixDelta;
          nextOffset = start + inner;
          nextExact = true;
        } else if (saved) {
          // The pre-save line start was not exact (or failed to resolve):
          // recompute from the post-save index first, then fall back to the
          // patch byte-delta conversion; anything still uncertain is labelled
          // as an estimate instead of silently trusting the old offset.
          let postInfo: { offset: number; exact: boolean } | undefined;
          if (topLineNum !== undefined && this.indexer) {
            try {
              postInfo = await this.indexer.lineOffsetInfo(topLineNum);
            } catch {
              postInfo = undefined;
            }
          }
          if (postInfo && postInfo.exact && Number.isFinite(postInfo.offset) && postInfo.offset >= 0) {
            nextOffset = Math.floor(postInfo.offset) + inner;
            nextExact = true;
          } else if (lineStart !== undefined && Number.isFinite(lineStart)) {
            nextOffset = Math.max(0, Math.floor(lineStart)) + savedPrefixDelta + inner;
            nextExact = false;
          } else {
            const shifted = this.shiftOffsetByPatches(baseOffset, savedPatches);
            nextOffset = shifted.offset + inner;
            nextExact = topByteOffsetExact && shifted.exact;
          }
        } else if (lineStart !== undefined) {
          nextOffset = Math.max(0, Math.floor(lineStart)) + inner;
          nextExact = lineStartExact;
        } else {
          nextOffset = baseOffset + inner;
          nextExact = topByteOffsetExact;
        }
      } else {
        // binary -> text: reuse the exact text offset remembered when this
        // panel left text mode, as long as the binary viewport is still on
        // that same row (otherwise the user scrolled and the row offset wins).
        if (this.textReturnHint && baseOffset === this.textReturnHint.binaryRowStart) {
          nextOffset = this.textReturnHint.offset;
          nextExact = true;
        } else {
          nextOffset = baseOffset;
          nextExact = topByteOffsetExact;
        }
      }
      const sizeNow = this.reader?.size ?? 0;
      const maxOff = Math.max(0, sizeNow - 1);
      nextOffset = Math.max(0, Math.min(Math.floor(nextOffset), maxOff));
      const wasText = !this.binaryMode;
      const ok = this.runModeSwitch(targetBinary, nextOffset, nextExact);
      if (ok && targetBinary && wasText && topLineNum !== undefined) {
        const rowStart = Math.floor(nextOffset / this.bytesPerRow) * this.bytesPerRow;
        this.textReturnHint = { offset: nextOffset, binaryRowStart: rowStart };
      }
    } catch (e) {
      this.reportModeSwitchFailure(e);
    } finally {
      this.modeSwitchBusy = false;
    }
  }

  private runModeSwitch(targetBinary: boolean, offset: number, offsetExact: boolean): boolean {
    if (this.disposed) return false;
    const oldState = this.captureModeState();
    let prep: PreparedModeResources;
    try {
      prep = this.prepareModeResources(targetBinary);
    } catch (e) {
      this.reportModeSwitchFailure(e);
      return false;
    }
    let nextHtml: string;
    try {
      nextHtml = this.buildHtmlDocument();
    } catch (e) {
      try {
        prep.reader.close();
      } catch {
        /* ignore */
      }
      this.reportModeSwitchFailure(e);
      return false;
    }
    try {
      this.teardownHost();
      this.applyPreparedMode(targetBinary, prep, offset, offsetExact);
      this.resetReadyForNewWebview();
      this.attachHost();
      this.html = nextHtml;
      this.panel.title = this.panelTitle();
      this.panel.webview.html = nextHtml;
      if (!targetBinary && prep.indexer) this.startIndexer(prep.indexer);
      this.panel.reveal();
    } catch (e) {
      // Roll the same panel back to the old mode: restore its resources and
      // re-init it at the converted offset; the panel stays usable.
      try {
        if (!targetBinary) prep.indexer?.cancel();
      } catch {
        /* ignore */
      }
      try {
        prep.reader.close();
      } catch {
        /* ignore */
      }
      try {
        this.teardownHost();
      } catch {
        /* ignore */
      }
      this.restoreModeState(oldState);
      this.initialByteOffset = offset;
      this.initialOffsetEstimated = !offsetExact;
      try {
        this.resetReadyForNewWebview();
        this.attachHost();
        this.panel.title = oldState.title;
        this.panel.webview.html = oldState.html;
      } catch {
        /* panel may be disposing; nothing more to recover */
      }
      this.reportModeSwitchFailure(e);
      return false;
    }
    // New mode is live: release the old mode's resources.
    try {
      oldState.indexer?.cancel();
    } catch {
      /* ignore */
    }
    try {
      oldState.reader?.close();
    } catch {
      /* ignore */
    }
    return true;
  }

  /** Modal three-way dirty confirmation; dismissal or any unknown answer is
   * cancel. Cancel is the close affordance so Enter/ESC lands there. */
  private async confirmModeSwitchDirty(): Promise<'save' | 'discard' | 'cancel'> {
    const title = this.S.modeSwitchDirtyTitle;
    const detail = this.S.modeSwitchDirtyDetail;
    const items: vscode.MessageItem[] = [
      { title: this.S.modeSwitchSave },
      { title: this.S.modeSwitchDiscard },
      { title: this.S.cancel, isCloseAffordance: true },
    ];
    const options = items.map((i) => i.title);
    let pick: string | undefined;
    let handled = false;
    if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__) {
      const hook = (
        this as unknown as {
          __modeSwitchPromptForTest?: (
            title: string,
            detail: string,
            options: string[],
            items?: readonly { title: string; isCloseAffordance?: boolean }[],
          ) => string | undefined | Promise<string | undefined>;
        }
      ).__modeSwitchPromptForTest;
      if (hook) {
        pick = await hook(title, detail, options.slice(), items.map((i) => ({ ...i })));
        handled = true;
      }
    }
    if (!handled) {
      const picked = await vscode.window.showWarningMessage(
        title,
        { modal: true, detail },
        ...items,
      );
      pick = typeof picked === 'string' ? picked : picked?.title;
    }
    if (pick === this.S.modeSwitchSave) return 'save';
    if (pick === this.S.modeSwitchDiscard) return 'discard';
    return 'cancel';
  }

  /** Drop unsaved session edits (explicit discard before switching mode). */
  private clearPendingEdits(): void {
    if (this.binaryMode) {
      this.hexEdits.clear();
      this.hexSelection = undefined;
      this.searchGen++;
      this.hits = [];
      this.hitsTruncated = false;
      return;
    }
    this.session.clear();
    this.overlay.clear();
    this.linePatchOffset.clear();
    this.replacedOffsets.clear();
    this.replaceLineDelta.clear();
    this.hits = [];
    this.hitsTruncated = false;
  }

  // ---- command surface ----

  saveFromCommand(): void {
    void this.handleSave();
  }

  /** Copy commands (T8a): act on the active binary panel only; text panels
   * ignore the command (nothing to select at byte granularity there). */
  copyFromCommand(format: 'hex' | 'text'): void {
    if (this.disposed || !this.binaryMode) return;
    void this.copySelection(format);
  }

  focusSearch(): void {
    this.post({ type: 'openSearch' });
  }

  /** Opens the webview's own centered "go to line" dialog (no input box). */
  focusGoto(): void {
    this.post({ type: 'openGoto' });
  }

  requestNextHit(): void {
    this.post({ type: 'doSearchNext' });
  }

  requestPrevHit(): void {
    this.post({ type: 'doSearchPrev' });
  }

  /**
   * Zoom command surface. `dir !== 0` only asks the webview to step: the
   * baseline is the theme editor font size, which only the webview can
   * resolve; the webview reports the resulting size back via `setFontSize`.
   * `dir === 0` resets every open viewer to auto.
   */
  zoomBy(dir: 1 | -1 | 0): void {
    if (this.disposed) return;
    if (dir !== 0) {
      this.post({ type: 'fontSizeStep', dir });
      return;
    }
    this.userFontPx = 0;
    sessionFontPx = 0;
    persistFontPx(this.context, 0);
    this.post({ type: 'fontSize', size: 0 });
    forEachPanel((p) => {
      if (p === this) return;
      p.userFontPx = 0;
      p.post({ type: 'fontSize', size: 0 });
    });
  }

  /** 0-based line; clamped to the currently known line count. */
  gotoLine(line: number): void {
    const total = Math.max(1, this.indexer?.totalLines ?? 1);
    const clamped = Math.max(0, Math.min(Math.floor(line), total - 1));
    this.post({ type: 'gotoLine', line: clamped });
  }

  updateConfig(cfg: ViewerConfig): void {
    this.config = cfg;
    this.syntaxHighlight = cfg.syntaxHighlight !== false;
    // Only an ACTUAL settings change overrides a toolbar wrap toggle; each
    // value is tracked independently so changing wrapLines does not reset the
    // session wrap on/off choice.
    const nextWrap = cfg.wordWrap === true;
    const nextWrapLines = Math.max(0, Math.min(100, Math.floor(cfg.wrapLines || 0)));
    if (nextWrap !== this.configWordWrap) {
      this.configWordWrap = nextWrap;
      this.savedTextWordWrap = nextWrap;
      if (!this.binaryMode) this.wordWrap = nextWrap; // binary rows never wrap
    }
    if (nextWrapLines !== this.configWrapLines) {
      this.configWrapLines = nextWrapLines;
      this.savedTextWrapLines = nextWrapLines;
      if (!this.binaryMode) this.wrapLines = nextWrapLines;
    }
    // Binary column count (8|16|32): changing it re-grids every row, so it
    // rides the config message and the webview resets its row cache.
    this.bytesPerRow = cfg.binaryBytesPerRow;
    this.bytesPerGroup = parseBytesPerGroup(cfg.binaryBytesPerGroup);
    // A settings-level encoding change is an explicit user action: apply it to
    // open panels (no startup snapshots). A dropdown choice is left alone when
    // only unrelated settings change because configEncoding is unchanged.
    const nextEnc = parseEncodingSetting(cfg.encoding);
    if (nextEnc !== this.configEncoding) {
      this.configEncoding = nextEnc;
      this.setEncoding(nextEnc);
    }
    this.post({
      type: 'config',
      maxLineDisplayChars: Math.max(0, Math.floor(cfg.maxLineDisplayChars)),
      tabSize: this.tabSize,
      syntaxHighlight: this.syntaxHighlight,
      language: this.language,
      wordWrap: this.wordWrap,
      wrapLines: this.wrapLines,
      ...this.binaryExtras(),
    });
  }

  /** `editor.tabSize` changed — display-only (CSS tab-size), never rewrites text. */
  updateTabSize(): void {
    const next = readEditorTabSize();
    if (next === this.tabSize) return;
    this.tabSize = next;
    this.post({
      type: 'config',
      maxLineDisplayChars: Math.max(0, Math.floor(this.config.maxLineDisplayChars)),
      tabSize: this.tabSize,
      syntaxHighlight: this.syntaxHighlight,
      language: this.language,
      wordWrap: this.wordWrap,
      wrapLines: this.wrapLines,
      ...this.binaryExtras(),
    });
  }

  /** Toolbar word-wrap toggle (session-only; the setting seeds new panels). */
  setWordWrap(enabled: boolean): void {
    if (this.binaryMode) return; // binary rows never wrap (button is hidden)
    this.wordWrap = enabled;
    this.savedTextWordWrap = enabled;
    this.post({
      type: 'config',
      maxLineDisplayChars: Math.max(0, Math.floor(this.config.maxLineDisplayChars)),
      tabSize: this.tabSize,
      syntaxHighlight: this.syntaxHighlight,
      language: this.language,
      wordWrap: this.wordWrap,
      wrapLines: this.wrapLines,
      ...this.binaryExtras(),
    });
  }

  /**
   * Encoding switch from the dropdown. Same-width encodings swap the decoder in
   * place; a newline-width change (1↔2) rebuilds the index and rescans. Dirty
   * sessions are refused — offsets of pending patches would be re-interpreted
   * under a different encoding and could corrupt the file on save.
   */
  setEncoding(setting: EncodingSetting): void {
    if (this.disposed) return;
    const next = parseEncodingSetting(setting);
    if (next === this.encodingSetting) return;
    if (this.binaryMode) {
      // Binary edits are raw byte overwrites — an encoding switch only changes
      // the ascii column / text-copy decoding, never patch offsets. No line
      // index exists, so there is nothing to rebuild; the webview reload
      // drops its row cache and re-fetches with the new decoder.
      this.encodingSetting = next;
      this.encoding = next === 'auto' ? resolveAutoEncoding(this.headSample) : next;
      this.searchGen++;
      this.post(this.reloadMsg());
      return;
    }
    if (this.session.dirty) {
      void vscode.window.showWarningMessage(this.S.encodingSwitchDirty);
      this.post({ type: 'toast', text: this.S.encodingSwitchDirty, kind: 'warn' });
      this.post(this.reloadMsg()); // revert the dropdown to the live setting
      return;
    }
    const resolved = next === 'auto' ? resolveAutoEncoding(this.headSample) : next;
    // Never mutate a LIVE scan's codec, and rebuild on any change that moves
    // the terminator byte grid (UTF-16LE↔BE uses 0A 00 vs 00 0A; 1↔2 width).
    const rebuild = !this.indexer.scanDone || !scanCompatible(this.encoding, resolved);
    this.encodingSetting = next;
    this.encoding = resolved;
    this.searchGen++; // in-flight searches decode with the old encoding
    // In-flight lines batches decode/slice with the old codec: bump the mode
    // epoch so their replies are dropped instead of repainting stale text
    // (serveLines/serveLinesAtOffset check modeGen, T12b P1-11).
    this.modeGen++;
    this.hits = [];
    if (rebuild) {
      this.indexer?.cancel(); // stop the abandoned scan at the next chunk edge
      this.indexer = new LineIndexer(this.reader, resolved, {
        bomLength: bomLengthFor(this.headSample, resolved),
      });
      const idx = this.indexer;
      idx.startScan((p: ScanProgress) => this.onScanProgress(p, idx));
    } else {
      this.indexer.updateEncoding(resolved);
    }
    this.post(this.reloadMsg());
  }

  // ---- test bridge (integration tests; no impact on production paths) ----

  getReady(): Promise<void> {
    return this.readyPromise;
  }

  getState(): {
    size: number;
    encoding: TextEncoding;
    totalLines: number;
    scanDone: boolean;
    dirty: boolean;
    editEnabled: boolean;
    hits: number;
  } {
    return {
      size: this.reader?.size ?? 0,
      encoding: this.encoding,
      totalLines: this.binaryMode ? this.totalBinaryRows() : (this.indexer?.totalLines ?? 0),
      scanDone: this.binaryMode ? true : (this.indexer?.scanDone ?? false),
      dirty: this.binaryMode ? this.binaryDirty() : this.session.dirty,
      editEnabled: this.editEnabled,
      hits: this.hits.length,
    };
  }

  async reqLinesForTest(firstLine: number, count: number): Promise<LinesMsg> {
    return this.serveLines(firstLine, count);
  }

  async searchForTest(needle: string, caseSensitive: boolean, hexMode = false): Promise<SearchHit[]> {
    if (this.binaryMode) {
      await this.runBinarySearch(needle, hexMode); // explicit hexMode (T8a)
      return this.hits;
    }
    const hits = await this.searchCore(needle, caseSensitive, false);
    return hits ?? [];
  }

  enableEditForTest(): void {
    this.setEditEnabled(true); // bypasses the confirmation dialog
  }

  editLineForTest(line: number, text: string): Promise<void> {
    return this.handleEditLine(line, text);
  }

  saveForTest(): Promise<SaveResult> {
    return this.handleSave();
  }

  webviewHtmlHasNonce(): boolean {
    return (
      /content="default-src 'none';[^"]*script-src 'nonce-[0-9a-f-]+'/.test(this.html) &&
      this.html.includes('<script nonce="')
    );
  }

  setEncodingForTest(setting: EncodingSetting): void {
    this.setEncoding(setting);
  }

  getEncodingSetting(): EncodingSetting {
    return this.encodingSetting;
  }

  getLanguage(): string {
    return this.language;
  }

  getTabSize(): number {
    return this.tabSize;
  }

  getFontSizeForTest(): number {
    return this.userFontPx;
  }

  // ---- binary (hex) mode test surface (T5b) ----

  isBinaryMode(): boolean {
    return this.binaryMode;
  }

  bytesPerRowForTest(): number {
    return this.bytesPerRow;
  }

  bytesPerGroupForTest(): number {
    return this.bytesPerGroup;
  }

  /** Scroll the binary grid to a byte offset through the real goto path. */
  gotoOffsetForTest(offset: number): void {
    this.gotoBinaryOffset(offset);
  }

  webviewHtmlForTest(): string {
    return this.html;
  }

  panelTitleForTest(): string {
    return this.panel.title;
  }

  /** Re-post the reload message (test-only reload-path probe). */
  reloadForTest(): void {
    this.post(this.reloadMsg());
  }

  getRowsForTest(firstRow: number, count: number): Promise<RowsMsg> {
    return this.serveRows(firstRow, count);
  }

  setSelectionForTest(anchor: number, focus: number): void {
    this.hexSelection = { anchor, focus };
  }

  /** Selection as "DE AD BE EF" (uppercase, space-separated) — no clipboard. */
  copyHexForTest(): Promise<string> {
    return this.selectionText('hex');
  }

  /** Selection decoded with the panel encoding — no clipboard. */
  copyTextForTest(): Promise<string> {
    return this.selectionText('text');
  }

  editByteForTest(offset: number, value: number): void {
    // Mirror the live editByte path so the webview dirty badge updates too.
    if (this.setPendingByte(offset, value)) this.post({ type: 'dirty', dirty: true });
  }

  undoForTest(): void {
    this.handleBinaryUndo();
  }

  editPromptForTest(): { title: string; detail: string } {
    return this.editConfirmStrings();
  }
}

/** `editor.tabSize` for CSS tab-size (display only, never expands text). */
function readEditorTabSize(): number {
  let v: unknown;
  try {
    v = vscode.workspace.getConfiguration('editor').get<number>('tabSize', 4);
  } catch {
    v = 4;
  }
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 && n <= 16 ? n : 4;
}

// Test-only text probe bridge: entirely eliminated from production builds.
// typeof guard keeps plain Node unit tests loadable where the compile-time
// define is absent; esbuild folds the whole condition to false in production.
if (typeof __BIGFILE_PROBE__ !== 'undefined' && __BIGFILE_PROBE__) {
  BigFileViewerPanel.prototype.probeWebviewForTest = function (
    this: BigFileViewerPanel,
    timeoutMs = 3000,
    setScrollLeft?: number,
  ): Promise<WebviewProbeMsg> {
    const self = this as unknown as {
      __webviewProbeResolvers?: ((p: WebviewProbeMsg) => void)[];
      post(msg: unknown): void;
    };
    if (!self.__webviewProbeResolvers) self.__webviewProbeResolvers = [];
    const resolvers = self.__webviewProbeResolvers;
    return new Promise((resolve, reject) => {
      const done = (p: WebviewProbeMsg): void => {
        clearTimeout(timer);
        resolve(p);
      };
      const timer = setTimeout(() => {
        const i = resolvers.indexOf(done);
        if (i >= 0) resolvers.splice(i, 1);
        reject(new Error('webview probe timed out'));
      }, timeoutMs);
      resolvers.push(done);
      const msg: ProbeWebviewMsg = { type: 'probeWebview' };
      if (typeof setScrollLeft === 'number' && Number.isFinite(setScrollLeft)) {
        msg.setScrollLeft = setScrollLeft;
      }
      self.post(msg);
    });
  };
  BigFileViewerPanel.prototype.probeTextForTest = function (
    this: BigFileViewerPanel,
    req: TextProbeRequest,
    timeoutMs = 4000,
  ): Promise<TextProbeSnapshot> {
    const self = this as unknown as {
      __textProbeSeq?: number;
      __textProbePending?: Map<
        number,
        { resolve: (p: TextProbeSnapshot) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
      >;
      post(msg: unknown): void;
    };
    if (!self.__textProbePending) self.__textProbePending = new Map();
    const pending = self.__textProbePending;
    const seq = (self.__textProbeSeq = (self.__textProbeSeq ?? 0) + 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(seq);
        reject(new Error(`text probe timed out: ${req.op}`));
      }, timeoutMs);
      pending.set(seq, { resolve, reject, timer });
      self.post({ type: 'textProbe', seq, ...req });
    });
  };
  BigFileViewerPanel.prototype.viewColumnForTest = function (this: BigFileViewerPanel): number {
    return (this as unknown as { panel: vscode.WebviewPanel }).panel.viewColumn ?? -1;
  };
  BigFileViewerPanel.prototype.resourceStatsForTest = function (this: BigFileViewerPanel): {
    panels: number;
    disposed: boolean;
    readerClosed: boolean;
    disposables: number;
    active: boolean;
  } {
    const raw = this as unknown as {
      disposed: boolean;
      reader?: ChunkReader;
      disposables: { dispose(): void }[];
      panel: vscode.WebviewPanel;
    };
    return {
      panels: panels.size,
      disposed: raw.disposed,
      readerClosed: raw.reader ? raw.reader.isClosed : true,
      disposables: raw.disposables.length,
      active: raw.disposed ? false : raw.panel.active,
    };
  };
  BigFileViewerPanel.prototype.setCopyCapForTest = function (
    this: BigFileViewerPanel,
    cap: number,
  ): void {
    (this as unknown as { __copyCapForTest?: number }).__copyCapForTest = cap;
  };
  BigFileViewerPanel.prototype.setModeSwitchPromptForTest = function (
    this: BigFileViewerPanel,
    fn:
      | ((
          title: string,
          detail: string,
          options: string[],
          items?: readonly { title: string; isCloseAffordance?: boolean }[],
        ) => string | undefined | Promise<string | undefined>)
      | undefined,
  ): void {
    (
      this as unknown as {
        __modeSwitchPromptForTest?: typeof fn;
      }
    ).__modeSwitchPromptForTest = fn;
  };
}
