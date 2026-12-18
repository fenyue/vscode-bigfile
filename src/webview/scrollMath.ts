/**
 * Pure mapping between line numbers and scroll positions for the virtual
 * scroll container (plan red line #6).
 *
 * Chromium clamps scrollTop at roughly 33,554,428 px, so a 40M-row file can
 * never rely on the native "total height = rows * rowHeight" layout. The
 * webview caps the spacer height (see spacerHeight) and maps lines
 * proportionally onto it.
 *
 * The DOM additionally clamps scrollTop to (scrollHeight - clientHeight), so
 * the compressed regime must map onto [0, spacer - clientH] — mapping onto the
 * full spacer height would leave the file tail unreachable.
 */

/** Capped spacer height: the natural total height when it fits, otherwise the cap. */
export function spacerHeight(totalRows: number, rowH: number, maxSpacer: number): number {
  if (totalRows <= 0) return rowH; // degenerate: nothing to render, keep scroller tiny
  const natural = totalRows * rowH; // ≤ 1e9 * 18 ≈ 1.8e10 — plain number math
  return Math.min(maxSpacer, Math.max(natural, rowH));
}

/** Max scrollTop the DOM will actually produce for this spacer. */
export function maxScrollOf(spacerH: number, clientH: number): number {
  return Math.max(0, spacerH - clientH);
}

/** Scroll position that puts `line` at the top of the viewport (clamped). */
export function lineToScroll(line: number, total: number, spacerH: number, rowH: number, clientH: number): number {
  if (total <= 0) return 0;
  const clamped = Math.min(Math.max(line, 0), total - 1);
  const maxScroll = maxScrollOf(spacerH, clientH);
  if (total * rowH <= spacerH) {
    // native regime: exact pixels, but never past what the DOM can scroll
    return Math.min(clamped * rowH, maxScroll);
  }
  if (total <= 1 || maxScroll <= 0) return 0;
  return Math.round((clamped / (total - 1)) * maxScroll);
}

/** First visible line for a scroll position (clamped, round-trip stable). */
export function scrollToLine(scrollTop: number, total: number, spacerH: number, rowH: number, clientH: number): number {
  if (total <= 0) return 0;
  if (total === 1) return 0;
  if (!(scrollTop > 0)) return 0; // NaN / negative guard
  const maxScroll = maxScrollOf(spacerH, clientH);
  if (total * rowH <= spacerH) {
    return Math.min(total - 1, Math.max(0, Math.round(scrollTop / rowH)));
  }
  if (maxScroll <= 0) return 0;
  const raw = (Math.min(scrollTop, maxScroll) / maxScroll) * (total - 1);
  return Math.min(total - 1, Math.max(0, Math.round(raw)));
}

// ---- per-line wrap layout over prefix sums ----
// The uniform-row model sized EVERY row from the file's longest line, which
// blank-gapped short-line files. The wrap model instead keeps rowTops[i], the
// px top of line i (Σ unitRowH × visual lines of all earlier lines), exact for
// the materialized prefix rowTops[0..len) and a straight estRowH extrapolation
// beyond it. Spacer height, scroll mapping and row positioning all read this
// one table, so the three consumers can never disagree about a line's place.

/** Max display columns per maxChars code unit: wide CJK/emoji glyphs render
 * two columns while the host truncates by UTF-16 code units. */
export const MAX_DISPLAY_COLS_PER_CHAR = 2;

/** Visual lines a line of `lineLength` display columns needs when the wrap
 * column budget is `effectiveChars`. No unconditional extra line: the row box
 * is sized to display content, and render's measured-height guard only ever
 * raises a row when real glyph metrics need another visual line. The cap is
 * derived from the maximum display columns (maxChars × wide-column factor,
 * default 2 for CJK/UTF-16) so narrow viewports and high zoom never truncate
 * the allocation and overflow hidden. */
/** Safety ceiling for an unlimited line's visual-line allocation (~1.5M rows,
 * still below Chromium's element-height limit) — only hit by pathological
 * lines on extremely narrow viewports. */
export const UNLIMITED_VIS_LINES_CAP = 1_500_000;

