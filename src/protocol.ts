/**
 * Message protocol shared between the extension host (viewerPanel.ts) and the
 * webview (webview/main.ts). Pure types only — no imports, so both the node
 * bundle and the browser bundle can reference it without pulling dependencies.
 */

export type TextEncoding = 'utf8' | 'utf16le' | 'utf16be';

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
  totalLines: number;
  scanDone: boolean;
  maxLineDisplayChars: number;
  editMode: boolean;
  dirty: boolean;
  strings: WebviewStrings;
}
export interface LinesMsg {
  type: 'lines';
  firstLine: number;
  /** Host-side truncated line text (≤ maxLineDisplayChars chars). */
  lines: string[];
  /** Full char count per line, or -1 when the line exceeds the fetch cap. */
  totals: number[];
  /** Original byte offset of each line start (hit highlighting math). */
  offsets: number[];
  totalLines: number;
  scanDone: boolean;
}
export interface ScanProgressMsg {
  type: 'scanProgress';
  bytesDone: number;
  totalBytes: number;
  lines: number;
  totalLines: number;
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
  totalLines: number;
  scanDone: boolean;
}
export interface ConfigMsg {
  type: 'config';
  maxLineDisplayChars: number;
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
  | { type: 'openSearch' }
  | { type: 'doSearchNext' }
  | { type: 'doSearchPrev' };

// ---- webview → host ----
export interface ReqLinesMsg {
  type: 'reqLines';
  firstLine: number;
  count: number;
}
export interface ReqLinesAtOffsetMsg {
  type: 'reqLinesAtOffset';
  offset: number;
  count: number;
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

export type WebviewToHostMsg =
  | { type: 'ready' }
  | ReqLinesMsg
  | ReqLinesAtOffsetMsg
  | SearchMsg
  | SearchNavMsg
  | { type: 'editToggle' }
  | EditLineMsg
  | { type: 'save' }
  | CopyTextMsg;
