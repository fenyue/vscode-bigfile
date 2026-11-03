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