export function visLinesOf(
  lineLength: number,
  effectiveChars: number,
  maxChars: number = MAX_LINE_DISPLAY_CHARS_DEFAULT,
  maxDisplayCols?: number,
): number {
  const b = Number.isFinite(lineLength) && lineLength > 0 ? lineLength : 0;
  const e = Number.isFinite(effectiveChars) && effectiveChars > 0 ? effectiveChars : 1;
  // Explicit 0 = unlimited display (R6): allocate by the full column estimate.
  if (maxChars === 0) {
    return Math.min(UNLIMITED_VIS_LINES_CAP, Math.max(1, Math.ceil(b / e)));
  }
  const mc = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : MAX_LINE_DISPLAY_CHARS_DEFAULT;
  const maxCols =
    typeof maxDisplayCols === 'number' && Number.isFinite(maxDisplayCols) && maxDisplayCols > 0
      ? Math.max(mc, maxDisplayCols)
      : mc * MAX_DISPLAY_COLS_PER_CHAR;
  const cap = Math.max(100, Math.ceil(maxCols / e) + 2);
  return Math.min(cap, Math.max(1, Math.ceil(b / e)));
}

/** Newline terminator width in bytes for an encoding id. */
export function newlineBytesOf(encoding: string): number {
  return encoding === 'utf16le' || encoding === 'utf16be' ? 2 : 1;
}

/** Content bytes for a raw line span (start offset to next line start minus
 * the line terminator). The last line may not own a terminator; at worst this
 * subtracts one code unit from its estimate. */
export function contentBytesOf(spanBytes: number, encoding: string): number {
  if (!Number.isFinite(spanBytes)) return 0;
  return Math.max(0, Math.floor(spanBytes) - newlineBytesOf(encoding));
}

export type EncodingFamily = 'single' | 'utf16' | 'multibyte';

/** Byte-width family used by the wrap estimator. */
export function encodingFamilyOf(encoding: string): EncodingFamily {
  if (encoding === 'windows-1252' || encoding === 'iso-8859-1' || encoding === 'ascii') {
    return 'single';
  }
  if (encoding === 'utf16le' || encoding === 'utf16be') return 'utf16';
  return 'multibyte';
}

/** Fallback byte-per-char ratio before any loaded line establishes one. */
export const DEFAULT_BYTES_PER_CHAR = 2;
/** Fallback display columns per code unit (wide capable) before samples land. */
export const DEFAULT_COLS_PER_CHAR = 2;

function clampRatio(v: number, lo: number, hi: number, fallback: number): number {
  if (!Number.isFinite(v) || v < lo || v > hi) return fallback;
  return v;
}

/** @deprecated Test-only compatibility helper; production layout uses the
 * encoding-aware `displayLengthOfLine` / `maxCols` cap path instead. */
export function maxDisplayBytesFor(
  maxChars: number,
  encoding: string = 'utf8',
  bytesPerChar: number = DEFAULT_BYTES_PER_CHAR,
): number {
  const mc =
    Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : MAX_LINE_DISPLAY_CHARS_DEFAULT;
  const chars = Math.max(1, mc);
  const family = encodingFamilyOf(encoding);
  if (family === 'single') return Math.min(WALK_BYTE_CAP, chars);
  if (family === 'utf16') return Math.min(WALK_BYTE_CAP, chars * 2);
  const bpc = clampRatio(bytesPerChar, 1, 4, DEFAULT_BYTES_PER_CHAR);
  return Math.min(WALK_BYTE_CAP, Math.round(chars * bpc));
}

/** Estimated display columns of a raw line span, capped by the host's
 * maxChars truncation in the same unit the renderer actually draws. */
