/**
 * Message protocol shared between the extension host (viewerPanel.ts) and the
 * webview (webview/main.ts). Pure types only — no imports, so both the node
 * bundle and the browser bundle can reference it without pulling dependencies.
 */

/**
 * Text encodings resolved for a file (never 'auto'). The `utf8`/`utf16le`
 * spelling is the big-file viewer's own wire vocabulary — do not rename.
 */
export type TextEncoding =
  | 'utf8'
  | 'utf16le'
  | 'utf16be'
  | 'gbk'
  | 'gb18030'
  | 'big5'
  | 'shift_jis'
  | 'euc-kr'
  | 'windows-1252'
  | 'iso-8859-1'
  | 'ascii';

/** Configuration / dropdown value: an explicit encoding or automatic detection. */
export type EncodingSetting = 'auto' | TextEncoding;

/** One entry of the encoding dropdown (labels are pre-localized host-side). */
export interface EncodingOptionJson {
  id: EncodingSetting;
  label: string;
}

/** Plain-string UI labels shipped to the webview (functions cannot cross postMessage). */
export interface WebviewStrings {
  readonly search: string;
  readonly caseSensitive: string;
  readonly nextHit: string;
  readonly prevHit: string;
  readonly close: string;
  readonly edit: string;
  readonly save: string;
  readonly unsaved: string;
  readonly editing: string;
  readonly readOnly: string;
  readonly saved: string;
  readonly noHits: string;
  readonly hitsSuffix: string;
  readonly hitsOfFmt: string; // "{i}/{n}"
  readonly searchPlaceholder: string;
  readonly moreFmt: string; // "…(+{n} more)"
  readonly linesFmt: string; // "{n} lines"
  readonly indexingFmt: string; // "indexing {p}%"
  readonly searchingFmt: string; // "searching {p}%"
  readonly editHint: string;
  /** Shown when a truncated line is clicked in edit mode (text is not the full line). */
  readonly editTruncated: string;
  /** Shown when an unlimited-display sliced line is clicked in edit mode. */
  readonly editSliced?: string;
  readonly goto: string;
  readonly gotoTitle: string;
  readonly go: string;
  readonly encoding: string;
  readonly auto: string;
  /** Toolbar label for the word-wrap toggle. */
  readonly wrap: string;
  /** Ctrl+A in the virtualized view selects rendered rows only. */
  readonly selectAllWarn: string;
}
export interface SearchHitJson {
  offset: number;
  length: number;
}

