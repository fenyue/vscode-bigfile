/**
 * BOM detection + background line index.
 *
 * The scanner streams 8 MB chunks once and records the byte offset of every
 * `sampleEvery`-th line start in a growable Float64Array (plain numbers —
 * offsets beyond 2^31 must never truncate, plan red line #1). Line content is
 * served by seeking to the nearest sample and walking forward, so memory stays
 * bounded no matter how large the file is (red line #2).
 *
 * Newline support: \n, \r\n and lone \r in UTF-8; in UTF-16 the same code
 * units (0A 00 for LE, 00 0A for BE). A trailing newline never creates an
 * extra empty line; a file with content and no trailing newline has its last
 * line counted.
 */
import type { RandomReadFile } from './chunkReader.js';
import type { TextEncoding } from './protocol.js';
import { decodeTextRaw, newlineStep, resolveAutoEncoding, scanCompatible, textDecoderLabel } from './encoding.js';

export type { TextEncoding };

/**
 * Detects encoding from a head sample (up to 64 KB; a 4-byte sample still
 * works). BOMs are checked first, then `resolveAutoEncoding` handles the
 * zero-byte / UTF-8-validation / windows-1252 fallback chain.
 */
export function detectEncoding(head: Buffer): TextEncoding {
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) return 'utf16le';
  if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) return 'utf16be';
  return resolveAutoEncoding(head);
}

/**
 * BOM length to skip at the file head. Any BOM is skipped regardless of the
 * currently selected encoding (a forced UTF-16 decode of a UTF-8-BOM file must
 * not treat the BOM as content); only UTF-16 without any BOM has none.
 */
export function bomLengthFor(head: Buffer, _encoding: TextEncoding): number {
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return 3;
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) return 2;
  if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) return 2;
  return 0;
}

export interface LineIndexerOptions {
  /** Record every N-th line start (default 1024). */
  sampleEvery?: number;
  /** Bytes skipped at the file head (BOM length, default 0). */
  bomLength?: number;
}

export interface LineSpan {
  /** Byte offset of the line's first content byte (after BOM). */
  offset: number;
  /** Content bytes, excluding the terminator. */
  contentBytes: number;
  /** Terminator bytes after the content (0 for the final unterminated line). */
  terminatorBytes: number;
}

/** Sparse char↔byte checkpoints for one variable-width line. `offsets[i]` is
 * the byte position (relative to the line's content start) of char
 * `chars[i]`; both endpoints sit on complete-character boundaries. */
interface LineCharMap {
  offsets: number[];
  chars: number[];
  totalChars: number;
  contentBytes: number;
  /** Byte position the checkpoint table covers so far: builds are incremental
   * and bounded per call, so a huge line decodes only up to the requested
   * window and later calls resume from here (T12b P1-7). */
  builtBytes: number;
  /** True when builtBytes reached contentBytes — totalChars is then exact. */
  complete: boolean;
  /** Encoding the map was decoded with: an in-flight build must never mix
   * chunks from two decoders (T12b P1-8). */
  encoding: TextEncoding;
}

export interface LinesResult {
  firstLine: number;
  lines: string[];
  totals: number[];
  offsets: number[];
}

/** Unlimited-display batch: `lines` carries the full text for normal lines and
 * a bounded visible prefix for long lines (`partial[i] === true`). Full text of
 * a partial line is fetched on demand through `getLineSlice`. */
export interface SlicedLinesResult extends LinesResult {
  partial: boolean[];
  contentBytes: number[];
  /** True when totals[i] is a byte-ratio estimate (multibyte lines); the webview
   * treats it as correctable and recomputes layout when an exact slice lands. */
  totalEstimated?: boolean[];
}

export interface ScanProgress {
  bytesDone: number;
  totalBytes: number;
  lines: number;
  /** Longest line content seen so far, in bytes (conservative visual columns). */
  maxLineBytes: number;
}

const SCAN_CHUNK = 8 * 1024 * 1024;
const WALK_CHUNK = 256 * 1024;
/** Per-line byte cap while fetching content when maxChars is unlimited. */
const WALK_BYTE_CAP = 8 * 1024 * 1024;
/** Bounded line → span cache; repeated getLines() over long lines answer
 * from here instead of re-walking from the nearest sample each time. */
const SPAN_CACHE_LIMIT = 8192;
/** Adaptive sampling: record a reference point every ~1MB of bytes, or every
 * half the span-cache window of lines, so any jump walks at most one bracket
 * (≤ ~1MB bytes, ≤ SPAN_CACHE_LIMIT/2 lines) and reads ≤ 16MB. */
const SAMPLE_BYTE_INTERVAL = 1024 * 1024;
const SAMPLE_LINE_INTERVAL = SPAN_CACHE_LIMIT / 2;
/** Exact spans recorded for the first lines during the scan. Sparse-long-line
 * files (ISO images) fit completely, so line-jumps read only the visible
 * prefixes; dense files fall back to the bounded sample brackets. */
const MAX_INDEXED_LINES = 1 << 16;
/** Chunk size for uncached sequential reads (long line reads yield between
 * chunks so one host event-loop turn never blocks for long). */
const STREAM_CHUNK = 512 * 1024;
/** Lines up to this many content bytes are delivered in full even in
 * unlimited mode; longer lines are sliced on demand. */
export const DIRECT_LINE_BYTES = 32 * 1024;
/** Whole files up to this size use the natural-flow wrap view, so every line
 * can be delivered in full (keeps sliced rendering out of the full-wrap path). */
const FULL_RELOAD_DIRECT_BYTES = 256 * 1024;
/** Fallback prefix chars when a caller does not pass a viewport-sized budget. */
export const DEFAULT_INITIAL_SLICE_CHARS = 8192;
/** Window bytes fetched per checkpoint while building a variable-width line's
 * char↔byte map. Keeps every slice read bounded and yields between chunks. */
const CHAR_MAP_CHUNK_BYTES = 64 * 1024;
/** Per-line char↔byte checkpoint caches kept for variable-width slicing. */
const CHAR_MAP_LINE_LIMIT = 8;
const CHAR_MAP_CHECKPOINT_LIMIT = 4096;
/** Byte window fast path for a slice that starts at char 0 (first paint). */
const PREFIX_SLICE_MAX_CHARS = 16 * 1024;
/** Lines whose content fits this budget still finish their char↔byte map in
 * one call (exact totals on the first mid-line slice, previous contract);
 * longer lines build incrementally and report a correctable estimate until a
 * slice near the tail completes the map (T12b P1-7). */