export function displayLengthOfLine(
  spanBytes: number,
  maxChars: number,
  encoding: string,
  bytesPerChar: number = DEFAULT_BYTES_PER_CHAR,
  colsPerChar: number = DEFAULT_COLS_PER_CHAR,
): number {
  const content = contentBytesOf(spanBytes, encoding);
  if (content <= 0) return 0;
  const cp = clampRatio(colsPerChar, 0.5, 4, DEFAULT_COLS_PER_CHAR);
  const family = encodingFamilyOf(encoding);
  // Explicit 0 = unlimited display (R6): no maxChars truncation cap.
  if (maxChars === 0) {
    if (family === 'single') return content;
    if (family === 'utf16') return (content / 2) * cp;
    const bpc = clampRatio(bytesPerChar, 1, 4, DEFAULT_BYTES_PER_CHAR);
    return (content / bpc) * cp;
  }
  const mc =
    Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : MAX_LINE_DISPLAY_CHARS_DEFAULT;
  if (family === 'single') {
    return Math.min(content, mc);
  }
  if (family === 'utf16') {
    const units = Math.min(content / 2, mc);
    return units * cp;
  }
  const bpc = clampRatio(bytesPerChar, 1, 4, DEFAULT_BYTES_PER_CHAR);
  const chars = Math.min(content / bpc, mc);
  return chars * cp;
}

/**
 * Character window to render for a sliced long line: maps the visible visual
 * band (in estimated visual lines) to char offsets, adds `marginChars` on both
 * sides, and snaps to the line end when the band reaches the last visual line.
 * Pure so the slicing math is unit-testable without a DOM.
 */
export function sliceRangeForVisualBand(
  totalChars: number,
  totalVisLines: number,
  firstVis: number,
  lastVis: number,
  marginChars: number,
): { start: number; end: number } {
  const total = Number.isFinite(totalChars) && totalChars > 0 ? Math.floor(totalChars) : 0;
  if (total <= 0) return { start: 0, end: 0 };
  const vis = Number.isFinite(totalVisLines) && totalVisLines > 0 ? totalVisLines : 1;
  const margin = Number.isFinite(marginChars) && marginChars > 0 ? Math.floor(marginChars) : 0;
  const firstClamped = Math.max(0, Math.min(vis, Math.floor(Number.isFinite(firstVis) ? firstVis : 0)));
  const lastClamped = Math.max(firstClamped, Math.min(vis, Math.ceil(Number.isFinite(lastVis) ? lastVis : firstClamped)));
  const charsPerVis = total / vis;
  let start = Math.floor(firstClamped * charsPerVis) - margin;
  let end = Math.ceil(lastClamped * charsPerVis) + margin;
  if (lastClamped >= vis - 2) end = total;
  start = Math.max(0, Math.min(total, start));
  end = Math.max(start, Math.min(total, end));
  return { start, end };
}

/**
 * Pick evicted lines from a char-budgeted line cache: longest entries leave
 * first, skipping the visible window, until the remaining char total fits the
 * target. Pure helper shared with the webview cache trimmer.
 */
export function pickEvictionLines(
  entries: readonly { line: number; chars: number }[],
  visibleLo: number,
  visibleHi: number,
  charLimit: number,
  targetChars: number,
): number[] {
  let chars = 0;
  for (const e of entries) chars += Math.max(0, e.chars);
  const target = Number.isFinite(targetChars) && targetChars > 0 ? targetChars : charLimit * 0.75;
  if (!(charLimit > 0) || chars <= charLimit) return [];
  const candidates = entries
    .filter((e) => !(e.line >= visibleLo && e.line < visibleHi) && e.chars > 0)
    .sort((a, b) => b.chars - a.chars || a.line - b.line);
  const out: number[] = [];
  for (const c of candidates) {
    if (chars <= target) break;
    out.push(c.line);
    chars -= c.chars;
  }
  return out;
}

/** Wrap layout inputs whose change requires a relayout + top-line re-anchor. */
export interface WrapState {
  readonly wordWrap: boolean;
  readonly wrapLines: number;
  readonly fullWrap: boolean;
  readonly perLine: boolean;
}

/** Normalize the wrap inputs the same way the webview uses them. */
export function wrapStateOf(wordWrap: boolean, wrapLines: number, fullWrap: boolean): WrapState {
  const w = wordWrap === true;
  const lines = Number.isFinite(wrapLines) ? Math.max(0, Math.min(100, Math.floor(wrapLines))) : 0;
  return {
    wordWrap: w,
    wrapLines: lines,
    fullWrap: w && fullWrap === true,
    perLine: w && !fullWrap && lines === 0,
  };
}