// ---- host → webview ----
export interface InitMsg {
  type: 'init';
  size: number;
  encoding: TextEncoding;
  encodingSetting: EncodingSetting;
  encodingOptions: EncodingOptionJson[];
  totalLines: number;
  scanDone: boolean;
  maxLineDisplayChars: number;
  /** Longest line content so far in bytes (wrap-mode row sizing). */
  maxLineBytes: number;
  tabSize: number;
  syntaxHighlight: boolean;
  language: string;
  wordWrap: boolean;
  /** 0 = auto (derive the visual line cap from the viewport); 1..100 = fixed. */
  wrapLines: number;
  editMode: boolean;
  dirty: boolean;
  /** User zoom in px; 0 = follow the theme's editor font size. */
  fontSize: number;
  strings: WebviewStrings;
  /** Viewport byte offset to restore in the same-tab mode switch/reload init. */
  initialByteOffset?: number;
  /** True when the carried byte offset is only an index estimate (mode
   * switch after a save whose line start could not be resolved exactly). */
  initialOffsetEstimated?: boolean;
}
export interface LinesMsg {
  type: 'lines';
  firstLine: number;
  /** Host-side truncated line text (≤ maxLineDisplayChars chars); unlimited
   * mode delivers short lines complete and long lines as a bounded prefix. */
  lines: string[];
  /** Full char count per line, or -1 when the line exceeds the fetch cap. */
  totals: number[];
  /** Original byte offset of each line start (hit highlighting math). */
  offsets: number[];
  totalLines: number;
  scanDone: boolean;
  /** Unlimited display: true when lines[i] is only a slice of the line and the
   * rest must be requested through reqLineSlice. */
  partial?: boolean[];
  /** True when totals[i] is a correctable byte-ratio estimate (multibyte). */
  totalEstimated?: boolean[];
  /** Content bytes per line (excluding terminator), for wrap layout estimates. */
  contentBytes?: number[];
  /** Webview data-generation echo: a reply served for an older epoch (reload/
   * encoding swap reset the cache) is dropped instead of repainting it. */
  gen?: number;
  /** Failure text when the host could not serve this batch (webview clears its
   * in-flight window and retries instead of staying blank). */
  error?: string;
}
export interface ScanProgressMsg {
  type: 'scanProgress';
  bytesDone: number;
  totalBytes: number;
  lines: number;
  totalLines: number;
  /** Longest line content so far in bytes — wrap-mode row sizing. */
  maxLineBytes: number;
  /** True on the final progress report when the background scan finished. */
  scanDone?: boolean;
}
export interface SearchProgressMsg {
  type: 'searchProgress';
  bytesDone: number;
  totalBytes: number;
}
export interface SearchDoneMsg {
  type: 'searchDone';
  hits: SearchHitJson[];
  truncated: boolean;
}
export interface GotoOffsetMsg {
  type: 'gotoOffset';
  offset: number;
  length: number;
  index: number;
  total: number;
  line: number;
  charStart: number;
  charEnd: number;
}
export interface GotoLineMsg {
  type: 'gotoLine';
  line: number;
}
export interface EditModeMsg {
  type: 'editMode';
  enabled: boolean;
}
export interface DirtyMsg {
  type: 'dirty';
  dirty: boolean;
}
export interface LineUpdatedMsg {
  type: 'lineUpdated';
  line: number;
  text: string;
  total: number;
}
export interface SaveDoneMsg {
  type: 'saveDone';
  ok: boolean;
  error?: string;
}
export interface ReloadMsg {
  type: 'reload';
  size: number;
  encoding: TextEncoding;
  encodingSetting: EncodingSetting;
  encodingOptions: EncodingOptionJson[];
  totalLines: number;
  scanDone: boolean;
  /** Longest line content so far in bytes (wrap-mode row sizing). */
  maxLineBytes: number;
  tabSize: number;
  syntaxHighlight: boolean;
  language: string;
  wordWrap: boolean;
  wrapLines: number;
}
export interface ConfigMsg {
  type: 'config';
  maxLineDisplayChars: number;
  tabSize: number;
  syntaxHighlight: boolean;
  language: string;
  wordWrap: boolean;
  wrapLines: number;
}
export interface LineOffsetMsg {
  type: 'lineOffset';
  line: number;
  /** Byte offset of the line start; -1 when the host cannot locate it. */
  offset: number;
  /** False when `offset` is an index estimate (not the exact line start). */
  exact?: boolean;
}
export interface InitialEstimateMsg {
  type: 'initialEstimate';
  offset: number;
  /** Estimated line containing `offset` while the background scan is running. */
  line: number;
  totalLines: number;
}
export interface ToastMsg {
  type: 'toast';
  text: string;
  kind: 'info' | 'warn' | 'error';
}

/** On-demand text slice of one (possibly very long) line. Char offsets are
 * UTF-16 code units of the decoded line. */
export interface LineSliceMsg {
  type: 'lineSlice';
  id: number;
  line: number;
  charStart: number;
  text: string;
  /** Full char count of the line, or -1 when unknown (multibyte). */
  total: number;
  /** True when this slice reaches the end of the line. */
  done: boolean;
  /** Webview data generation echo: replies from a reset/encoding/mode epoch
   * are ignored so a stale slice cannot overwrite fresh state. */
  gen?: number;
  /** True when `total` is a byte-ratio estimate rather than an exact count. */
  totalEstimated?: boolean;
  /** Exact byte offset of line+1's start (span walk), omitted at EOF/unknown:
   * lets hit windows end at the true line end instead of a padded terminator. */
  nextOffset?: number;
  /** Failure text: the webview clears the in-flight record and retries. */
  error?: string;
}

export type HostToWebviewMsg =
  | InitMsg
  | LinesMsg
  | ScanProgressMsg
  | SearchProgressMsg
  | SearchDoneMsg
  | GotoOffsetMsg
  | GotoLineMsg
  | EditModeMsg
  | DirtyMsg
  | LineUpdatedMsg
  | SaveDoneMsg
  | ReloadMsg
  | ConfigMsg
  | ToastMsg
  | LineOffsetMsg
  | InitialEstimateMsg
  | LineSliceMsg
  | { type: 'openSearch' }
  | { type: 'openGoto' }
  | { type: 'doSearchNext' }
  | { type: 'doSearchPrev' }
  /** Explicit zoom from the host (0 = follow the theme editor font size). */
  | { type: 'fontSize'; size: number }
  /** Step the current size by ±1 px — the webview owns the baseline. */
  | { type: 'fontSizeStep'; dir: 1 | -1 }
  /** T12a: host command asks the webview to report its viewport byte offset
   * and dirty flag via a `toggleMode` reply (target omitted = flip mode). */
  | RequestModeSwitchMsg;

