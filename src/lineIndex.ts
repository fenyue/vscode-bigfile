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
import { decodeTextRaw, newlineStep, resolveAutoEncoding, scanCompatible } from './encoding.js';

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

export interface LinesResult {
  firstLine: number;
  lines: string[];
  totals: number[];
  offsets: number[];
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
  /**
   * Mutable via `updateEncoding`: the decoder can be swapped in place only
   * when the newline width is unchanged (1↔1 or 2↔2). A width change would
   * invalidate every recorded offset and must rebuild the indexer.
   */
  encoding: TextEncoding;
  private samples = new Float64Array(1024);
  private sampleCount = 0;
  /** Recently walked complete spans (bounded, FIFO eviction via Map order). */
  private spanCache = new Map<number, LineSpan>();
  private scanPromise: Promise<void> | undefined;
  private scanDoneFlag = false;
  private totalExact = 0;
  private completedLines = 0;
  private scannedBytes: number;
  private progressCb?: (p: ScanProgress) => void;
  /** Longest line content in bytes (used to size wrap-mode rows). */
  private maxContentBytes = 0;
  /** Set by cancel(): an abandoned scanner stops at the next chunk boundary. */
  private cancelled = false;

  constructor(reader: RandomReadFile, encoding: TextEncoding, opts?: LineIndexerOptions) {
    this.reader = reader;
    this.encoding = encoding;
    this.sampleEvery = Math.max(1, Math.floor(opts?.sampleEvery ?? 1024));
    this.dataStart = Math.max(0, Math.min(opts?.bomLength ?? 0, reader.size));
    this.scannedBytes = this.dataStart;
    this.appendSample(this.dataStart); // sample[0] = start of line 0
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
    let started = false;
    const out: string[] = [];
    const totals: number[] = [];
    const offsets: number[] = [];
    let first = -1;
    for await (const e of this.spansFrom(k * this.sampleEvery)) {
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
    const est = estimateLineForOffset(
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
    const raw = want > 0 ? await this.reader.read(span.offset, want) : Buffer.alloc(0);
    const text = this.decodeBytes(raw);
    const full = span.contentBytes <= raw.length;
    totals.push(full ? text.length : -1);
    offsets.push(span.offset);
    out.push(maxChars === Infinity ? text : text.length > maxChars ? text.slice(0, maxChars) : text);
  }

  /** Walks line spans starting at the nearest sample ≤ startLine. Cached spans
   * (inside the sample bracket and any contiguous cached run after it) are
   * replayed without reading; every yielded span is remembered in the bounded
   * cache. Single-byte encodings use native Buffer.indexOf for the walk. */
  private async *spansFrom(startLine: number): AsyncGenerator<{ line: number; span: LineSpan }> {
    const size = this.reader.size;
    const step = newlineStep(this.encoding);
    let k = Math.floor(startLine / this.sampleEvery);
    if (k >= this.sampleCount) k = this.sampleCount - 1;
    if (k < 0) k = 0;
    const sampleLine = k * this.sampleEvery;
    let pos = this.samples[k];
    let nextLine = sampleLine;
    let contentStart = pos;
    const cached = this.cachedSpanInBracket(sampleLine, startLine);
    if (cached) {
      // Replay through the same yield contract, then resume after its
      // complete terminator (the cache only stores finished spans).
      yield { line: cached.line, span: cached.span };
      const end = cached.span.offset + cached.span.contentBytes + cached.span.terminatorBytes;
      nextLine = cached.line + 1;
      pos = end;
      contentStart = end;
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

    // UTF-16LE/BE keep the code-unit walk (2-byte grid, same semantics).
    let pendingCR: number | undefined; // absolute offset of an unpaired \r
    let buf = await this.reader.read(pos, Math.min(WALK_CHUNK, Math.max(0, size - pos)));
    let bi = 0;
    while (true) {
      if (bi + step > buf.length) {
        if (pos + buf.length >= size) break;
        pos += buf.length;
        buf = await this.reader.read(pos, Math.min(WALK_CHUNK, size - pos));
        bi = 0;
        continue;
      }
      const cu = this.codeAt(buf, bi);
      const abs = pos + bi;
      if (pendingCR !== undefined) {
        const crAbs = pendingCR;
        pendingCR = undefined;
        if (cu === 0x0a) {
          // CRLF: one terminator spanning both code units
          const span: LineSpan = {
            offset: contentStart,
            contentBytes: crAbs - contentStart,
            terminatorBytes: abs + step - crAbs,
          };
          this.rememberSpan(nextLine, span);
          yield { line: nextLine++, span };
          contentStart = abs + step;
          bi += step;
          continue;
        }
        // lone \r ended the line right after the CR
        const span: LineSpan = { offset: contentStart, contentBytes: crAbs - contentStart, terminatorBytes: step };
        this.rememberSpan(nextLine, span);
        yield { line: nextLine++, span };
        contentStart = crAbs + step;
        // fall through: the current code unit starts the next line
      }
      if (cu === 0x0a) {
        const span: LineSpan = { offset: contentStart, contentBytes: abs - contentStart, terminatorBytes: step };
        this.rememberSpan(nextLine, span);
        yield { line: nextLine++, span };
        contentStart = abs + step;
      } else if (cu === 0x0d) {
        pendingCR = abs;
      }
      bi += step;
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

  private appendSample(offset: number): void {
    if (this.sampleCount === this.samples.length) {
      const grown = new Float64Array(this.samples.length * 2);
      grown.set(this.samples);
      this.samples = grown;
    }
    this.samples[this.sampleCount++] = offset;
  }

  private async doScan(): Promise<void> {
    const step = newlineStep(this.encoding);
    let pos = this.dataStart;
    let pendingCR = false;
    let expectedLF = -1; // absolute offset expected for a CRLF's \n (single-byte path)
    let lineNo = 0;
    let lineStart = this.dataStart;
    let contentStart = this.dataStart;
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
              lineStart = abs + step;
              contentStart = abs + step;
              this.maybeSample(lineNo, lineStart);
              continue;
            }
            // lone \r: the provisional start after the \r is now final
            this.maybeSample(lineNo, lineStart);
            // fall through: cu starts the next line and is processed below
          }
          this.noteLineLength(abs - contentStart);
          lineNo++;
          lineStart = abs + step;
          contentStart = abs + step;
          if (cu === 0x0a) {
            this.maybeSample(lineNo, lineStart);
          } else {
            // provisional — corrected when a \n follows; sample deferred
            pendingCR = true;
            expectedLF = abs + step;
          }
        }
      } else {
        // UTF-16LE/BE keep the code-unit loop (2-byte grid, same semantics).
        for (let i = 0; i + step <= buf.length; i += step) {
          const cu = this.codeAt(buf, i);
          const abs = pos + i;
          if (pendingCR) {
            pendingCR = false;
            if (cu === 0x0a) {
              // CRLF: the \n completes the terminator — the next line starts
              // AFTER it, and a deferred sample must use that corrected start
              lineStart = abs + step;
              contentStart = abs + step;
              this.maybeSample(lineNo, lineStart);
              continue;
            }
            // lone \r: the provisional start after the \r is now final
            this.maybeSample(lineNo, lineStart);
            // fall through: cu starts the next line and is processed below
          }
          if (cu === 0x0a) {
            this.noteLineLength(abs - contentStart);
            lineNo++;
            lineStart = abs + step;
            contentStart = abs + step;
            this.maybeSample(lineNo, lineStart);
          } else if (cu === 0x0d) {
            this.noteLineLength(abs - contentStart);
            lineNo++;
            lineStart = abs + step; // provisional — corrected when a \n follows
            contentStart = abs + step;
            pendingCR = true; // sample deferred until the terminator resolves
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
      this.maybeSample(lineNo, lineStart); // \r at EOF: start is final
    }
    if (this.dataStart < this.reader.size && lineStart < this.reader.size) {
      this.noteLineLength(this.reader.size - contentStart);
      lineNo++;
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

  private noteLineLength(bytes: number): void {
    if (bytes > this.maxContentBytes) this.maxContentBytes = bytes;
  }

  /** Appends a sample when `lineNo` is a sample boundary (line start final). */
  private maybeSample(lineNo: number, start: number): void {
    if (lineNo > 0 && lineNo % this.sampleEvery === 0) this.appendSample(start);
  }
}