/** True when any wrap/Layout input actually flipped (wordWrap, wrapLines,
 * fullWrap or the virtual per-line wrap branch). */
export function wrapStateChanged(prev: WrapState, next: WrapState): boolean {
  return (
    prev.wordWrap !== next.wordWrap ||
    prev.wrapLines !== next.wrapLines ||
    prev.fullWrap !== next.fullWrap ||
    prev.perLine !== next.perLine
  );
}

/**
 * Full-wrap (natural DOM flow) gate: small text files keep the muscle-memory
 * whole-file flow, while anything over the byte budget stays on the virtual
 * wrap path. Line count alone fails for sparse-newline binary files: 1 MB of
 * random bytes lands near 4k lines and used to build every row synchronously.
 */
export const WRAP_FULL_LIMIT = 10000;
export const FULLWRAP_MAX_BYTES = 256 * 1024;

export function shouldUseFullWrap(
  wordWrap: boolean,
  scanDone: boolean,
  totalLines: number,
  fileSize: number,
): boolean {
  return (
    wordWrap &&
    scanDone &&
    totalLines > 0 &&
    totalLines <= WRAP_FULL_LIMIT &&
    Number.isFinite(fileSize) &&
    fileSize >= 0 &&
    fileSize <= FULLWRAP_MAX_BYTES
  );
}

/**
 * Display budget mirror of the host's per-line truncation (T9c). The host
 * pushLine reads at most `maxLineDisplayChars * 4 + 64` bytes (bounded by
 * WALK_BYTE_CAP = 8 MB), decodes, then slices to `maxLineDisplayChars`
 * UTF-16 code units. The widest visible text is therefore ≤ 2 display columns
 * per code unit (CJK) → `2 × maxChars` columns. Since a line's UTF-8 byte
 * length is always ≥ its display-column count, capping the byte figure at
 * that column budget never under-reserves vertical space and stops a giant
 * line from hitting the 100-visual-line ceiling on ordinary viewports.
 * Short lines below the cap keep their exact byte count (T4 formula intact).
 */
export const MAX_LINE_DISPLAY_CHARS_DEFAULT = 2000;
/** Mirrors lineIndex.ts WALK_BYTE_CAP (host per-line read cap). */
export const WALK_BYTE_CAP = 8 * 1024 * 1024;
export const MAX_DISPLAY_BYTES_DEFAULT = Math.min(
  WALK_BYTE_CAP,
  Math.max(16, MAX_LINE_DISPLAY_CHARS_DEFAULT) * 2,
);

/** @deprecated Test-only compatibility helper; production code uses
 * `displayLengthOfLine` and measured rendered columns. */
export function displayedLineBytes(
  lineBytes: number,
  maxDisplayBytes: number = MAX_DISPLAY_BYTES_DEFAULT,
): number {
  if (!Number.isFinite(lineBytes)) return 0;
  const bytes = Math.max(0, lineBytes);
  const cap =
    Number.isFinite(maxDisplayBytes) && maxDisplayBytes > 0
      ? maxDisplayBytes
      : MAX_DISPLAY_BYTES_DEFAULT;
  return Math.min(bytes, cap);
}

const COMBINING_MARK_RE = /\p{M}/u;
const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
/** BMP combining-mark cache: 0 unknown, 1 not a mark, 2 mark. */
const combiningMarkCache = new Uint8Array(0x10000);

/** Fast reject ranges that never contain Unicode combining marks (\p{M}),
 * notably CJK ideographs: pure Chinese lines must not build a string and run
 * a regex for every code point. */
function mayBeCombiningMark(cp: number): boolean {
  if (cp >= 0x3400 && cp <= 0x4dbf) return false;
  if (cp >= 0x4e00 && cp <= 0x9fff) return false;
  if (cp >= 0xac00 && cp <= 0xd7a3) return false;
  if (cp >= 0xf900 && cp <= 0xfaff) return false;
  if (cp >= 0x20000 && cp <= 0x3fffd) return false;
  return true;
}