export interface RequestModeSwitchMsg {
  type: 'requestModeSwitch';
  target?: 'text' | 'binary';
}

// ---- webview → host ----
export interface ReqLinesMsg {
  type: 'reqLines';
  firstLine: number;
  count: number;
  /** Optional viewport-sized initial slice budget (chars) for long lines. */
  sliceChars?: number;
  /** Optional mode stamp: a stale webview's request cannot be served in the
   * other mode. Omitted by older webviews (host falls back to its own mode). */
  mode?: 'text' | 'binary';
  /** Webview data generation: echoed on the reply so a batch served for a
   * previous epoch (reload/encoding swap) is dropped webview-side. */
  gen?: number;
}
export interface ReqLinesAtOffsetMsg {
  type: 'reqLinesAtOffset';
  offset: number;
  count: number;
  /** Optional viewport-sized initial slice budget (chars) for long lines. */
  sliceChars?: number;
  /** True only for mode-switch initial locate/correction requests: lets the
   * host answer with an estimate instead of awaiting the whole scan. */
  initialLocate?: boolean;
  /** Optional mode stamp (see ReqLinesMsg.mode). */
  mode?: 'text' | 'binary';
  /** Webview data generation echo (see ReqLinesMsg.gen). */
  gen?: number;
}
export interface LineOffsetRequestMsg {
  type: 'lineOffsetRequest';
  /** 0-based text line whose start offset the webview needs before switching. */
  line: number;
  /** Optional mode stamp: only a text-mode webview needs a line offset. */
  mode?: 'text' | 'binary';
}
export interface SearchMsg {
  type: 'search';
  needle: string;
  caseSensitive: boolean;
}
export interface SearchNavMsg {
  type: 'searchNext' | 'searchPrev';
  fromOffset: number;
}
export interface EditLineMsg {
  type: 'editLine';
  line: number;
  newContent: string;
}
export interface CopyTextMsg {
  type: 'copyText';
  text: string;
}
export interface SetEncodingMsg {
  type: 'setEncoding';
  setting: EncodingSetting;
}
export interface GotoLineRequestMsg {
  type: 'gotoLineRequest';
  line: number;
}
export interface SetWordWrapMsg {
  type: 'setWordWrap';
  enabled: boolean;
}
export interface SetFontSizeMsg {
  type: 'setFontSize';
  /** 0 = follow the theme editor font size; 8..40 = explicit px. */
  size: number;
}

/** Ask the host for a text slice of a long line (only emitted for sliced rows). */
export interface ReqLineSliceMsg {
  type: 'reqLineSlice';
  id: number;
  line: number;
  charStart: number;
  charCount: number;
  /** Webview data generation (resetCache/encoding epoch guard). */
  gen?: number;
  mode?: 'text' | 'binary';
}

/** Copy a character range across lines; the host fills in complete line text
 * (expanding sliced endpoints when asked) and writes it to the clipboard. */
export interface CopyRangeTextMsg {
  type: 'copyRangeText';
  fromLine: number;
  fromChar: number;
  toLine: number;
  toChar: number;
  expandFrom?: boolean;
  expandTo?: boolean;
}

/** T12a: toolbar button / host mode-switch request reports the current mode
 * target, the top visible row's start byte offset, and the webview dirty flag.
 * The host re-resolves the offset from `topLine` + `topLineInnerOffset` after
 * saving so variable-length edits do not make it drift. */
export interface ToggleModeMsg {
  type: 'toggleMode';
  target: 'text' | 'binary';
  topByteOffset: number;
  /** Informational only: the host judges true dirty state after editChain. */
  dirty: boolean;
  /** First visible line (text) or hex row (binary). */
  topLine?: number;
  /** Byte offset inside the top line (wrapped intra-line viewport position). */
  topLineInnerOffset?: number;
  /** False when `topByteOffset` is an index estimate (host must label it). */
  topByteOffsetExact?: boolean;
}

export type WebviewToHostMsg =
  | { type: 'ready' }
  | ReqLinesMsg
  | ReqLinesAtOffsetMsg
  | LineOffsetRequestMsg
  | SearchMsg
  | SearchNavMsg
  | { type: 'editToggle' }
  | EditLineMsg
  | { type: 'save' }
  | CopyTextMsg
  | SetEncodingMsg
  | GotoLineRequestMsg
  | SetWordWrapMsg
  | SetFontSizeMsg
  | ToggleModeMsg
  | ReqLineSliceMsg
  | CopyRangeTextMsg;