const CHAR_MAP_COMPLETE_BUDGET_BYTES = 4 * 1024 * 1024;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function greatestSampleLineIndex(sampleLines: ArrayLike<number>, n: number, line: number): number {
  let lo = 0;
  let hi = n - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (sampleLines[mid] <= line) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function greatestCheckpointAtOrBefore(map: LineCharMap, char: number): number {
  let lo = 0;
  let hi = map.chars.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (map.chars[mid] <= char) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Adaptive (non-uniform) counterpart of `offsetOfLineFromSamples`: exact on
 * recorded sample lines, linear interpolation between samples, last-interval
 * extrapolation while scanning, and (after scanDone) tail interpolation toward
 * `endOffset` using `totalLines`.
 */
export function offsetOfLineFromAdaptiveSamples(
  samples: ArrayLike<number>,
  sampleLines: ArrayLike<number>,
  line: number,
  endOffset: number,
  totalLines = 0,
  extrapolate = false,
): number {
  const n = Math.min(samples.length, sampleLines.length);
  if (n === 0) return 0;
  const l = Math.floor(line);
  if (!(l > 0)) return samples[0];
  const k = Math.max(0, greatestSampleLineIndex(sampleLines, n, l));
  if (sampleLines[k] === l) return samples[k];
  if (k + 1 < n) {
    const l0 = sampleLines[k];
    const l1 = sampleLines[k + 1];
    const o0 = samples[k];
    const o1 = samples[k + 1];
    if (l1 > l0) return Math.round(o0 + ((l - l0) / (l1 - l0)) * (o1 - o0));
    return o0;
  }
  const last = n - 1;
  const lastLine = sampleLines[last];
  const lastOff = samples[last];
  if (extrapolate) {
    if (n >= 2) {
      const dl = sampleLines[last] - sampleLines[last - 1];
      const doff = samples[last] - samples[last - 1];
      if (dl > 0 && doff > 0) {
        const est = Math.round(lastOff + ((l - lastLine) * doff) / dl);
        return Math.max(lastOff, Math.min(est, Math.max(lastOff, endOffset)));
      }
    }
    if (totalLines > 1) {
      const frac = Math.min(l, totalLines - 1) / (totalLines - 1);
      return Math.max(lastOff, Math.min(endOffset, Math.round(frac * endOffset)));
    }
    return lastOff;
  }
  const total = Math.max(1, Math.floor(totalLines));
  if (total > 1 && l > lastLine) {
    const frac = (Math.min(l, total - 1) - lastLine) / Math.max(1, total - 1 - lastLine);
    return Math.max(lastOff, Math.min(endOffset, Math.round(lastOff + frac * (endOffset - lastOff))));
  }
  return lastOff;
}

/** Adaptive counterpart of `estimateLineForOffset`. */
export function estimateLineForOffsetAdaptive(
  samples: ArrayLike<number>,
  sampleLines: ArrayLike<number>,
  offset: number,
  totalLines: number,
  fileSize = 0,
  scannedBytes?: number,
  completedLines?: number,
): number {
  const total = Math.max(1, Math.floor(totalLines));
  const clamp = (v: number): number => Math.max(0, Math.min(total - 1, Math.floor(v)));
  if (!Number.isFinite(offset) || offset <= 0) return 0;
  const n = Math.min(samples.length, sampleLines.length);
  if (n >= 1) {
    if (offset <= samples[0]) return 0;
    let lo = 0;
    let hi = n - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (samples[mid] <= offset) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best < n - 1) {
      const s0 = samples[best];
      const s1 = samples[best + 1];
      const l0 = sampleLines[best];
      const l1 = sampleLines[best + 1];
      if (s1 > s0 && l1 > l0) return clamp(l0 + ((offset - s0) / (s1 - s0)) * (l1 - l0));
      return clamp(l0);
    }
    if (n >= 2) {
      const s0 = samples[n - 2];
      const s1 = samples[n - 1];
      const l0 = sampleLines[n - 2];
      const l1 = sampleLines[n - 1];
      if (s1 > s0 && l1 > l0) return clamp(l1 + ((offset - s1) / (s1 - s0)) * (l1 - l0));
      return clamp(l1);
    }
  }
  if (scannedBytes !== undefined && completedLines !== undefined) {
    if (!(scannedBytes > 0) || !(completedLines > 0)) return 0;
    return clamp((offset / scannedBytes) * completedLines);
  }
  if (fileSize > 0 && Number.isFinite(fileSize)) {
    return clamp((offset / fileSize) * total);
  }
  return 0;
}

/**
 * Pure line-start estimator shared by the indexer and unit tests.
 * - Exact on recorded sample boundaries.
 * - Linear interpolation inside a sample bracket.
 * - With `extrapolate`, lines beyond the last sample use the last sample
 *   interval (scan in progress); otherwise the tail interpolates toward
 *   `endOffset` (scan complete, preserved legacy behaviour).
 */
export function offsetOfLineFromSamples(
  samples: ArrayLike<number>,
  sampleEvery: number,
  line: number,
  endOffset: number,
  extrapolate = false,
): number {
  const n = samples.length;
  if (n === 0) return 0;
  const l = Math.floor(line);
  if (!(l > 0) || !(sampleEvery > 0)) return samples[0];
  const k = Math.floor(l / sampleEvery);
  if (l === k * sampleEvery && k < n) return samples[k];
  if (k + 1 < n) {
    const s0 = samples[k];
    const s1 = samples[k + 1];
    const frac = (l - k * sampleEvery) / sampleEvery;
    return Math.round(s0 + frac * (s1 - s0));
  }
  if (extrapolate && n >= 2 && l > (n - 1) * sampleEvery) {
    const last = n - 1;
    const s0 = samples[last - 1];
    const s1 = samples[last];
    const perLine = (s1 - s0) / sampleEvery;
    if (perLine > 0) {
      const est = Math.round(s1 + (l - last * sampleEvery) * perLine);
      return Math.max(s1, Math.min(est, Math.max(s1, endOffset)));
    }
  }
  if (!extrapolate && k >= n) return endOffset;
  const lastIdx = Math.min(k, n - 1);
  const s0 = samples[lastIdx];
  const frac = (l - lastIdx * sampleEvery) / sampleEvery;
  return Math.round(s0 + frac * (Math.max(s0, endOffset) - s0));
}

/**
 * Pure inverse estimator: line number containing a byte offset while the
 * background scan is still running, using recorded sample points (interpolate
 * inside a bracket, extrapolate past the last sample via its interval). With
 * fewer than two samples it extrapolates linearly from the scanned prefix when
 * that prefix is supplied (ISO-like files have no newlines there, so the
 * file-size fallback against the synthetic ceil(size/100) line count would
 * report millions of lines); without a scanned prefix it keeps the legacy
 * file-size proportion used by existing callers/tests.
 */
export function estimateLineForOffset(
  samples: ArrayLike<number>,
  sampleEvery: number,
  offset: number,
  totalLines: number,
  fileSize = 0,
  scannedBytes?: number,
  completedLines?: number,
): number {
  const total = Math.max(1, Math.floor(totalLines));
  const clamp = (v: number): number => Math.max(0, Math.min(total - 1, Math.floor(v)));
  if (!Number.isFinite(offset) || offset <= 0 || !(sampleEvery > 0)) return 0;
  const n = samples.length;
  if (n >= 2) {
    if (offset <= samples[0]) return 0;
    let lo = 0;
    let hi = n - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (samples[mid] <= offset) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best >= n - 1) {
      const s0 = samples[n - 2];
      const s1 = samples[n - 1];
      if (s1 > s0) {
        const est = (n - 1) * sampleEvery + ((offset - s1) / (s1 - s0)) * sampleEvery;
        return clamp(est);
      }
      return clamp((n - 1) * sampleEvery);
    }
    const s0 = samples[best];
    const s1 = samples[best + 1];
    if (s1 > s0) {
      const est = best * sampleEvery + ((offset - s0) / (s1 - s0)) * sampleEvery;
      return clamp(est);
    }
    return clamp(best * sampleEvery);
  }
  if (n === 1 && samples[0] !== undefined && offset <= samples[0]) return 0;
  if (scannedBytes !== undefined && completedLines !== undefined) {
    // Conservative: with no completed prefix evidence we cannot estimate at
    // all — report line 0 rather than a fake total-derived line number.
    if (!(scannedBytes > 0) || !(completedLines > 0)) return 0;
    return clamp((offset / scannedBytes) * completedLines);
  }
  if (fileSize > 0 && Number.isFinite(fileSize)) {
    return clamp((offset / fileSize) * total);
  }
  return 0;
}

export class LineIndexer {
  readonly sampleEvery: number;
  readonly dataStart: number;
  private readonly reader: RandomReadFile;
  private readonly adaptiveSampling: boolean;
  /**
   * Mutable via `updateEncoding`: the decoder can be swapped in place only
   * when the newline width is unchanged (1↔1 or 2↔2). A width change would
   * invalidate every recorded offset and must rebuild the indexer.
   */
  encoding: TextEncoding;
  private samples = new Float64Array(1024);
  private sampleLines = new Float64Array(1024);
  private sampleCount = 0;
  /** Recently walked complete spans (bounded, FIFO eviction via Map order). */
  private spanCache = new Map<number, LineSpan>();
  /** Exact spans recorded during the scan (bounded prefix, see MAX_INDEXED_LINES). */
  private scanOffsets = new Float64Array(1024);
  private scanContentBytes = new Float64Array(1024);
  private scanTerminators = new Uint8Array(1024);
  private scanSpanCount = 0;
  private scanPromise: Promise<void> | undefined;
  private scanDoneFlag = false;
  private totalExact = 0;
  private completedLines = 0;
  private scannedBytes: number;
  private progressCb?: (p: ScanProgress) => void;
  /** Longest line content in bytes (used to size wrap-mode rows). */
  private maxContentBytes = 0;
  /** Sparse char↔byte checkpoints for variable-width line slicing. No decoded
   * line text is retained: a slice reads only its byte window. */
  private charMaps = new Map<number, LineCharMap>();
  private charMapCheckpoints = 0;
  /** Decoder epoch: bumped on every in-place encoding swap so an in-flight
   * buildCharMap (it yields between chunks) cannot mix decoders (T12b P1-8). */
  private charMapEpoch = 0;
  /** Set by cancel(): an abandoned scanner stops at the next chunk boundary. */
  private cancelled = false;

  constructor(reader: RandomReadFile, encoding: TextEncoding, opts?: LineIndexerOptions) {
    this.reader = reader;
    this.encoding = encoding;
    this.sampleEvery = Math.max(1, Math.floor(opts?.sampleEvery ?? 1024));
    // An explicit sampleEvery keeps the legacy fixed-line sampling (unit
    // tests + callers that need exact arithmetic samples); omitted selects the
    // byte-adaptive layout used for large files (K1-a).
    this.adaptiveSampling = opts?.sampleEvery === undefined;
    this.dataStart = Math.max(0, Math.min(opts?.bomLength ?? 0, reader.size));
    this.scannedBytes = this.dataStart;
    this.appendSample(this.dataStart, 0); // sample[0] = start of line 0
  }

  get scanDone(): boolean {
    return this.scanDoneFlag;
  }