/** Zero-width code points: combining marks, ZWJ/VS16/variation selectors,
 * skin-tone modifiers, zero-width format characters and emoji tag chars. */
function isZeroWidthCodePoint(cp: number): boolean {
  if (cp === 0x200b || cp === 0x200c || cp === 0x200e || cp === 0x200f || cp === 0x2060 || cp === 0xfeff) {
    return true;
  }
  if (cp >= 0xfe00 && cp <= 0xfe0f) return true; // VS1..VS16
  if (cp >= 0xe0100 && cp <= 0xe01ef) return true; // variation selectors supplement
  if (cp >= 0x1f3fb && cp <= 0x1f3ff) return true; // emoji skin-tone modifiers
  if (cp >= 0xe0020 && cp <= 0xe007f) return true; // emoji tag sequence
  if (cp >= 0x0300) {
    if (!mayBeCombiningMark(cp)) return false;
    if (cp < 0x10000) {
      const cached = combiningMarkCache[cp];
      if (cached !== 0) return cached === 2;
      const yes = COMBINING_MARK_RE.test(String.fromCodePoint(cp));
      combiningMarkCache[cp] = yes ? 2 : 1;
      return yes;
    }
    return COMBINING_MARK_RE.test(String.fromCodePoint(cp));
  }
  return false;
}

function isRegionalIndicatorCodePoint(cp: number): boolean {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

/** Display columns of decoded text: East Asian wide glyphs take `wideCols`
 * columns (measured from the live font), tabs advance to the next stop.
 * Wide emoji blocks, regional-indicator pairs and zero-width modifiers follow
 * the browser's actual glyph advances closely enough for wrap allocation. */
export function textColumns(text: string, wideCols = 2, tabWidth = 4): number {
  const w = Number.isFinite(wideCols) && wideCols > 0 ? wideCols : 2;
  const tw = Number.isFinite(tabWidth) && tabWidth > 0 ? Math.floor(tabWidth) : 4;
  let cols = 0;
  let joinNext = false;
  let regionalOpen = false;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 9) {
      cols += tw - (cols % tw);
      joinNext = false;
      regionalOpen = false;
      continue;
    }
    if (cp === 0x200d) {
      joinNext = true; // ZWJ joins the next wide emoji component into this cluster
      regionalOpen = false;
      continue;
    }
    if (isZeroWidthCodePoint(cp)) continue;
    if (isRegionalIndicatorCodePoint(cp)) {
      joinNext = false;
      if (regionalOpen) {
        regionalOpen = false; // second half of a flag pair adds no column
      } else {
        regionalOpen = true;
        cols += w;
      }
      continue;
    }
    regionalOpen = false;
    if (joinNext) {
      joinNext = false;
      if (isWideCodePoint(cp)) continue; // joined emoji component: zero extra width
    }
    if (cp >= 0x20 && isWideCodePoint(cp)) {
      cols += w;
    } else {
      cols += 1;
    }
  }
  return cols;
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    // Only truly emoji-presentation symbols in misc/dingbats are wide;
    // U+2713 ✓ / U+2717 ✗ and other text-style symbols stay one column.
    (cp >= 0x2600 && cp <= 0x27bf && EMOJI_PRESENTATION_RE.test(String.fromCodePoint(cp))) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** Conservative pre-measure visual-line estimate: greedy word wrapping in
 * display-column units plus whitespace break slack. Measurement replaces it
 * for rendered rows; it exists so probe baseVis checks stay independent from
 * DOM contentLines. */
