/**
 * Font-size zoom math for the big-file viewer (pure functions — no DOM, no
 * vscode import) so the webview, the extension host and node:test all share
 * one definition.
 *
 * Why font size and not CSS `zoom`: rows are absolutely positioned at
 * `(line - first) * rowH` and the capped spacer maps line numbers onto pixels,
 * so the DOM row height must come from the same metric the CSS is given.
 * Zooming the whole document would also scale the toolbar/dialogs and leave
 * measureCharWidth() with fractional widths that poison the horizontal
 * scroll-range cache.
 */

export const DEFAULT_FONT_PX = 13;
export const MIN_FONT_PX = 8;
export const MAX_FONT_PX = 40;
/** Accumulated (not per-event) wheel pixels needed to step one font pixel. */
export const WHEEL_THRESHOLD = 40;

/** Row height at DEFAULT_FONT_PX (mirrors the CSS `var(--row-h)` fallback). */
const BASELINE_ROW_H = 18;
/** Never collapse the row grid, even at the smallest legal font. */
const MIN_UNIT_ROW_H = 10;

// Binary (hex) mode uses its OWN grid constants (plan fatal-item #6): mixing
// the text 18/10 baseline into the hex layout misaligns every row.
export const HEX_BASELINE_ROW_H = 20;
export const HEX_MIN_UNIT_ROW_H = 12;

/** `px` must be a positive number; invalid input falls back to the default. */
export function clampFontPx(px: number): number {
  if (!Number.isFinite(px) || px <= 0) return DEFAULT_FONT_PX;
  return Math.min(MAX_FONT_PX, Math.max(MIN_FONT_PX, Math.round(px)));
}

/** One font pixel per step, clamped at both ends (a step never wraps around). */
export function nextFontPx(cur: number, dir: 1 | -1): number {
  return clampFontPx(clampFontPx(cur) + dir);
}

/**
 * Row height for ONE visual line. The grid is 18 px at the 13 px baseline, so
 * the ratio keeps previously computed scroll offsets meaningful when the user
 * zooms back to the default size.
 */
export function unitRowHeight(fontPx: number): number {
  const px = clampFontPx(fontPx);
  return Math.max(MIN_UNIT_ROW_H, Math.round((px * BASELINE_ROW_H) / DEFAULT_FONT_PX));
}

/**
 * Row height of ONE hex row (binary mode): 20 px at the 13 px baseline,
 * clamped at 12 px. Deliberately NOT unitRowHeight — the hex grid is a
 * separate 20/12 system so a shared zoom value never couples the two layouts.
 */
export function hexUnitRowHeight(fontPx: number): number {
  const px = clampFontPx(fontPx);
  return Math.max(HEX_MIN_UNIT_ROW_H, Math.round((px * HEX_BASELINE_ROW_H) / DEFAULT_FONT_PX));
}

/**
 * Wheel deltas arrive in three DeltaModes — pixels (precision mice), lines
 * (some touchpads / settings) and pages (legacy). Normalizing to
 * scroll-container pixels lets one accumulation threshold serve all of them.
 */
export function normalizeWheelDelta(deltaY: number, deltaMode: number, rowH: number, clientH: number): number {
  if (!Number.isFinite(deltaY)) return 0;
  if (deltaMode === 1) return deltaY * (rowH > 0 ? rowH : BASELINE_ROW_H);
  if (deltaMode === 2) return deltaY * (clientH > 0 ? clientH : 1);
  return deltaY; // deltaMode 0 is already in scroll-container pixels
}

export interface WheelStep {
  /** Accumulator to carry into the next event. */
  accum: number;
  /** 0 = below threshold; +1 = zoom in; -1 = zoom out. */
  step: -1 | 0 | 1;
}

/**
 * Stepping on every event would let one trackpad pinch (a burst of small
 * deltas) run the font from 8 to 40. Accumulate instead and step once the
 * absolute sum crosses `threshold`; the accumulator resets on every step so
 * the next step also needs a full threshold.
 *
 * A wheel-up / spread gesture reports a NEGATIVE deltaY, i.e. zoom in (+1).
 */
export function accumulateWheel(accum: number, delta: number, threshold = WHEEL_THRESHOLD): WheelStep {
  const base = Number.isFinite(accum) ? accum : 0;
  const d = Number.isFinite(delta) ? delta : 0;
  const next = base - d;
  const limit = threshold > 0 ? threshold : WHEEL_THRESHOLD;
  if (Math.abs(next) < limit) return { accum: next, step: 0 };
  return { accum: 0, step: next > 0 ? 1 : -1 };
}