  /** Exact after the scan; while scanning, max(lines seen, ceil(size/100)). */
  get totalLines(): number {
    if (this.scanDoneFlag) return this.totalExact;
    const seen = this.completedLines + (this.scannedBytes < this.reader.size && this.dataStart < this.reader.size ? 1 : 0);
    return Math.max(seen, Math.ceil(this.reader.size / 100));
  }

  /** Longest line content seen so far (bytes); 0 until content is scanned. */
  get maxLineBytes(): number {
    return this.maxContentBytes;
  }

  /** Kicks the background scan if not started; returns its completion promise. */
  startScan(onProgress?: (p: ScanProgress) => void): Promise<void> {
    this.ensureScanStarted(onProgress);
    return this.scanPromise as Promise<void>;
  }

  /**
   * Swaps the decoder without rescanning. Only legal when the terminator byte
   * grid is unchanged (`scanCompatible`: ASCII-compatible encodings share
   * 0x0A; UTF-16LE/BE use 0A 00 vs 00 0A and need a rebuild). Returns false
   * when the caller must rebuild instead.
   */
  updateEncoding(encoding: TextEncoding): boolean {
    if (!scanCompatible(this.encoding, encoding)) return false;
    this.encoding = encoding;
    // Epoch bump: an in-flight buildCharMap yield loop must not mix chunks
    // decoded with the old and new codec — getCharMap snapshots the epoch and
    // discards any build that spans the swap (T12b P1-8).
    this.charMapEpoch++;
    this.clearTextCaches();
    return true;
  }

  /** Stop an abandoned background scan at the next chunk boundary. */
  cancel(): void {
    this.cancelled = true;
  }

  ensureScanStarted(onProgress?: (p: ScanProgress) => void): void {
    if (!this.scanPromise) {
      if (onProgress) this.progressCb = onProgress;
      this.scanPromise = this.doScan();
      // the promise is awaited on demand — silence unhandled-rejection noise
      void this.scanPromise.catch(() => undefined);
    }
  }

  /**
   * Fetches `count` lines starting at `startLine`. `maxChars` caps chars per
   * line (host-side truncation for the webview); totals[i] is the full char
   * count, or -1 when the line exceeded the fetch cap. Offsets are original
   * file coordinates (edit overlay does not shift them).
   */
  async getLines(startLine: number, count: number, maxChars = Infinity): Promise<LinesResult> {
    count = Math.max(0, Math.min(500, Math.floor(count)));
    await this.ensureAvailable(startLine, count);
    const begin = this.clampLine(startLine);
    return this.collectFrom(begin, count, maxChars);
  }

  /** Lines starting at the line CONTAINING `offset` (search-hit jumps). */
  async getLinesAtOffset(offset: number, count: number, maxChars = Infinity): Promise<LinesResult> {
    count = Math.max(0, Math.min(500, Math.floor(count)));
    this.ensureScanStarted();
    // Offsets inside the already-scanned prefix (or line 0 at dataStart) need
    // no full scan wait: spansFrom reads the needed sample bracket from disk.
    if (!this.scanDoneFlag && offset > this.scannedBytes) await this.scanPromise;
    const size = this.reader.size;
    if (size <= this.dataStart || count === 0) {
      return { firstLine: 0, lines: [], totals: [], offsets: [] };
    }
    const o = Math.max(0, Math.min(offset, size - 1));
    const k = this.greatestSampleAtOrBefore(o);
    const fromLine = this.adaptiveSampling ? this.sampleLines[k] : k * this.sampleEvery;
    let started = false;
    const out: string[] = [];
    const totals: number[] = [];
    const offsets: number[] = [];
    let first = -1;
    for await (const e of this.spansFrom(fromLine)) {
      const end = e.span.offset + e.span.contentBytes + e.span.terminatorBytes;
      if (!started && o < end) started = true;
      if (!started && e.span.offset > o) break; // past the region (safety)
      if (started) {
        if (first < 0) first = e.line;
        await this.pushLine(e.span, maxChars, out, totals, offsets);
        if (out.length >= count) break;
      }
    }
    return { firstLine: first < 0 ? 0 : first, lines: out, totals, offsets };
  }

  /** Unlimited-display batch starting at `startLine` (long lines carry a
   * bounded prefix + partial flag; full text comes from getLineSlice). */
  async getLinesSliced(
    startLine: number,
    count: number,
    initialChars = DEFAULT_INITIAL_SLICE_CHARS,
  ): Promise<SlicedLinesResult> {
    count = Math.max(0, Math.min(500, Math.floor(count)));
    await this.ensureAvailable(startLine, count);
    const begin = this.clampLine(startLine);
    return this.collectSlicedFrom(begin, count, initialChars);
  }

  /** Unlimited-display counterpart of getLinesAtOffset. */
  async getLinesAtOffsetSliced(
    offset: number,
    count: number,
    initialChars = DEFAULT_INITIAL_SLICE_CHARS,
  ): Promise<SlicedLinesResult> {
    count = Math.max(0, Math.min(500, Math.floor(count)));
    this.ensureScanStarted();
    if (!this.scanDoneFlag && offset > this.scannedBytes) await this.scanPromise;
    const size = this.reader.size;
    const empty: SlicedLinesResult = {
      firstLine: 0,
      lines: [],
      totals: [],
      offsets: [],
      partial: [],
      contentBytes: [],
    };
    if (size <= this.dataStart || count === 0) return empty;
    const o = Math.max(0, Math.min(offset, size - 1));
    const k = this.greatestSampleAtOrBefore(o);
    const fromLine = this.adaptiveSampling ? this.sampleLines[k] : k * this.sampleEvery;
    let started = false;
    const out: string[] = [];
    const totals: number[] = [];
    const offsets: number[] = [];
    const partial: boolean[] = [];
    const contentBytes: number[] = [];
    const totalEstimated: boolean[] = [];
    let first = -1;
    for await (const e of this.spansFrom(fromLine)) {
      const end = e.span.offset + e.span.contentBytes + e.span.terminatorBytes;
      if (!started && o < end) started = true;
      if (!started && e.span.offset > o) break;
      if (started) {
        if (first < 0) first = e.line;
        await this.pushLineSliced(
          e.span,
          initialChars,
          out,
          totals,
          offsets,
          partial,
          contentBytes,
          totalEstimated,
        );
        if (out.length >= count) break;
      }
    }
    return {
      firstLine: first < 0 ? 0 : first,
      lines: out,
      totals,
      offsets,
      partial,
      contentBytes,
      totalEstimated,
    };
  }