export function wrapLineCount(text: string, effectiveChars: number, wideCols = 2, tabWidth = 4): number {
  const limit = Math.max(1, Math.floor(Number.isFinite(effectiveChars) && effectiveChars > 0 ? effectiveChars : 1));
  const w = Number.isFinite(wideCols) && wideCols > 0 ? wideCols : 2;
  const tw = Number.isFinite(tabWidth) && tabWidth > 0 ? Math.floor(tabWidth) : 4;
  let lines = 1;
  let line = 0;
  let word = 0;
  const placeWord = (): void => {
    if (word <= 0) return;
    if (line > 0 && line + word <= limit) {
      line += word;
    } else if (word <= limit) {
      if (line > 0) lines++;
      line = word;
    } else {
      const needed = Math.ceil(word / limit);
      if (line > 0) lines += needed;
      else lines += needed - 1;
      line = word - (needed - 1) * limit;
      if (line === 0) line = limit;
    }
    word = 0;
  };
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 9) {
      placeWord();
      const adv = tw - (line % tw);
      if (line + adv > limit) {
        lines++;
        line = adv;
      } else {
        line += adv;
      }
      continue;
    }
    if (cp === 0x20 || cp === 0xa0) {
      placeWord();
      if (line + 1 > limit) {
        lines++;
        line = 0;
      } else {
        line += 1;
      }
      continue;
    }
    if (cp === 0x200d || isZeroWidthCodePoint(cp)) continue;
    const cw = isRegionalIndicatorCodePoint(cp)
      ? 1
      : cp >= 0x20 && isWideCodePoint(cp)
        ? w
        : 1;
    word += cw;
  }
  placeWord();
  return Math.max(1, lines);
}

/** @deprecated Test-only compatibility helper; production DOM insertion binary-searches
 * the live children collection directly and no longer imports this. */
export function insertIndexOrdered(sortedLines: readonly number[], line: number): number {
  let lo = 0;
  let hi = sortedLines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedLines[mid] < line) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Natural px top of `line`: exact from the materialized rowTops prefix, then
 * `estRowH` per line for the estimated tail (also covers a table that has not
 * started yet — an empty rowTops is all-estimate). */
export function topOfLine(line: number, rowTops: number[], estRowH: number): number {
  const eh = estRowH > 0 ? estRowH : 1;
  const l = Number.isFinite(line) ? Math.floor(line) : 0;
  if (l <= 0) return 0;
  const n = rowTops.length;
  if (n === 0) return l * eh;
  if (l < n) return rowTops[l];
  return rowTops[n - 1] + (l - (n - 1)) * eh;
}

/** Rewrite seed for a `lines` batch landing at `from` when the table does not
 * reach it yet (a goto/search jump far past the materialized window): the
 * plain `rowTops[from - 1]` read would be undefined and NaN-poison every top
 * below. Backfills [len, from) with estimate tops — the table stays DENSE, no
 * holes — and returns the natural top of line `from - 1` (topOfLine
 * semantics: tail value + estRowH × gap) to seed the batch's own rewrite. */
export function seedWrapTops(rowTops: number[], from: number, estRowH: number): number {
  if (!(from > 0)) return 0;
  const eh = estRowH > 0 ? estRowH : 1;
  const n = rowTops.length;
  if (from <= n) return rowTops[from - 1];
  // Extrapolate from the tail; -eh seeds the empty-table case so top(0) = 0.
  const prev = n > 0 ? rowTops[n - 1] : -eh;
  for (let i = n; i < from; i++) rowTops[i] = prev + eh * (i - n + 1);
  return rowTops[from - 1];
}

/** Natural (uncapped) px height of `totalLines` lines — the bottom of the tail. */
export function wrapNaturalHeight(rowTops: number[], estRowH: number, totalLines: number): number {
  if (totalLines <= 0) return 0;
  return topOfLine(totalLines, rowTops, estRowH);
}

/** Capped spacer height for a wrap layout (same contract as spacerHeight).
 * `lastLineSlotPx` is the LAST line's real slot height when the caller knows
 * it: the last line has no rowTops slot beyond it and topOfLine would price it
 * at one flat estRowH — a huge LAST line (single-line files, long tails) must
 * contribute its true height or the spacer collapses and the tail becomes
 * unreachable (T12b P0-3). Omitted = legacy flat-tail behavior (unit tests). */
export function wrapSpacerHeight(
  rowTops: number[],
  estRowH: number,
  totalLines: number,
  maxSpacer: number,
  lastLineSlotPx?: number,
): number {
  if (totalLines <= 0) return Math.max(1, estRowH);
  const eh = estRowH > 0 ? estRowH : 1;
  const tailSlot = lastLineSlotPx !== undefined && lastLineSlotPx > 0 ? lastLineSlotPx : eh;
  const natural =
    totalLines === 1 ? tailSlot : topOfLine(totalLines - 1, rowTops, eh) + tailSlot;
  return Math.min(maxSpacer, Math.max(natural, Math.max(1, eh)));
}

