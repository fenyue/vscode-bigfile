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
import { LineIndexer, bomLengthFor } from './lineIndex.js';
import type { LinesResult, ScanProgress } from './lineIndex.js';
import { searchFile } from './searcher.js';
import {
  EditSession,
  applyPatchesInPlace,
  applyPatchesRewrite,
  fileUnchanged,
  patchesForHits,
  backupTargetPath,
  BytePatch,
} from './edits.js';
import { loadStrings, webviewStrings, BigFileStrings } from './i18n.js';
import {
  EncodingSetting,
  decodeTextRaw,
  encodeText,
  encodingOptions,
  isUtf16,
  parseEncodingSetting,
  resolveAutoEncoding,
  scanCompatible,
} from './encoding.js';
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
}

export type SaveResult = { ok: true } | { ok: false; error: string };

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

/** Result of one replace batch (host bookkeeping + webview line repaints). */
interface ReplaceOutcome {
  replaced: number;
  skipped: number;
  updatedLines: { line: number; text: string }[];
}

const MAX_HITS = 10000;
/** globalState key: persisted zoom (0 = follow the theme editor font size). */
const FONT_SIZE_KEY = 'viewbigfile.fontSize';

/** Strict persisted-zoom validation: only 0 (auto) or an integer 8..40. */
function isValidFontPx(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && (v === 0 || (v >= MIN_FONT_PX && v <= MAX_FONT_PX));
}

const panels = new Map<string, BigFileViewerPanel>();
let activePanel: BigFileViewerPanel | undefined;

export function activeViewerPanel(): BigFileViewerPanel | undefined {
  return activePanel;
}

export function forEachPanel(fn: (p: BigFileViewerPanel) => void): void {
  for (const p of panels.values()) fn(p);
}

/** One panel per file uri; re-opens (reveals) an existing one. */
export function createOrShow(uri: vscode.Uri, context: vscode.ExtensionContext, config: ViewerConfig): BigFileViewerPanel {
  const key = uri.toString();
  const existing = panels.get(key);
  if (existing) {
    existing.reveal();
    return existing;
  }
  const panel = new BigFileViewerPanel(uri, context, config);
  if (!panel.disposed) panels.set(key, panel); // ctor disposes itself on open failure
  return panel;
}

