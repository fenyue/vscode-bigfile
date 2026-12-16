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

/** Visual lines a line of `lineBytes` content bytes needs when the wrap
 * column budget is `effectiveChars`. Bytes serve as a conservative column
 * count (the old auto formula): wide CJK glyphs wrap sooner, never later. */
export function visLinesOf(lineBytes: number, effectiveChars: number): number {
  const b = Number.isFinite(lineBytes) && lineBytes > 0 ? lineBytes : 0;
  const e = Number.isFinite(effectiveChars) && effectiveChars > 0 ? effectiveChars : 1;
  return Math.min(100, Math.ceil(b / e) + 1);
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

export function maxDisplayBytesFor(maxChars: number): number {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return MAX_DISPLAY_BYTES_DEFAULT;
  return Math.min(WALK_BYTE_CAP, Math.max(16, Math.floor(maxChars)) * 2);
}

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

/** Capped spacer height for a wrap layout (same contract as spacerHeight). */
export function wrapSpacerHeight(rowTops: number[], estRowH: number, totalLines: number, maxSpacer: number): number {
  if (totalLines <= 0) return Math.max(1, estRowH);
  const natural = wrapNaturalHeight(rowTops, estRowH, totalLines);
  return Math.min(maxSpacer, Math.max(natural, Math.max(1, estRowH)));
}

/** Largest line whose natural top is ≤ y (topOfLine is strictly monotone:
 * every row is at least one unit tall, so a binary search cannot stick). */
function lineAtNatural(y: number, rowTops: number[], estRowH: number, totalLines: number): number {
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
): number {
  if (totalLines <= 0) return 0;
  const raw = Number.isFinite(line) ? Math.floor(line) : 0;
  const clamped = Math.min(Math.max(raw, 0), totalLines - 1);
  const eh = estRowH > 0 ? estRowH : 1;
  const spacer = wrapSpacerHeight(rowTops, eh, totalLines, maxSpacer);
  const maxScroll = maxScrollOf(spacer, clientH);
  const top = topOfLine(clamped, rowTops, eh);
  if (wrapNaturalHeight(rowTops, eh, totalLines) <= spacer) {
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
): number {
  if (totalLines <= 0) return 0;
  if (totalLines === 1) return 0;
  if (!(scrollTop > 0)) return 0; // NaN / negative guard
  const eh = estRowH > 0 ? estRowH : 1;
  const spacer = wrapSpacerHeight(rowTops, eh, totalLines, maxSpacer);
  const maxScroll = maxScrollOf(spacer, clientH);
  const y = Math.min(scrollTop, maxScroll);
  if (wrapNaturalHeight(rowTops, eh, totalLines) <= spacer) {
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