/** Largest line whose natural top is ≤ y (topOfLine is strictly monotone:
 * every row is at least one unit tall, so a binary search cannot stick). */
export function lineAtNatural(y: number, rowTops: number[], estRowH: number, totalLines: number): number {
  if (!(y > 0)) return 0;
  let lo = 0;
  let hi = totalLines - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2); // plain division: totalLines can pass 2^31
    if (topOfLine(mid, rowTops, estRowH) <= y) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** Scroll position that puts `line`'s top at the viewport top (wrap layout).
 * Native regime: the line's exact px, never past what the DOM can scroll.
 * Compressed regime: px-proportional onto the capped spacer — with uniform
 * rows the ratio equals the old index-proportional formula, and the last line
 * still lands on maxScroll (P1-1 guard). */
export function wrapLineToScroll(
  line: number,
  rowTops: number[],
  estRowH: number,
  totalLines: number,
  clientH: number,
  maxSpacer: number,
  lastLineSlotPx?: number,
): number {
  if (totalLines <= 0) return 0;
  const raw = Number.isFinite(line) ? Math.floor(line) : 0;
  const clamped = Math.min(Math.max(raw, 0), totalLines - 1);
  const eh = estRowH > 0 ? estRowH : 1;
  const spacer = wrapSpacerHeight(rowTops, eh, totalLines, maxSpacer, lastLineSlotPx);
  const maxScroll = maxScrollOf(spacer, clientH);
  const top = topOfLine(clamped, rowTops, eh);
  const tailSlot = lastLineSlotPx !== undefined && lastLineSlotPx > 0 ? lastLineSlotPx : eh;
  const natural = topOfLine(totalLines - 1, rowTops, eh) + tailSlot;
  if (natural <= spacer) {
    return Math.min(top, maxScroll); // native regime: exact pixels
  }
  if (maxScroll <= 0 || totalLines <= 1) return 0;
  const denom = topOfLine(totalLines - 1, rowTops, eh);
  if (denom <= 0) return 0;
  return Math.round((top / denom) * maxScroll);
}

/** First visible line for a scroll position (wrap layout). Native regime:
 * the line whose top band contains the position. Compressed regime: the same
 * search over the ROUNDED forward images — inverting the exact px while the
 * forward map rounds would land a band early (round-trip error up to a whole
 * row); inverting the images themselves makes scrollToLine(lineToScroll(l))
 * land back on l (±1 when several lines share one scroll pixel). */
export function wrapScrollToLine(
  scrollTop: number,
  rowTops: number[],
  estRowH: number,
  totalLines: number,
  clientH: number,
  maxSpacer: number,
  lastLineSlotPx?: number,
): number {
  if (totalLines <= 0) return 0;
  if (totalLines === 1) return 0;
  if (!(scrollTop > 0)) return 0; // NaN / negative guard
  const eh = estRowH > 0 ? estRowH : 1;
  const spacer = wrapSpacerHeight(rowTops, eh, totalLines, maxSpacer, lastLineSlotPx);
  const maxScroll = maxScrollOf(spacer, clientH);
  const y = Math.min(scrollTop, maxScroll);
  const tailSlot = lastLineSlotPx !== undefined && lastLineSlotPx > 0 ? lastLineSlotPx : eh;
  const natural = topOfLine(totalLines - 1, rowTops, eh) + tailSlot;
  if (natural <= spacer) {
    return lineAtNatural(y, rowTops, eh, totalLines); // native regime
  }
  if (maxScroll <= 0) return 0;
  const denom = topOfLine(totalLines - 1, rowTops, eh);
  if (denom <= 0) return 0;
  const k = maxScroll / denom;
  let lo = 0;
  let hi = totalLines - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2); // plain division: totalLines can pass 2^31
    if (Math.round(topOfLine(mid, rowTops, eh) * k) <= y) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}