  /** On-demand text slice of one line (char offsets are UTF-16 code units of
   * the decoded line). Chunked reads yield between chunks so one call cannot
   * block the host event loop for long (long lines: K1/R6). Multibyte lines
   * read a byte window around the requested char range; no decoded line text
   * is cached (only a sparse char↔byte checkpoint table). */
  async getLineSlice(
    line: number,
    charStart: number,
    charCount: number,
  ): Promise<{
    line: number;
    charStart: number;
    text: string;
    total: number;
    done: boolean;
    totalEstimated?: boolean;
    /** Exact start offset of line+1 (span walk), -1 when unknown/EOF: lets the
     * webview end hit windows at the true line end instead of padding the
     * terminator (T12b P1-12). */
    nextOffset: number;
  }> {
    const start = Math.max(0, Math.floor(Number.isFinite(charStart) ? charStart : 0));
    const count = Number.isFinite(charCount) ? Math.max(0, Math.floor(charCount)) : Number.MAX_SAFE_INTEGER;
    await this.ensureAvailable(line, 1);
    const target = this.clampLine(line);
    let span: LineSpan | undefined;
    for await (const e of this.spansFrom(target)) {
      if (e.line === target) {
        span = e.span;
        break;
      }
      if (e.line > target) break;
    }
    if (!span) return { line, charStart: start, text: '', total: 0, done: true, nextOffset: -1 };
    const nextOffset = line < this.totalLines - 1 ? span.offset + span.contentBytes + span.terminatorBytes : -1;
    const unit = this.fixedCharBytes();
    if (unit !== null) {
      const total = Math.floor(span.contentBytes / unit);
      const s = Math.min(start, total);
      const want = count === Number.MAX_SAFE_INTEGER ? total - s : Math.min(total - s, count);
      if (want <= 0) return { line, charStart: s, text: '', total, done: true, nextOffset };
      const raw = await this.readBytes(span.offset + s * unit, want * unit);
      const text = this.decodeBytes(raw.subarray(0, Math.min(raw.length, want * unit))).slice(0, want);
      return { line, charStart: s, text, total, done: s + text.length >= total, nextOffset };
    }
    // Variable-width encodings: first paint asks for a slice starting at char
    // 0. Read a bounded byte window and decode only complete characters; the
    // total char count is a correctable ratio estimate (a later exact slice
    // reply carries the exact total from the char↔byte checkpoint table).
    if (start === 0 && count <= PREFIX_SLICE_MAX_CHARS && span.contentBytes > 0) {
      const maxBytes = Math.min(span.contentBytes, Math.max(64, count * 4 + 64));
      const raw = await this.readBytes(span.offset, maxBytes);
      const whole = raw.length >= span.contentBytes;
      if (whole) {
        const text = this.decodeBytes(raw);
        return {
          line,
          charStart: 0,
          text: text.slice(0, count),
          total: text.length,
          done: text.length <= count,
          totalEstimated: false,
          nextOffset,
        };
      }
      const d = this.decodeChunkExact(raw, this.encoding);
      const decodedChars = d.text.length;
      const bpc =
        decodedChars > 0 ? d.completeBytes / decodedChars : this.fallbackBytesPerChar();
      const total = Math.max(decodedChars, Math.round(span.contentBytes / Math.max(0.25, bpc)));
      return {
        line,
        charStart: 0,
        text: d.text.slice(0, Math.min(count, total)),
        total,
        done: false,
        totalEstimated: true,
        nextOffset,
      };
    }
    const map = await this.getCharMap(line, span, count === Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : start + count);
    // Bounded incremental builds (T12b P1-7): an incomplete map has only
    // covered the requested window so far — the total is then a correctable
    // byte-ratio estimate like the prefix path, exact once the map completes.
    let total: number;
    let totalEstimated: boolean | undefined;
    if (map.complete) {
      total = map.totalChars;
    } else {
      // Bytes per char measured over the built region (same ratio semantics as
      // the prefix fast path below).
      const bpc =
        map.builtBytes > 0 && map.totalChars > 0
          ? map.builtBytes / map.totalChars
          : this.fallbackBytesPerChar();
      total = Math.max(map.totalChars, Math.round(span.contentBytes / Math.max(0.25, bpc)));
      totalEstimated = true;
    }
    const s = Math.min(start, total);
    const e = count === Number.MAX_SAFE_INTEGER ? total : Math.min(total, s + count);
    if (e <= s) return { line, charStart: s, text: '', total, done: e >= total, nextOffset, ...(totalEstimated ? { totalEstimated } : {}) };
    const cp = greatestCheckpointAtOrBefore(map, s);
    const cpChar = map.chars[cp];
    const cpOff = map.offsets[cp];
    let endOff = span.contentBytes;
    for (let k = cp + 1; k < map.chars.length; k++) {
      if (map.chars[k] >= e) {
        endOff = map.offsets[k];
        break;
      }
    }
    const raw = await this.readBytes(span.offset + cpOff, Math.max(0, endOff - cpOff));
    const windowText = this.decodeBytes(raw);
    const localStart = s - cpChar;
    const text = windowText.slice(localStart, localStart + (e - s));
    return { line, charStart: s, text, total, done: e >= total, nextOffset, ...(totalEstimated ? { totalEstimated } : {}) };
  }

  /** Invalidate decoded-line caches (used by tests / encoding swaps). */
  clearTextCaches(): void {
    this.charMaps.clear();
    this.charMapCheckpoints = 0;
  }

  /** Exact byte span of one line (edit patches are built from it). */
  async lineSpan(line: number): Promise<LineSpan | undefined> {
    await this.ensureAvailable(line, 1);
    for await (const e of this.spansFrom(this.clampLine(line))) {
      if (e.line === line) return e.span;
      if (e.line > line) return undefined;
    }
    return undefined;
  }

  /**
   * Synchronous best-effort byte offset of a line start: exact on sampled
   * lines (line % sampleEvery === 0), linear interpolation inside a sample
   * bracket, extrapolation beyond the last sample while scanning.
   */
  offsetOfLine(line: number): number {
    if (line <= 0) return this.dataStart;
    const samples = this.samples.subarray(0, this.sampleCount);
    if (this.adaptiveSampling) {
      const sampleLines = this.sampleLines.subarray(0, this.sampleCount);
      if (this.scanDoneFlag) {
        return offsetOfLineFromAdaptiveSamples(
          samples,
          sampleLines,
          line,
          this.reader.size,
          this.totalExact,
        );
      }
      const est = offsetOfLineFromAdaptiveSamples(
        samples,
        sampleLines,
        line,
        this.reader.size,
        this.totalLines,
        true,
      );
      return Math.max(this.dataStart, Math.min(this.reader.size, est));
    }
    if (this.scanDoneFlag) {
      return offsetOfLineFromSamples(samples, this.sampleEvery, line, this.reader.size);
    }
    const est = offsetOfLineFromSamples(samples, this.sampleEvery, line, this.reader.size, true);
    return Math.max(this.dataStart, Math.min(this.reader.size, est));
  }

  /**
   * Exact line start when the line is already covered by the scan (walking
   * from its nearest sample, ≤ sampleEvery lines), with an explicitness flag:
   * `exact:false` means the value came from the estimator, never to be
   * reported as a known offset. Returns undefined when the file has no lines.
   */
  async lineOffsetInfo(line: number): Promise<{ offset: number; exact: boolean } | undefined> {
    const total = this.totalLines;
    if (total <= 0) return undefined;
    const target = Math.max(0, Math.min(Math.floor(line), total - 1));
    if (target === 0) return { offset: this.dataStart, exact: true };
    if (this.scanDoneFlag || target < this.completedLines) {
      try {
        for await (const e of this.spansFrom(target)) {
          if (e.line === target) return { offset: e.span.offset, exact: true };
          if (e.line > target) break;
        }
      } catch {
        /* reader may be swapped mid-save */
      }
    }
    return { offset: this.offsetOfLine(target), exact: false };
  }

  /**
   * Exact line start when the line is already covered by the scan, falling
   * back to the synchronous estimator otherwise (callers that need to know
   * whether the value is exact must use lineOffsetInfo).
   */
  async lineOffsetAt(line: number): Promise<number | undefined> {
    const info = await this.lineOffsetInfo(line);
    return info ? info.offset : this.dataStart;
  }

  /** True once `offset` lies inside the scanned prefix (line boundaries known).
   * The prefix end is inclusive: offset == dataStart (line 0) and the start of
   * the line right after a scanned chunk are both already exact. */
  isOffsetScanned(offset: number): boolean {
    return this.scanDoneFlag || (Number.isFinite(offset) && offset >= 0 && offset <= this.scannedBytes);
  }

  /** Estimated line containing `offset` while the scan is still running. */
  estimateLineAtOffset(offset: number): number {
    const total = Math.max(1, this.totalLines);
    const samples = this.samples.subarray(0, this.sampleCount);
    const est = this.adaptiveSampling
      ? estimateLineForOffsetAdaptive(
          samples,
          this.sampleLines.subarray(0, this.sampleCount),
          offset,
          total,
          this.reader.size,
          this.scannedBytes,
          this.completedLines,
        )
      : estimateLineForOffset(
          samples,
          this.sampleEvery,
          offset,
          total,
          this.reader.size,
          this.scannedBytes,
          this.completedLines,
        );
    return Math.max(0, Math.min(total - 1, Math.floor(est)));
  }

  // ---- internals ----

  private clampLine(line: number): number {
    const total = this.totalLines;
    return Math.max(0, Math.min(Math.floor(line), Math.max(0, total - 1)));
  }

  private async ensureAvailable(startLine: number, count: number): Promise<void> {
    this.ensureScanStarted();
    if (this.scanDoneFlag) return;
    if (startLine + count <= this.completedLines) return; // terminators already seen
    await this.scanPromise; // wait for full completion (throws on scan error)
  }

  private async collectFrom(begin: number, count: number, maxChars: number): Promise<LinesResult> {
    const out: string[] = [];
    const totals: number[] = [];
    const offsets: number[] = [];
    if (count === 0) return { firstLine: begin, lines: out, totals, offsets };
    let first = -1;
    for await (const e of this.spansFrom(begin)) {
      if (e.line < begin) continue;
      if (first < 0) first = e.line;
      await this.pushLine(e.span, maxChars, out, totals, offsets);
      if (out.length >= count) break;
    }
    return { firstLine: first < 0 ? begin : first, lines: out, totals, offsets };
  }

  private async collectSlicedFrom(
    begin: number,
    count: number,
    initialChars: number,
  ): Promise<SlicedLinesResult> {
    const out: string[] = [];
    const totals: number[] = [];
    const offsets: number[] = [];
    const partial: boolean[] = [];
    const contentBytes: number[] = [];
    const totalEstimated: boolean[] = [];
    if (count === 0) {
      return { firstLine: begin, lines: out, totals, offsets, partial, contentBytes, totalEstimated };
    }
    let first = -1;
    for await (const e of this.spansFrom(begin)) {
      if (e.line < begin) continue;
      if (first < 0) first = e.line;
      await this.pushLineSliced(
        e.span,
        initialChars,
        out,
        totals,
        offsets,
        partial,
        contentBytes,
        totalEstimated,
      );
      if (out.length >= count) break;
    }
    return {
      firstLine: first < 0 ? begin : first,
      lines: out,
      totals,
      offsets,
      partial,
      contentBytes,
      totalEstimated,
    };
  }