const CSS = `
html, body { height: 100%; margin: 0; padding: 0; }
body { display: flex; flex-direction: column;
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: var(--vscode-editor-font-size, 13px);
  color: var(--vscode-foreground); background: var(--vscode-editor-background); }
#toolbar { display: flex; flex: 0 0 auto; flex-wrap: wrap; gap: 4px; align-items: center;
  padding: 4px 6px; border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35)); }
#toolbar .grow { flex: 1 1 auto; }
#toolbar input[type=text] { flex: 0 1 220px; min-width: 90px;
  color: var(--vscode-input-foreground); background: var(--vscode-input-background);
  border: 1px solid var(--vscode-input-border, transparent); outline: none; padding: 2px 4px; }
#toolbar button { color: var(--vscode-button-foreground, #fff);
  background: var(--vscode-button-background, #0e639c); border: none; padding: 2px 8px; cursor: pointer; }
#toolbar button.secondary { color: var(--vscode-button-secondaryForeground, #ccc);
  background: var(--vscode-button-secondaryBackground, #3a3d41); }
#toolbar button.dirty { outline: 2px solid var(--vscode-editorWarning-foreground, #cca700); }
#toolbar button.on { outline: 2px solid var(--vscode-button-background, #0e639c); }
#toolbar button.wrap.on { outline: none; font-weight: 600;
  background: var(--vscode-button-background, #0e639c);
  color: var(--vscode-button-foreground, #fff); }
#toolbar .count { min-width: 70px; }
#toolbar select { color: var(--vscode-dropdown-foreground, inherit);
  background: var(--vscode-dropdown-background, #3c3c3c);
  border: 1px solid var(--vscode-dropdown-border, rgba(128,128,128,.35));
  padding: 2px 4px; }
#toolbar .status { color: var(--vscode-descriptionForeground, #888); font-size: 11px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 60ch; }
/* Zoom changes the row font through body.style.fontSize; the chrome keeps the
   theme font so the toolbar/dialogs never grow with the viewer text. */
#toolbar, .dialog, .toast { font-size: var(--vscode-editor-font-size, 13px); }
#scroller { flex: 1 1 auto; position: relative; overflow: auto; outline: none; }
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
/* Small-file wrap: natural row heights in normal flow (no huge blank gaps). */
body.fullwrap #rows { position: static; }
body.fullwrap #spacer { height: 0 !important; }
body.fullwrap .row { position: relative; left: auto; right: auto; top: auto !important;
  height: auto; min-height: var(--unit-row-h, 18px); }
body.fullwrap .row .ct { height: auto; }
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
.dialog input[type=text] { flex: 1 1 220px; min-width: 120px;
  color: var(--vscode-input-foreground); background: var(--vscode-input-background);
  border: 1px solid var(--vscode-input-border, transparent); outline: none; padding: 3px 5px; }
.dialog button { color: var(--vscode-button-foreground, #fff);
  background: var(--vscode-button-background, #0e639c); border: none; padding: 3px 9px; cursor: pointer; }
.dialog button.secondary { color: var(--vscode-button-secondaryForeground, #ccc);
  background: var(--vscode-button-secondaryBackground, #3a3d41); }
.dialog button.on { outline: 2px solid var(--vscode-button-background, #0e639c); }
.dialog button:disabled { opacity: .45; cursor: default; }
.dialog .close { margin-left: auto; } /* keep Close pinned to the right edge */
/* replace row: own full-width line under the search row (flex-basis 100%) */
.dialog .dlg-replace { display: flex; flex: 1 1 100%; gap: 6px; align-items: center; }
.dialog .count { min-width: 70px; white-space: nowrap; flex: none; color: var(--vscode-descriptionForeground, #888); font-size: 11px; }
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
`;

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
  private openedSize = 0;
  private openedMtimeMs = 0;

  private readonly session = new EditSession();
  private readonly overlay = new Map<number, string>(); // line → edited text
  /** Line → offsets of every pending patch covering it: one whole-line edit
   * patch, or several replace patches (T2). Cleared wholesale on re-edit. */
  private readonly linePatchOffset = new Map<number, number[]>();
  private editEnabled = false;

  private searchGen = 0;
  private hits: SearchHit[] = [];
  /** Mirrors the webview's "truncated" flag for the last completed search. */
  private hitsTruncated = false;
  /** Needle/options of the last UI search — replace-all re-scans with them. */
  private lastSearch: { needle: string; caseSensitive: boolean } | undefined;
  /** True while a replace-all is running: save and further replaces must wait. */
  private replaceBusy = false;
  /** Original-coordinate offsets of hits already replaced (idempotency). */
  private readonly replacedOffsets = new Set<number>();
  /** Line → cumulative char delta replace patches contributed to the overlay
   * text; a value here marks the line as replace-owned (not user-edited). */
  private readonly replaceLineDelta = new Map<number, number>();

  private html = '';
  private webviewReady = false;
  private firstDataSent = false;
  private readonly readyPromise: Promise<void>;
  private resolveReady!: () => void;

  constructor(uri: vscode.Uri, context: vscode.ExtensionContext, config: ViewerConfig) {
    this.uri = uri;
    this.context = context;
    this.config = config;
    this.syntaxHighlight = config.syntaxHighlight !== false;
    this.wordWrap = config.wordWrap === true;
    this.wrapLines = Math.max(0, Math.min(100, Math.floor(config.wrapLines || 0)));
    this.configWordWrap = this.wordWrap;
    this.configWrapLines = this.wrapLines;
    this.language = detectLanguage(path.basename(uri.fsPath));
    this.tabSize = readEditorTabSize();
    this.S = loadStrings(vscode.env.language);
    const savedFont = context.globalState.get<number>(FONT_SIZE_KEY, 0);
    this.userFontPx = isValidFontPx(savedFont) ? savedFont : 0;
    this.readyPromise = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    this.panel = vscode.window.createWebviewPanel(
      'viewbigfile.viewer',
      path.basename(uri.fsPath),
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true },
    );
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
    this.buildHtml();
    if (!this.openFile()) {
      this.panel.dispose(); // triggers disposeInternal
    }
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
    panels.delete(this.uri.toString());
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
    for (const d of this.disposables.splice(0)) d.dispose();
    this.resolveReady(); // never leave the test bridge hanging
  }

  private openFile(): boolean {
    try {
      // Replace any previous reader: a leaked fd locks rename-over-target on Windows.
      this.indexer?.cancel();
      try { this.reader.close(); } catch { /* first open: not constructed yet */ }
      const st = fs.statSync(this.uri.fsPath);
      if (!st.isFile()) throw new Error('not a regular file');
      this.openedSize = st.size;
      this.openedMtimeMs = st.mtimeMs;
      this.reader = new ChunkReader(this.uri.fsPath);
      this.headSample = this.readHeadSample();
      // The config value seeds the first open only: a dropdown choice (or an
      // 'auto' re-resolution) must survive saves and reopen cycles.
      if (!this.settingInitialized) {
        this.encodingSetting = parseEncodingSetting(this.config.encoding);
        this.configEncoding = this.encodingSetting;
        this.settingInitialized = true;
      }
      this.encoding = this.encodingSetting === 'auto'
        ? resolveAutoEncoding(this.headSample)
        : this.encodingSetting;
      this.indexer = new LineIndexer(this.reader, this.encoding, {
        bomLength: bomLengthFor(this.headSample, this.encoding),
      });
      const idx = this.indexer;
      idx.startScan((p: ScanProgress) => this.onScanProgress(p, idx));
      return true;
    } catch (e) {
      void vscode.window.showErrorMessage(this.S.openFailed(String(e)));
      return false;
    }
  }

  /** First 64 KB: BOM detection, UTF-16 parity, UTF-8 validation sample. */
  private readHeadSample(): Buffer {
    const fd = fs.openSync(this.uri.fsPath, 'r');
    try {
      const len = Math.min(64 * 1024, Math.max(0, this.openedSize));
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
    this.post({
      type: 'scanProgress',
      bytesDone: p.bytesDone,
      totalBytes: p.totalBytes,
      lines: p.lines,
      totalLines: this.indexer.totalLines,
      maxLineBytes: p.maxLineBytes,
    });
  }

  private buildHtml(): void {
    const nonce = crypto.randomUUID();
    let bundle = '';
    try {
      bundle = fs.readFileSync(path.join(this.context.extensionPath, 'out', 'webview.bundle.js'), 'utf8');
    } catch {
      // dev tree without `npm run compile` — webview stays blank but host and
      // test bridge keep working; packaged vsix always ships the bundle
    }
    const csp = `default-src 'none'; style-src ${this.panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    this.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>${CSS}</style>
</head>
<body>
<div id="toolbar"></div>
<div id="scroller" tabindex="0"><div id="spacer"></div><div id="rows"></div></div>
<div id="dialogLayer"></div>
<div id="toastLayer"></div>
<script nonce="${nonce}">${bundle}</script>
</body>
</html>`;
    this.panel.webview.html = this.html;
  }

  // ---- message handling ----

  private post(msg: unknown): void {
    if (this.disposed) return;
    void this.panel.webview.postMessage(msg);
  }

  private onMessage(e: unknown): void {
    if (this.disposed) return;
    const m = e as WebviewToHostMsg | ReplaceOneMsg | ReplaceAllMsg;
    switch (m.type) {
      case 'ready':
        this.webviewReady = true;
        this.post(this.initMsg());
        this.checkReady();
        break;
      case 'reqLines':
        void this.serveLines(m.firstLine, m.count)
          .then((msg) => {
            this.post(msg);
            this.firstDataSent = true;
            this.checkReady();
          })
          .catch(() => undefined); // reader swapped mid-save — next request refetches
        break;
      case 'reqLinesAtOffset':
        void this.serveLinesAtOffset(m.offset, m.count)
          .then((msg) => {
            this.post(msg);
            this.firstDataSent = true;
            this.checkReady();
          })
          .catch(() => undefined);
        break;
      case 'search':
        void this.runSearch(m.needle, m.caseSensitive);
        break;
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
        void this.handleEditLine(m.line, m.newContent).catch(async (err) => {
          // Roll the row back in the webview: the commit already replaced the
          // DOM text, but nothing was applied to the session.
          const prev = this.overlay.get(m.line);
          if (prev !== undefined) {
            this.post({ type: 'lineUpdated', line: m.line, text: this.clipText(prev), total: prev.length });
          } else {
            try {
              const r = await this.indexer.getLines(m.line, 1, this.maxChars());
              if (r.lines.length > 0) {
                this.post({ type: 'lineUpdated', line: m.line, text: r.lines[0], total: r.totals[0] });
              }
            } catch {
              /* reader may be mid-save; the next fetch repaints the row */
            }
          }
          void vscode.window.showErrorMessage(this.S.editFailed(String(err)));
        });
        break;
      case 'save':
        void this.handleSave();
        break;
      case 'copyText':
        // webview clipboard access is unreliable — always via the host
        void vscode.env.clipboard.writeText(m.text);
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
        void this.context.globalState.update(FONT_SIZE_KEY, m.size);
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

  private initMsg(): InitMsg {
    return {
      type: 'init',
      size: this.reader.size,
      encoding: this.encoding,
      encodingSetting: this.encodingSetting,
      encodingOptions: encodingOptions(this.S.auto),
      totalLines: this.indexer.totalLines,
      scanDone: this.indexer.scanDone,
      maxLineDisplayChars: Math.floor(this.config.maxLineDisplayChars),
      maxLineBytes: this.indexer.maxLineBytes,
      tabSize: this.tabSize,
      syntaxHighlight: this.syntaxHighlight,
      language: this.language,
      wordWrap: this.wordWrap,
      wrapLines: this.wrapLines,
      editMode: this.editEnabled,
      dirty: this.session.dirty,
      fontSize: this.userFontPx,
      strings: webviewStrings(this.S),
    };
  }

  private reloadMsg(): ReloadMsg {
    return {
      type: 'reload',
      size: this.reader.size,
      encoding: this.encoding,
      encodingSetting: this.encodingSetting,
      encodingOptions: encodingOptions(this.S.auto),
      totalLines: this.indexer.totalLines,
      scanDone: this.indexer.scanDone,
      maxLineBytes: this.indexer.maxLineBytes,
      tabSize: this.tabSize,
      syntaxHighlight: this.syntaxHighlight,
      language: this.language,
      wordWrap: this.wordWrap,
      wrapLines: this.wrapLines,
    };
  }

  private checkReady(): void {
    if (this.webviewReady && this.firstDataSent) this.resolveReady();
  }

  private maxChars(): number {
    return Math.max(16, Math.floor(this.config.maxLineDisplayChars));
  }

  private clipText(s: string): string {
    const max = this.maxChars();
    return s.length > max ? s.slice(0, max) : s;
  }

  private async serveLines(firstLine: number, count: number): Promise<LinesMsg> {
    const res = await this.indexer.getLines(firstLine, count, this.maxChars());
    return this.toLinesMsg(res);
  }

  private async serveLinesAtOffset(offset: number, count: number): Promise<LinesMsg> {
    const res = await this.indexer.getLinesAtOffset(offset, count, this.maxChars());
    return this.toLinesMsg(res);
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

  // ---- search ----

  private async runSearch(needle: string, caseSensitive: boolean): Promise<void> {
    if (this.replaceBusy) return; // hit offsets are mutating — search after the replace settles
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

  /** Replaces the webview's current hit, then jumps to the next remaining one. */
  private async handleReplaceOne(index: number, replacement: string): Promise<void> {
    if (this.disposed || this.replaceBusy) return;
    if (!this.editEnabled) {
      this.post({ type: 'toast', text: this.S.editDisabled, kind: 'warn' });
      return;
    }
    const hit = this.hits[index];
    if (!hit || this.replacedOffsets.has(hit.offset)) return;
    let insert: Buffer;
    try {
      insert = this.encodeText(replacement);
    } catch (e) {
      this.post({ type: 'toast', text: String(e), kind: 'error' });
      return;
    }
    let r: ReplaceOutcome;
    try {
      r = await this.applyHitReplacements([hit], insert, replacement);
    } catch (e) {
      void vscode.window.showErrorMessage(this.S.replaceFailed(String(e)));
      return;
    }
    if (r.replaced === 0) {
      if (r.skipped > 0) this.post({ type: 'toast', text: this.S.replaceSkipped(r.skipped), kind: 'warn' });
      return;
    }
    for (const u of r.updatedLines) {
      this.post({ type: 'lineUpdated', line: u.line, text: this.clipText(u.text), total: u.text.length });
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
    if (this.disposed || this.replaceBusy) return;
    if (!this.editEnabled) {
      this.post({ type: 'toast', text: this.S.editDisabled, kind: 'warn' });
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
    this.replaceBusy = true;
    this.searchGen++; // cancel any in-flight UI search — hit offsets are about to move
    let total = 0;
    let skipped = 0;
    let watermark = -1; // original-coordinate end of the last processed hit
    try {
      for (;;) {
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
            shouldStop: () => this.disposed || batch.length >= MAX_HITS,
          },
        );
        if (this.disposed) return;
        if (batch.length === 0) break;
        const r = await this.applyHitReplacements(batch, insert, replacement);
        total += r.replaced;
        skipped += r.skipped;
        const last = batch[batch.length - 1];
        watermark = last.offset + last.length;
        if (batch.length < MAX_HITS) break; // scan reached EOF — nothing left behind
      }
    } catch (e) {
      if (!this.disposed) void vscode.window.showErrorMessage(this.S.replaceFailed(String(e)));
    } finally {
      this.replaceBusy = false;
    }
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
  ): Promise<{ replaced: number; skipped: number; updatedLines: { line: number; text: string }[] }> {
    const sorted = [...hits].sort((a, b) => a.offset - b.offset);
    const patches = patchesForHits(sorted, insert);
    let replaced = 0;
    let skipped = 0;
    const updatedLines: { line: number; text: string }[] = [];
    // Per-line composition state: hits arrive ascending, so consecutive hits
    // on one line are spliced into the same base text (cursor + delta math).
    let line = -1;
    let lineEnd = -1;
    let text = '';
    let charCursor = 0; // original-domain chars of the line consumed up to byteCursor
    let byteCursor = -1; // original-coordinate read cursor inside the line
    let delta = 0; // cumulative char delta prior replacements contributed
    let pendingOffsets: number[] = [];
    let dirty = false;
    const flushLine = (): void => {
      if (!dirty) return;
      this.overlay.set(line, text);
      this.linePatchOffset.set(line, pendingOffsets);
      this.replaceLineDelta.set(line, delta);
      updatedLines.push({ line, text });
      dirty = false;
    };
    for (let i = 0; i < sorted.length; i++) {
      const hit = sorted[i];
      if (this.replacedOffsets.has(hit.offset)) {
        skipped++;
        continue;
      }
      if (hit.offset < byteCursor || hit.offset >= lineEnd) {
        flushLine();
        const r = await this.indexer.getLinesAtOffset(hit.offset, 1, this.maxChars());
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
        pendingOffsets = [...(this.linePatchOffset.get(line) ?? [])];
      }
      if (hit.offset > byteCursor) {
        charCursor += this.decodeBytes(await this.reader.read(byteCursor, hit.offset - byteCursor)).length;
        byteCursor = hit.offset;
      }
      const hitChars = this.decodeBytes(await this.reader.read(hit.offset, hit.length)).length;
      const start = charCursor + delta;
      text = text.slice(0, start) + replacement + text.slice(start + hitChars);
      delta += replacement.length - hitChars;
      charCursor += hitChars;
      byteCursor = hit.offset + hit.length;
      this.session.applyPatch(patches[i]);
      pendingOffsets.push(patches[i].offset);
      this.replacedOffsets.add(hit.offset);
      replaced++;
      dirty = true;
    }
    flushLine();
    return { replaced, skipped, updatedLines };
  }

  // ---- editing ----

  async toggleEdit(): Promise<void> {
    if (this.disposed) return;
    if (!this.editEnabled) {
      const pick = await vscode.window.showWarningMessage(this.S.editWarnTitle, { modal: true, detail: this.S.editWarnDetail }, this.S.editEnable);
      if (pick !== this.S.editEnable) return;
    }
    this.setEditEnabled(!this.editEnabled);
  }

  private setEditEnabled(v: boolean): void {
    this.editEnabled = v;
    void vscode.commands.executeCommand('setContext', 'viewbigfileEditable', v);
    this.post({ type: 'editMode', enabled: v });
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
    this.post({ type: 'lineUpdated', line, text: this.clipText(newContent), total: newContent.length });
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

  async handleSave(): Promise<SaveResult> {
    if (this.disposed) return { ok: false, error: 'panel disposed' };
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
    // Backup gate (T2): per setting, before any byte is written. A failed or
    // declined backup aborts the save — the file stays exactly as it was.
    if (this.config.saveBackup !== 'never') {
      let doBackup = this.config.saveBackup === 'always';
      if (this.config.saveBackup === 'ask') {
        const pick = await vscode.window.showWarningMessage(
          this.S.backupAskTitle,
          this.S.backupAndSave,
          this.S.saveWithoutBackup,
          this.S.cancel,
        );
        if (pick === this.S.backupAndSave) doBackup = true;
        else if (pick !== this.S.saveWithoutBackup) {
          const r: SaveResult = { ok: false, error: this.S.cancel };
          this.post({ type: 'saveDone', ok: false, error: r.error });
          return r;
        }
      }
      if (doBackup) {
        try {
          const target = backupTargetPath(this.uri.fsPath, fs.existsSync(`${this.uri.fsPath}.bak`), new Date());
          await fs.promises.copyFile(this.uri.fsPath, target);
        } catch (e) {
          const r: SaveResult = { ok: false, error: this.S.backupFailed(String(e)) };
          this.post({ type: 'saveDone', ok: false, error: r.error });
          return r;
        }
      }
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

  // ---- command surface ----

  saveFromCommand(): void {
    void this.handleSave();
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
    void this.context.globalState.update(FONT_SIZE_KEY, 0);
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
      this.wordWrap = nextWrap;
    }
    if (nextWrapLines !== this.configWrapLines) {
      this.configWrapLines = nextWrapLines;
      this.wrapLines = nextWrapLines;
    }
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
      maxLineDisplayChars: Math.max(16, Math.floor(cfg.maxLineDisplayChars)),
      tabSize: this.tabSize,
      syntaxHighlight: this.syntaxHighlight,
      language: this.language,
      wordWrap: this.wordWrap,
      wrapLines: this.wrapLines,
    });
  }

  /** `editor.tabSize` changed — display-only (CSS tab-size), never rewrites text. */
  updateTabSize(): void {
    const next = readEditorTabSize();
    if (next === this.tabSize) return;
    this.tabSize = next;
    this.post({
      type: 'config',
      maxLineDisplayChars: Math.max(16, Math.floor(this.config.maxLineDisplayChars)),
      tabSize: this.tabSize,
      syntaxHighlight: this.syntaxHighlight,
      language: this.language,
      wordWrap: this.wordWrap,
      wrapLines: this.wrapLines,
    });
  }

  /** Toolbar word-wrap toggle (session-only; the setting seeds new panels). */
  setWordWrap(enabled: boolean): void {
    this.wordWrap = enabled;
    this.post({
      type: 'config',
      maxLineDisplayChars: Math.max(16, Math.floor(this.config.maxLineDisplayChars)),
      tabSize: this.tabSize,
      syntaxHighlight: this.syntaxHighlight,
      language: this.language,
      wordWrap: this.wordWrap,
      wrapLines: this.wrapLines,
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
      totalLines: this.indexer?.totalLines ?? 0,
      scanDone: this.indexer?.scanDone ?? false,
      dirty: this.session.dirty,
      editEnabled: this.editEnabled,
      hits: this.hits.length,
    };
  }

  async reqLinesForTest(firstLine: number, count: number): Promise<LinesMsg> {
    return this.serveLines(firstLine, count);
  }

  async searchForTest(needle: string, caseSensitive: boolean): Promise<SearchHit[]> {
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