  private async pushLine(
    span: LineSpan,
    maxChars: number,
    out: string[],
    totals: number[],
    offsets: number[],
  ): Promise<void> {
    const capBytes =
      maxChars === Infinity ? WALK_BYTE_CAP : Math.min(WALK_BYTE_CAP, Math.floor(maxChars) * 4 + 64);
    const want = Math.min(span.contentBytes, capBytes);
    const raw = want > 0 ? await this.readBytes(span.offset, want) : Buffer.alloc(0);
    const text = this.decodeBytes(raw);
    const full = span.contentBytes <= raw.length;
    totals.push(full ? text.length : -1);
    offsets.push(span.offset);
    out.push(maxChars === Infinity ? text : text.length > maxChars ? text.slice(0, maxChars) : text);
  }

  /** Unlimited-display row push: short lines arrive complete, long lines carry
   * a bounded prefix and `partial[i] = true`. */
  private async pushLineSliced(
    span: LineSpan,
    initialChars: number,
    out: string[],
    totals: number[],
    offsets: number[],
    partial: boolean[],
    contentBytes: number[],
    totalEstimated: boolean[],
  ): Promise<void> {
    offsets.push(span.offset);
    contentBytes.push(span.contentBytes);
    if (this.reader.size <= FULL_RELOAD_DIRECT_BYTES || span.contentBytes <= DIRECT_LINE_BYTES) {
      const decoded = await this.decodeSpanChunked(span, span.contentBytes, Infinity);
      partial.push(false);
      totals.push(decoded.text.length);
      totalEstimated.push(false);
      out.push(decoded.text);
      return;
    }
    const pref = await this.readLinePrefixText(span, Math.max(1, initialChars));
    partial.push(true);
    totals.push(pref.total);
    totalEstimated.push(pref.estimated);
    out.push(pref.text);
  }

  /** Byte width of one decoded UTF-16 code unit when the encoding has a fixed
   * ratio (single-byte or UTF-16); null for variable-width multibyte codecs. */
  private fixedCharBytes(): 1 | 2 | null {
    if (this.encoding === 'utf16le' || this.encoding === 'utf16be') return 2;
    if (
      this.encoding === 'ascii' ||
      this.encoding === 'windows-1252' ||
      this.encoding === 'iso-8859-1'
    ) {
      return 1;
    }
    return null;
  }

  /** Reads a byte range through the reader, chunked above STREAM_CHUNK with
   * event-loop yields so a long line never blocks the host for long. */
  private async readBytes(offset: number, length: number): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0);
    if (length <= STREAM_CHUNK) return this.reader.read(offset, length);
    const parts: Buffer[] = [];
    let done = 0;
    while (done < length) {
      const take = Math.min(STREAM_CHUNK, length - done);
      const b = await this.reader.read(offset + done, take);
      if (b.length === 0) break;
      parts.push(b);
      done += b.length;
      if (done < length) await yieldEventLoop();
    }
    return Buffer.concat(parts, done);
  }

  /** Streaming decoder that handles chunk boundaries correctly for every
   * supported encoding (multibyte sequences / UTF-16 pairs never split into
   * replacement characters). */
  private createStreamDecoder(): { push: (buf: Buffer) => string; finish: () => string } {
    const enc = this.encoding;
    if (enc === 'utf16be' || enc === 'utf16le') {
      const dec = new TextDecoder('utf-16le', { fatal: false });
      return {
        push: (buf: Buffer): string => {
          const even = buf.length & ~1;
          if (even <= 0) return '';
          let b = buf.subarray(0, even);
          if (enc === 'utf16be') {
            const swapped = Buffer.allocUnsafe(even);
            for (let i = 0; i < even; i += 2) {
              swapped[i] = b[i + 1];
              swapped[i + 1] = b[i];
            }
            b = swapped;
          }
          return dec.decode(b, { stream: true });
        },
        finish: () => dec.decode(),
      };
    }
    const dec = new TextDecoder(textDecoderLabel(enc), { fatal: false });
    return {
      push: (buf: Buffer): string => dec.decode(buf, { stream: true }),
      finish: () => dec.decode(),
    };
  }

  /** Decodes up to `maxBytes` from the span start, stopping once `maxChars`
   * code units are available (chunked; yields between chunks). */
  private async decodeSpanChunked(
    span: LineSpan,
    maxBytes: number,
    maxChars: number,
  ): Promise<{ text: string; consumedBytes: number }> {
    const total = Math.max(0, Math.min(span.contentBytes, Math.floor(maxBytes)));
    if (total <= 0) return { text: '', consumedBytes: 0 };
    const dec = this.createStreamDecoder();
    const parts: string[] = [];
    let chars = 0;
    let pos = 0;
    while (pos < total) {
      const take = Math.min(STREAM_CHUNK, total - pos);
      const raw = await this.reader.read(span.offset + pos, take);
      if (raw.length === 0) break;
      const piece = dec.push(raw);
      if (piece) {
        parts.push(piece);
        chars += piece.length;
      }
      pos += raw.length;
      if (Number.isFinite(maxChars) && chars >= maxChars) break;
      if (pos < total) await yieldEventLoop();
    }
    const tail = dec.finish();
    if (tail) parts.push(tail);
    const text = parts.join('');
    return { text: Number.isFinite(maxChars) ? text.slice(0, maxChars) : text, consumedBytes: pos };
  }

  /** Bounded prefix decode for unlimited display batches. Fixed-width codecs
   * report exact char counts; multibyte codecs report a byte-ratio estimate
   * (`estimated: true`) that a later exact slice can correct. */
  private async readLinePrefixText(
    span: LineSpan,
    maxChars: number,
  ): Promise<{ text: string; total: number; estimated: boolean }> {
    const unit = this.fixedCharBytes();
    if (unit !== null) {
      const total = Math.floor(span.contentBytes / unit);
      const want = Math.min(total, maxChars);
      if (want <= 0) return { text: '', total, estimated: false };
      const raw = await this.readBytes(span.offset, want * unit);
      const text = this.decodeBytes(raw.subarray(0, Math.min(raw.length, want * unit))).slice(0, want);
      return { text, total, estimated: false };
    }
    const maxBytes = Math.min(span.contentBytes, maxChars * 4 + 64);
    const raw = await this.readBytes(span.offset, maxBytes);
    if (raw.length >= span.contentBytes) {
      const full = this.decodeBytes(raw);
      return {
        text: full.slice(0, maxChars),
        total: full.length,
        estimated: false,
      };
    }
    const d = this.decodeChunkExact(raw, this.encoding);
    const chars = d.text.length;
    const bpc = chars > 0 ? d.completeBytes / chars : this.fallbackBytesPerChar();
    const total = Math.max(chars, Math.round(span.contentBytes / Math.max(0.25, bpc)));
    return { text: d.text.slice(0, Math.min(maxChars, total)), total, estimated: true };
  }

  /** Decodes one raw chunk and reports how many leading bytes form complete
   * characters. The streaming decoder holds at most 3 trailing bytes of an
   * unfinished multibyte sequence; a fresh non-streaming decode of shorter
   * prefixes identifies the exact boundary without corrupting any character. */
  private decodeChunkExact(raw: Buffer, enc: TextEncoding): { text: string; completeBytes: number } {
    if (raw.length === 0) return { text: '', completeBytes: 0 };
    const label = textDecoderLabel(enc);
    const streamed = new TextDecoder(label, { fatal: false }).decode(raw, { stream: true });
    const maxDrop = Math.min(3, raw.length);
    for (let drop = 0; drop <= maxDrop; drop++) {
      const slice = drop === 0 ? raw : raw.subarray(0, raw.length - drop);
      try {
        const cand = new TextDecoder(label, { fatal: false }).decode(slice);
        if (cand === streamed) return { text: streamed, completeBytes: raw.length - drop };
      } catch {
        /* try the next boundary */
      }
    }
    // Pathological invalid tail: keep every byte rather than looping.
    const dec = new TextDecoder(label, { fatal: false });
    const full = dec.decode(raw);
    return { text: full, completeBytes: raw.length };
  }

  private fallbackBytesPerChar(): number {
    if (this.fixedCharBytes() !== null) return this.fixedCharBytes() as number;
    return 2;
  }

  /** Builds (bounded LRU, per line) the sparse char↔byte checkpoint table for
   * a variable-width line. Decoded text is discarded chunk by chunk. The build
   * is INCREMENTAL (T12b P1-7): it resumes from a previous partial map and
   * stops once the requested char window is covered — except when the rest of
   * the line fits CHAR_MAP_COMPLETE_BUDGET_BYTES, which keeps the previous
   * exact-total contract for small/medium lines. Every chunk decodes with the
   * snapshot encoding; an epoch swap stops the loop so a stale half-map is
   * never returned (T12b P1-8). */
  private async buildCharMap(
    span: LineSpan,
    resume: LineCharMap | undefined,
    minChar: number,
    enc: TextEncoding,
    epoch: number,
  ): Promise<LineCharMap> {
    const base =
      resume && resume.encoding === enc && resume.contentBytes === span.contentBytes
        ? resume
        : { offsets: [0], chars: [0], totalChars: 0, contentBytes: span.contentBytes, builtBytes: 0, complete: span.contentBytes === 0, encoding: enc };
    const offsets = base.offsets.slice();
    const chars = base.chars.slice();
    let bytePos = base.builtBytes;
    let charPos = base.totalChars;
    let checkpointGap = CHAR_MAP_CHUNK_BYTES;
    const restBytes = span.contentBytes - bytePos;
    const finishAll = restBytes <= CHAR_MAP_COMPLETE_BUDGET_BYTES;
    while (bytePos < span.contentBytes) {
      const take = Math.min(CHAR_MAP_CHUNK_BYTES, span.contentBytes - bytePos);
      const raw = await this.reader.read(span.offset + bytePos, take);
      if (raw.length === 0) break;
      let text: string;
      let consumed: number;
      if (bytePos + raw.length >= span.contentBytes) {
        text = decodeTextRaw(raw, enc);
        consumed = raw.length;
      } else {
        const d = this.decodeChunkExact(raw, enc);
        text = d.text;
        consumed = d.completeBytes;
      }
      if (consumed <= 0) {
        // Defensive progress guarantee for a pathological malformed tail.
        text = decodeTextRaw(raw, enc);
        consumed = raw.length;
      }
      charPos += text.length;
      bytePos += consumed;
      if (bytePos < span.contentBytes) {
        const lastOff = offsets[offsets.length - 1];
        const since = bytePos - lastOff;
        if (offsets.length < CHAR_MAP_CHECKPOINT_LIMIT) {
          offsets.push(bytePos);
          chars.push(charPos);
        } else if (since >= checkpointGap) {
          // Beyond the checkpoint budget, widen the stride exponentially so
          // even a multi-GB line keeps bounded checkpoints and bounded slice
          // read windows.
          offsets.push(bytePos);
          chars.push(charPos);
          checkpointGap = Math.min(1 << 24, checkpointGap * 2);
        }
      }
      if (epoch !== this.charMapEpoch || enc !== this.encoding) break;
      if (bytePos >= span.contentBytes) break;
      if (!finishAll && charPos >= minChar) break; // window covered: stay bounded
      await yieldEventLoop();
    }
    return {
      offsets,
      chars,
      totalChars: charPos,
      contentBytes: span.contentBytes,
      builtBytes: bytePos,
      complete: bytePos >= span.contentBytes,
      encoding: enc,
    };
  }

  private async getCharMap(line: number, span: LineSpan, minChar: number): Promise<LineCharMap> {
    const hit = this.charMaps.get(line);
    if (hit && hit.encoding === this.encoding && hit.contentBytes === span.contentBytes && hit.complete) {
      // Complete maps are final; partial maps only serve as resume state.
      this.charMaps.delete(line);
      this.charMaps.set(line, hit);
      return hit;
    }
    // Encoding swaps can land while a previous build is still yielding: build
    // with a snapshot and discard any result that spans an epoch change so a
    // stale-decoder map never enters the cache (T12b P1-8).
    for (let guard = 0; guard < 4; guard++) {
      const epoch = this.charMapEpoch;
      const enc = this.encoding;
      const resume = this.charMaps.get(line);
      const resumeOk =
        resume && resume.encoding === enc && resume.contentBytes === span.contentBytes && !resume.complete;
      const map = await this.buildCharMap(span, resumeOk ? resume : undefined, minChar, enc, epoch);
      if (epoch !== this.charMapEpoch || enc !== this.encoding) {
        if (guard === 3) throw new Error('encoding swapped while building char map');
        continue;
      }
      const old = this.charMaps.get(line);
      if (old) this.charMapCheckpoints -= old.chars.length;
      this.charMaps.delete(line);
      this.charMaps.set(line, map);
      this.charMapCheckpoints += map.chars.length;
      // Always keep the newest map alive even when its adaptive checkpoint
      // table slightly exceeds the soft budget (huge lines).
      while (
        this.charMaps.size > 1 &&
        (this.charMaps.size > CHAR_MAP_LINE_LIMIT ||
          this.charMapCheckpoints > CHAR_MAP_CHECKPOINT_LIMIT)
      ) {
        const oldest = this.charMaps.keys().next().value as number | undefined;
        if (oldest === undefined || oldest === line) break;
        const prev = this.charMaps.get(oldest);
        this.charMaps.delete(oldest);
        if (prev) this.charMapCheckpoints -= prev.chars.length;
      }
      return map;
    }
    throw new Error('unreachable: char map build retries exhausted');
  }

  /** Walks line spans starting at the nearest sample ≤ startLine. Cached spans
   * (inside the sample bracket and any contiguous cached run after it) are
   * replayed without reading; every yielded span is remembered in the bounded
   * cache. Single-byte encodings use native Buffer.indexOf for the walk. */
  private async *spansFrom(startLine: number): AsyncGenerator<{ line: number; span: LineSpan }> {
    const size = this.reader.size;
    const step = newlineStep(this.encoding);
    const first = Math.max(0, Math.floor(startLine));
    let pos: number;
    let nextLine: number;
    let contentStart: number;
    if (this.adaptiveSampling && this.scanSpanCount > 0 && first < this.scanSpanCount) {
      // Spans recorded during the scan are exact and cost zero reads; if the
      // request continues past the indexed prefix the raw walk resumes from
      // the end of the last recorded span.
      for (let line = first; line < this.scanSpanCount; line++) {
        const span: LineSpan = {
          offset: this.scanOffsets[line],
          contentBytes: this.scanContentBytes[line],
          terminatorBytes: this.scanTerminators[line],
        };
        this.rememberSpan(line, span);
        yield { line, span };
      }
      const last = this.scanSpanCount - 1;
      pos = this.scanOffsets[last] + this.scanContentBytes[last] + this.scanTerminators[last];
      nextLine = this.scanSpanCount;
      contentStart = pos;
      if (pos >= size) return;
    } else {
      let k: number;
      if (this.adaptiveSampling) {
        k = greatestSampleLineIndex(this.sampleLines, this.sampleCount, first);
        if (k < 0) k = 0;
      } else {
        k = Math.floor(first / this.sampleEvery);
        if (k >= this.sampleCount) k = this.sampleCount - 1;
        if (k < 0) k = 0;
      }
      const sampleLine = this.adaptiveSampling ? this.sampleLines[k] : k * this.sampleEvery;
      pos = this.samples[k];
      nextLine = sampleLine;
      contentStart = pos;
      const cached = this.cachedSpanInBracket(sampleLine, first);
      if (cached) {
        // Replay through the same yield contract, then resume after its
        // complete terminator (the cache only stores finished spans).
        yield { line: cached.line, span: cached.span };
        const end = cached.span.offset + cached.span.contentBytes + cached.span.terminatorBytes;
        nextLine = cached.line + 1;
        pos = end;
        contentStart = end;
      }
    }
    // Replay contiguous cached spans (a repeated getLines over a scanned prefix
    // costs zero reads). A span is only reused when it starts at `pos`.
    while (pos < size) {
      const next = this.spanCache.get(nextLine);
      if (!next || next.offset !== pos) break;
      const end = next.offset + next.contentBytes + next.terminatorBytes;
      yield { line: nextLine++, span: next };
      pos = end;
      contentStart = end;
    }
    if (pos >= size) return;

    if (step === 1) {
      let pendingCR: number | undefined; // CR at the last byte of a chunk
      while (pos < size) {
        const buf = await this.reader.read(pos, Math.min(WALK_CHUNK, size - pos));
        let cursor = 0;
        if (pendingCR !== undefined) {
          const crAbs = pendingCR;
          pendingCR = undefined;
          if (buf.length > 0 && buf[0] === 0x0a) {
            // CRLF spanning the chunk boundary
            const span: LineSpan = {
              offset: contentStart,
              contentBytes: crAbs - contentStart,
              terminatorBytes: pos + 1 - crAbs,
            };
            this.rememberSpan(nextLine, span);
            yield { line: nextLine++, span };
            contentStart = pos + 1;
            cursor = 1;
          } else {
            // lone \r: the line ended right after the CR
            const span: LineSpan = { offset: contentStart, contentBytes: crAbs - contentStart, terminatorBytes: 1 };
            this.rememberSpan(nextLine, span);
            yield { line: nextLine++, span };
            contentStart = crAbs + 1; // == pos
          }
        }
        let nextLf = -2; // -2 = not searched yet, -1 = none left in chunk
        let nextCr = -2;
        while (cursor < buf.length) {
          if (nextLf !== -1 && nextLf < cursor) nextLf = buf.indexOf(0x0a, cursor);
          if (nextCr !== -1 && nextCr < cursor) nextCr = buf.indexOf(0x0d, cursor);
          if (nextLf < 0 && nextCr < 0) break;
          let idx: number;
          let isLf: boolean;
          if (nextLf >= 0 && (nextCr < 0 || nextLf < nextCr)) {
            idx = nextLf;
            isLf = true;
            nextLf = -2;
          } else {
            idx = nextCr;
            isLf = false;
            nextCr = -2;
          }
          const abs = pos + idx;
          if (isLf) {
            const span: LineSpan = { offset: contentStart, contentBytes: abs - contentStart, terminatorBytes: 1 };
            this.rememberSpan(nextLine, span);
            yield { line: nextLine++, span };
            contentStart = abs + 1;
            cursor = idx + 1;
            continue;
          }
          if (idx + 1 < buf.length) {
            if (buf[idx + 1] === 0x0a) {
              // CRLF: one terminator spanning both bytes
              const span: LineSpan = { offset: contentStart, contentBytes: abs - contentStart, terminatorBytes: 2 };
              this.rememberSpan(nextLine, span);
              yield { line: nextLine++, span };
              contentStart = abs + 2;
              cursor = idx + 2;
            } else {
              // lone \r ended the line right after the CR
              const span: LineSpan = { offset: contentStart, contentBytes: abs - contentStart, terminatorBytes: 1 };
              this.rememberSpan(nextLine, span);
              yield { line: nextLine++, span };
              contentStart = abs + 1;
              cursor = idx + 1;
            }
          } else {
            pendingCR = abs; // next chunk decides CRLF vs lone
            cursor = idx + 1;
          }
        }
        pos += buf.length;
      }
      if (pendingCR !== undefined) {
        const span: LineSpan = { offset: contentStart, contentBytes: pendingCR - contentStart, terminatorBytes: 1 };
        this.rememberSpan(nextLine, span);
        yield { line: nextLine++, span };
        contentStart = pendingCR + 1;
      }
      if (contentStart < size) {
        const span: LineSpan = { offset: contentStart, contentBytes: size - contentStart, terminatorBytes: 0 };
        this.rememberSpan(nextLine, span);
        yield { line: nextLine++, span };
      }
      return;
    }

    // UTF-16LE/BE: typed-array newline search on the 2-byte grid (same span
    // semantics as the code-unit walk, without one JS iteration per unit).
    const u16 = this.newlineUnits();
    let pendingCR: number | undefined; // absolute offset of an unpaired \r
    while (pos < size) {
      const buf = await this.reader.read(pos, Math.min(WALK_CHUNK, size - pos));
      const units = this.unitsOf(buf);
      const uCount = units.length;
      let cursor = 0;
      if (pendingCR !== undefined) {
        const crAbs = pendingCR;
        pendingCR = undefined;
        if (uCount > 0 && units[0] === u16.lf) {
          // CRLF spanning the chunk boundary
          const abs = pos;
          const span: LineSpan = {
            offset: contentStart,
            contentBytes: crAbs - contentStart,
            terminatorBytes: abs + step - crAbs,
          };
          this.rememberSpan(nextLine, span);
          yield { line: nextLine++, span };
          contentStart = abs + step;
          cursor = 1;
        } else {
          // lone \r ended the line right after the CR
          const span: LineSpan = { offset: contentStart, contentBytes: crAbs - contentStart, terminatorBytes: step };
          this.rememberSpan(nextLine, span);
          yield { line: nextLine++, span };
          contentStart = crAbs + step;
        }
      }
      let nextLf = -2; // -2 = not searched yet, -1 = none left in chunk
      let nextCr = -2;
      while (cursor < uCount) {
        if (nextLf !== -1 && nextLf < cursor) nextLf = units.indexOf(u16.lf, cursor);
        if (nextCr !== -1 && nextCr < cursor) nextCr = units.indexOf(u16.cr, cursor);
        if (nextLf < 0 && nextCr < 0) break;
        let idx: number;
        let isLf: boolean;
        if (nextLf >= 0 && (nextCr < 0 || nextLf < nextCr)) {
          idx = nextLf;
          isLf = true;
          nextLf = -2;
        } else {
          idx = nextCr;
          isLf = false;
          nextCr = -2;
        }
        const abs = pos + idx * step;
        if (isLf) {
          const span: LineSpan = { offset: contentStart, contentBytes: abs - contentStart, terminatorBytes: step };
          this.rememberSpan(nextLine, span);
          yield { line: nextLine++, span };
          contentStart = abs + step;
          cursor = idx + 1;
          continue;
        }
        if (idx + 1 < uCount) {
          if (units[idx + 1] === u16.lf) {
            // CRLF: one terminator spanning both code units
            const span: LineSpan = {
              offset: contentStart,
              contentBytes: abs - contentStart,
              terminatorBytes: 2 * step,
            };
            this.rememberSpan(nextLine, span);
            yield { line: nextLine++, span };
            contentStart = abs + 2 * step;
            cursor = idx + 2;
          } else {
            // lone \r ended the line right after the CR
            const span: LineSpan = { offset: contentStart, contentBytes: abs - contentStart, terminatorBytes: step };
            this.rememberSpan(nextLine, span);
            yield { line: nextLine++, span };
            contentStart = abs + step;
            cursor = idx + 1;
          }
        } else {
          pendingCR = abs; // next chunk decides CRLF vs lone
          cursor = idx + 1;
        }
      }
      pos += buf.length;
    }
    if (pendingCR !== undefined) {
      const span: LineSpan = { offset: contentStart, contentBytes: pendingCR - contentStart, terminatorBytes: step };
      this.rememberSpan(nextLine, span);
      yield { line: nextLine++, span };
      contentStart = pendingCR + step;
    }
    if (contentStart < size) {
      // final line without a terminator
      const span: LineSpan = { offset: contentStart, contentBytes: size - contentStart, terminatorBytes: 0 };
      this.rememberSpan(nextLine, span);
      yield { line: nextLine++, span };
    }
  }

  /** Caches a walked span; oldest entries leave first once full. */
  private rememberSpan(line: number, span: LineSpan): void {
    if (this.spanCache.has(line)) return;
    if (this.spanCache.size >= SPAN_CACHE_LIMIT) {
      const oldest = this.spanCache.keys().next().value;
      if (oldest !== undefined) this.spanCache.delete(oldest);
    }
    this.spanCache.set(line, span);
  }

  /** Latest cached span inside the sample bracket [sampleLine, startLine].
   * The search is bounded (≤ SPAN_CACHE_LIMIT entries) and the fast path
   * checks the requested line first. */
  private cachedSpanInBracket(
    sampleLine: number,
    startLine: number,
  ): { line: number; span: LineSpan } | undefined {
    if (this.spanCache.size === 0) return undefined;
    const exact = this.spanCache.get(startLine);
    if (exact) return { line: startLine, span: exact };
    const floor = Math.max(sampleLine, startLine - SPAN_CACHE_LIMIT);
    for (let line = startLine - 1; line >= floor; line--) {
      const hit = this.spanCache.get(line);
      if (hit) return { line, span: hit };
    }
    return undefined;
  }

  private codeAt(buf: Buffer, i: number): number {
    if (this.encoding === 'utf16le') return buf[i] | (buf[i + 1] << 8);
    if (this.encoding === 'utf16be') return (buf[i] << 8) | buf[i + 1];
    return buf[i];
  }

  /** Aligned view of a buffer as UTF-16 code units (copies only if the
   * buffer's byteOffset is odd; Node chunk buffers are normally aligned). */
  private unitsOf(buf: Buffer): Uint16Array {
    if ((buf.byteOffset & 1) === 0) {
      return new Uint16Array(buf.buffer, buf.byteOffset, buf.length >>> 1);
    }
    const aligned = new Uint8Array(buf.length);
    aligned.set(buf);
    return new Uint16Array(aligned.buffer, 0, buf.length >>> 1);
  }

  /** Code-unit values of LF/CR as read through Uint16Array on this host. */
  private newlineUnits(): { lf: number; cr: number } {
    if (this.encoding === 'utf16le') {
      return { lf: 0x000a, cr: 0x000d };
    }
    const lfBytes = new Uint8Array([0x00, 0x0a]);
    const crBytes = new Uint8Array([0x00, 0x0d]);
    return {
      lf: new Uint16Array(lfBytes.buffer)[0],
      cr: new Uint16Array(crBytes.buffer)[0],
    };
  }

  /** Line text in the current encoding; control chars are kept verbatim. */
  private decodeBytes(raw: Buffer): string {
    return decodeTextRaw(raw, this.encoding);
  }

  private greatestSampleAtOrBefore(offset: number): number {
    let lo = 0;
    let hi = this.sampleCount - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.samples[mid] <= offset) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  private appendSample(offset: number, lineNo: number): void {
    if (this.sampleCount === this.samples.length) {
      const grown = new Float64Array(this.samples.length * 2);
      grown.set(this.samples);
      this.samples = grown;
      const grownLines = new Float64Array(this.sampleLines.length * 2);
      grownLines.set(this.sampleLines);
      this.sampleLines = grownLines;
    }
    this.samples[this.sampleCount] = offset;
    this.sampleLines[this.sampleCount] = lineNo;
    this.sampleCount++;
  }

  private async doScan(): Promise<void> {
    const step = newlineStep(this.encoding);
    let pos = this.dataStart;
    let pendingCR = false;
    let expectedLF = -1; // absolute offset expected for a CRLF's \n (single-byte path)
    let lineNo = 0;
    let lineStart = this.dataStart;
    let contentStart = this.dataStart;
    // Deferred span for a CR at the end of a line (terminator width 1 vs 2 is
    // only known when the next terminator/code unit is seen).
    let pendingSpanLine = -1;
    let pendingSpanOffset = 0;
    let pendingSpanContentBytes = 0;
    const finishPendingSpan = (terminatorBytes: number): void => {
      if (pendingSpanLine < 0) return;
      this.recordScanSpan(pendingSpanLine, pendingSpanOffset, pendingSpanContentBytes, terminatorBytes);
      pendingSpanLine = -1;
    };
    while (pos < this.reader.size) {
      if (this.cancelled) return; // abandoned indexer — leave scanDone false
      let len = Math.min(SCAN_CHUNK, this.reader.size - pos);
      if (step === 2) len = Math.floor(len / 2) * 2;
      if (len <= 0) break;
      const buf = await this.reader.readDirect(pos, len);
      if (step === 1) {
        // ASCII-compatible grid: locate terminators with native Buffer.indexOf
        // instead of touching every byte in JS. CR/LF ordering and the
        // deferred-sample CRLF rule match the code-unit loop below exactly.
        let cursor = 0;
        let nextLf = -2; // cached next terminator positions (-2 = unsearched, -1 = none)
        let nextCr = -2;
        while (cursor < buf.length) {
          if (nextLf !== -1 && nextLf < cursor) nextLf = buf.indexOf(0x0a, cursor);
          if (nextCr !== -1 && nextCr < cursor) nextCr = buf.indexOf(0x0d, cursor);
          if (nextLf < 0 && nextCr < 0) break;
          let idx: number;
          let cu: number;
          if (nextLf >= 0 && (nextCr < 0 || nextLf < nextCr)) {
            idx = nextLf;
            cu = 0x0a;
            nextLf = -2;
          } else {
            idx = nextCr;
            cu = 0x0d;
            nextCr = -2;
          }
          const abs = pos + idx;
          cursor = idx + 1;
          if (pendingCR) {
            pendingCR = false;
            if (cu === 0x0a && abs === expectedLF) {
              // CRLF: the \n completes the terminator — the next line starts
              // AFTER it, and a deferred sample must use that corrected start
              finishPendingSpan(2 * step);
              lineStart = abs + step;
              contentStart = abs + step;
              this.maybeSample(lineNo, lineStart);
              continue;
            }
            // lone \r: the provisional start after the \r is now final
            finishPendingSpan(step);
            this.maybeSample(lineNo, lineStart);
            // fall through: cu starts the next line and is processed below
          }
          const spanOffset = contentStart;
          const spanContentBytes = abs - contentStart;
          this.noteLineLength(spanContentBytes);
          lineNo++;
          lineStart = abs + step;
          contentStart = abs + step;
          if (cu === 0x0a) {
            this.recordScanSpan(lineNo - 1, spanOffset, spanContentBytes, step);
            this.maybeSample(lineNo, lineStart);
          } else {
            // provisional — corrected when a \n follows; sample deferred
            pendingCR = true;
            expectedLF = abs + step;
            pendingSpanLine = lineNo - 1;
            pendingSpanOffset = spanOffset;
            pendingSpanContentBytes = spanContentBytes;
          }
        }
      } else {
        // UTF-16LE/BE: 2-byte grid, terminator search via typed-array indexOf
        // (same semantics as the removed per-code-unit loop).
        const u16 = this.newlineUnits();
        const units = this.unitsOf(buf);
        let cursor = 0;
        let nextLf = -2; // cached next terminator positions (-2 = unsearched, -1 = none)
        let nextCr = -2;
        while (cursor < units.length) {
          if (nextLf !== -1 && nextLf < cursor) nextLf = units.indexOf(u16.lf, cursor);
          if (nextCr !== -1 && nextCr < cursor) nextCr = units.indexOf(u16.cr, cursor);
          if (nextLf < 0 && nextCr < 0) break;
          let idx: number;
          let cu: number;
          if (nextLf >= 0 && (nextCr < 0 || nextLf < nextCr)) {
            idx = nextLf;
            cu = 0x0a;
            nextLf = -2;
          } else {
            idx = nextCr;
            cu = 0x0d;
            nextCr = -2;
          }
          const abs = pos + idx * step;
          cursor = idx + 1;
          if (pendingCR) {
            pendingCR = false;
            if (cu === 0x0a && abs === expectedLF) {
              // CRLF: the \n completes the terminator — the next line starts
              // AFTER it, and a deferred sample must use that corrected start
              finishPendingSpan(2 * step);
              lineStart = abs + step;
              contentStart = abs + step;
              this.maybeSample(lineNo, lineStart);
              continue;
            }
            // lone \r: the provisional start after the \r is now final
            finishPendingSpan(step);
            this.maybeSample(lineNo, lineStart);
            // fall through: cu starts the next line and is processed below
          }
          const spanOffset = contentStart;
          const spanContentBytes = abs - contentStart;
          this.noteLineLength(spanContentBytes);
          lineNo++;
          lineStart = abs + step;
          contentStart = abs + step;
          if (cu === 0x0a) {
            this.recordScanSpan(lineNo - 1, spanOffset, spanContentBytes, step);
            this.maybeSample(lineNo, lineStart);
          } else {
            // provisional — corrected when a \n follows; sample deferred
            pendingCR = true;
            expectedLF = abs + step;
            pendingSpanLine = lineNo - 1;
            pendingSpanOffset = spanOffset;
            pendingSpanContentBytes = spanContentBytes;
          }
        }
      }
      pos += buf.length;
      this.completedLines = lineNo;
      this.scannedBytes = pos;
      this.progressCb?.({
        bytesDone: pos - this.dataStart,
        totalBytes: Math.max(1, this.reader.size - this.dataStart),
        lines: lineNo,
        maxLineBytes: this.maxContentBytes,
      });
    }
    if (pendingCR) {
      finishPendingSpan(step);
      this.maybeSample(lineNo, lineStart); // \r at EOF: start is final
    }
    if (this.dataStart < this.reader.size && lineStart < this.reader.size) {
      const spanOffset = contentStart;
      const spanContentBytes = this.reader.size - contentStart;
      this.noteLineLength(spanContentBytes);
      lineNo++;
      this.recordScanSpan(lineNo - 1, spanOffset, spanContentBytes, 0);
    }
    this.totalExact = lineNo;
    this.completedLines = lineNo;
    this.scanDoneFlag = true;
    // Final progress report: carries scanDone=true so listeners can observe
    // the exact line count without issuing another lines request.
    this.progressCb?.({
      bytesDone: this.reader.size - this.dataStart,
      totalBytes: Math.max(1, this.reader.size - this.dataStart),
      lines: lineNo,
      maxLineBytes: this.maxContentBytes,
    });
  }

  /** Records one exact finished span into the bounded scan index. */
  private recordScanSpan(
    line: number,
    offset: number,
    contentBytes: number,
    terminatorBytes: number,
  ): void {
    if (!this.adaptiveSampling || line < 0 || line >= MAX_INDEXED_LINES) return;
    if (line >= this.scanOffsets.length) {
      let nextCap = this.scanOffsets.length;
      while (nextCap <= line) nextCap = Math.min(MAX_INDEXED_LINES, nextCap * 2);
      const offsets = new Float64Array(nextCap);
      offsets.set(this.scanOffsets);
      this.scanOffsets = offsets;
      const content = new Float64Array(nextCap);
      content.set(this.scanContentBytes);
      this.scanContentBytes = content;
      const terms = new Uint8Array(nextCap);
      terms.set(this.scanTerminators);
      this.scanTerminators = terms;
    }
    this.scanOffsets[line] = offset;
    this.scanContentBytes[line] = contentBytes;
    this.scanTerminators[line] = terminatorBytes;
    if (line + 1 > this.scanSpanCount) this.scanSpanCount = line + 1;
  }

  private noteLineLength(bytes: number): void {
    if (bytes > this.maxContentBytes) this.maxContentBytes = bytes;
  }

  /** Appends a sample when `lineNo` is a sample boundary (line start final). */
  private maybeSample(lineNo: number, start: number): void {
    if (lineNo <= 0) return;
    if (this.adaptiveSampling) {
      const last = this.sampleCount - 1;
      if (
        start - this.samples[last] >= SAMPLE_BYTE_INTERVAL ||
        lineNo - this.sampleLines[last] >= SAMPLE_LINE_INTERVAL
      ) {
        this.appendSample(start, lineNo);
      }
      return;
    }
    if (lineNo % this.sampleEvery === 0) this.appendSample(start, lineNo);
  }
}
