import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FULLWRAP_MAX_BYTES,
  MAX_DISPLAY_BYTES_DEFAULT,
  WALK_BYTE_CAP,
  WRAP_FULL_LIMIT,
  contentBytesOf,
  displayLengthOfLine,
  displayedLineBytes,
  encodingFamilyOf,
  insertIndexOrdered,
  lineToScroll,
  maxDisplayBytesFor,
  newlineBytesOf,
  pickEvictionLines,
  scrollToLine,
  seedWrapTops,
  shouldUseFullWrap,
  sliceRangeForVisualBand,
  spacerHeight,
  maxScrollOf,
  textColumns,
  topOfLine,
  visLinesOf,
  wrapLineCount,
  wrapLineToScroll,
  wrapNaturalHeight,
  wrapScrollToLine,
  wrapSpacerHeight,
  wrapStateChanged,
  wrapStateOf,
} from '../webview/scrollMath.js';

const ROW_H = 18;
const SPACER_MAX = 1 << 20;
const CLIENT_H = 800; // typical viewport height in px

test('spacer height caps at 2^20 px for 1e9 rows (Chromium scrollTop limit)', () => {
  assert.equal(spacerHeight(1e9, ROW_H, SPACER_MAX), SPACER_MAX);
  assert.equal(spacerHeight(100, ROW_H, SPACER_MAX), 100 * ROW_H);
  assert.equal(spacerHeight(0, ROW_H, SPACER_MAX), ROW_H);
});

test('compressed regime: the last line stays reachable within the DOM clamp', () => {
  const sp = spacerHeight(1e9, ROW_H, SPACER_MAX);
  const maxScroll = maxScrollOf(sp, CLIENT_H);
  assert.equal(maxScroll, sp - CLIENT_H);
  assert.equal(lineToScroll(0, 1e9, sp, ROW_H, CLIENT_H), 0);
  const last = lineToScroll(1e9 - 1, 1e9, sp, ROW_H, CLIENT_H);
  // DOM clamps scrollTop at (scrollHeight - clientHeight): the last line must
  // map to a position the browser can actually reach (P1-1 regression guard).
  assert.equal(last, maxScroll, `last=${last} must equal maxScroll=${maxScroll}`);
  assert.equal(scrollToLine(maxScroll, 1e9, sp, ROW_H, CLIENT_H), 1e9 - 1);
});

test('native regime: exact pixel identity (DOM-reachable lines)', () => {
  const sp = spacerHeight(1000, ROW_H, SPACER_MAX); // natural height 18000
  assert.equal(lineToScroll(7, 1000, sp, ROW_H, CLIENT_H), 7 * ROW_H);
  assert.equal(lineToScroll(950, 1000, sp, ROW_H, CLIENT_H), 950 * ROW_H);
  // The very last lines cannot be top-aligned (scrollTop caps at height - clientH);
  // they stay visible at the viewport bottom instead.
  assert.equal(lineToScroll(999, 1000, sp, ROW_H, CLIENT_H), maxScrollOf(sp, CLIENT_H));
  assert.equal(scrollToLine(7 * ROW_H, 1000, sp, ROW_H, CLIENT_H), 7);
});

test('lineToScroll clamps out-of-range lines', () => {
  const sp = spacerHeight(1000, ROW_H, SPACER_MAX);
  assert.equal(lineToScroll(-5, 1000, sp, ROW_H, CLIENT_H), 0);
  assert.equal(lineToScroll(5000, 1000, sp, ROW_H, CLIENT_H), lineToScroll(999, 1000, sp, ROW_H, CLIENT_H));
});

test('scrollToLine clamps to [0, total-1]', () => {
  const sp = spacerHeight(1000, ROW_H, SPACER_MAX);
  assert.equal(scrollToLine(-1, 1000, sp, ROW_H, CLIENT_H), 0);
  assert.equal(scrollToLine(0, 1000, sp, ROW_H, CLIENT_H), 0);
  assert.equal(scrollToLine(sp, 1000, sp, ROW_H, CLIENT_H), 999);
  assert.equal(scrollToLine(1e12, 1000, sp, ROW_H, CLIENT_H), 999);
  const spc = spacerHeight(1e9, ROW_H, SPACER_MAX);
  assert.equal(scrollToLine(1e15, 1e9, spc, ROW_H, CLIENT_H), 1e9 - 1);
});

test('round trip: scrollToLine(lineToScroll(l)) === l at DOM-reachable probes', () => {
  for (const total of [2, 100, 1000, 1e6, 1e9]) {
    const sp = spacerHeight(total, ROW_H, SPACER_MAX);
    if (total * ROW_H <= CLIENT_H) {
      // content shorter than the viewport: nothing scrolls, everything visible
      assert.equal(lineToScroll(total - 1, total, sp, ROW_H, CLIENT_H), 0);
      continue;
    }
    const compressed = total * ROW_H > SPACER_MAX;
    // Native regime: only rows whose top can actually be aligned (≤ maxScroll/rowH)
    // round-trip; tail rows are visible at the viewport bottom instead.
    // Compressed regime: proportional mapping round-trips at any probe.
    const topLimit = compressed ? total - 1 : Math.floor(maxScrollOf(sp, CLIENT_H) / ROW_H);
    const candidates = compressed
      ? [0, Math.floor(total / 2), total - 1]
      : [0, 1, Math.floor(total / 2), total - 1];
    const probes = [...new Set(candidates)].filter((l) => l >= 0 && l <= Math.min(total - 1, topLimit));
    for (const l of probes) {
      const scroll = lineToScroll(l, total, sp, ROW_H, CLIENT_H);
      assert.ok(scroll >= 0 && scroll <= maxScrollOf(sp, CLIENT_H) || !compressed,
        `total=${total} line=${l} scroll=${scroll}`);
      assert.equal(scrollToLine(scroll, total, sp, ROW_H, CLIENT_H), l, `round trip total=${total} line=${l}`);
    }
  }
});

test('degenerate totals: 0 and 1 are safe', () => {
  assert.equal(scrollToLine(0, 0, ROW_H, ROW_H, CLIENT_H), 0);
  assert.equal(scrollToLine(999, 0, ROW_H, ROW_H, CLIENT_H), 0);
  assert.equal(lineToScroll(0, 0, ROW_H, ROW_H, CLIENT_H), 0);
  assert.equal(scrollToLine(999, 1, ROW_H, ROW_H, CLIENT_H), 0);
  assert.equal(lineToScroll(0, 1, ROW_H, ROW_H, CLIENT_H), 0);
  assert.equal(lineToScroll(7, 1, ROW_H, ROW_H, CLIENT_H), 0);
});

test('NaN and negative scrollTop guard; maxScroll never negative', () => {
  const sp = spacerHeight(100, ROW_H, SPACER_MAX);
  assert.equal(scrollToLine(Number.NaN, 100, sp, ROW_H, CLIENT_H), 0);
  assert.equal(scrollToLine(-3, 100, sp, ROW_H, CLIENT_H), 0);
  assert.equal(maxScrollOf(500, 800), 0); // spacer smaller than viewport: no scroll
});

// ---- per-line wrap layout over prefix sums ----

/** Prefix tops from per-line px heights: tops[i] = Σ heights[0..i). */
function buildRowTops(heights: number[]): number[] {
  const tops: number[] = [];
  let acc = 0;
  for (const h of heights) {
    tops.push(acc);
    acc += h;
  }
  return tops;
}

test('visLinesOf: ceil(length/effective) with no unconditional +1; cap scales with maxChars', () => {
  assert.equal(visLinesOf(10, 40), 1);
  assert.equal(visLinesOf(80, 40), 2);
  assert.equal(visLinesOf(39, 40), 1);
  assert.equal(visLinesOf(40, 40), 1);
  assert.equal(visLinesOf(41, 40), 2);
  assert.equal(visLinesOf(4000, 40), 100); // max(100, ceil(2000/40)+2)=100
  assert.equal(visLinesOf(0, 40), 1); // empty line still occupies one row
  assert.equal(visLinesOf(-5, 40), 1); // unknown length degrades to a single row
  assert.equal(visLinesOf(80, 0), 80); // guard: non-positive budget degrades to 1 column
  // Narrow viewport / high zoom: the cap follows maxChars × wide-column factor
  // (2000 code units × 2 columns for CJK / UTF-16), not a fixed 100 lines.
  assert.equal(visLinesOf(100000, 15, 2000), Math.max(100, Math.ceil(4000 / 15) + 2));
  assert.equal(visLinesOf(100000, 15), Math.max(100, Math.ceil(4000 / 15) + 2));
  assert.equal(visLinesOf(4000, 29, 2000), Math.ceil(4000 / 29));
  assert.equal(visLinesOf(4000, 15, 2000), Math.ceil(4000 / 15));
  assert.equal(visLinesOf(1000, 100, 500), 10);
  // UTF-16 Chinese: 2000 code units × 2 display columns = 4000 columns must
  // fit at high zoom (~29 effective chars) and in narrow windows.
  assert.equal(visLinesOf(2000 * 2, 29, 2000), Math.ceil(4000 / 29));
  assert.equal(visLinesOf(2000 * 2, 20, 2000), Math.ceil(4000 / 20));
});

test('uniform rows degenerate to the old formulas exactly (lineToScroll) / ±1 line (inverse)', () => {
  // Native regime, uniform 18px, empty table (all-estimate) — both models agree.
  for (const total of [2, 100, 1000]) {
    const sp = spacerHeight(total, ROW_H, SPACER_MAX);
    for (const l of [0, 1, 7, Math.floor(total / 2), total - 1]) {
      assert.equal(wrapLineToScroll(l, [], ROW_H, total, CLIENT_H, SPACER_MAX), lineToScroll(l, total, sp, ROW_H, CLIENT_H));
    }
  }
  // Compressed regime, 1e9 rows: px-proportional ratio equals index-proportional.
  const spc = spacerHeight(1e9, ROW_H, SPACER_MAX);
  for (const l of [0, 12345, Math.floor(1e9 / 2), 1e9 - 1]) {
    assert.equal(wrapLineToScroll(l, [], ROW_H, 1e9, CLIENT_H, SPACER_MAX), lineToScroll(l, 1e9, spc, ROW_H, CLIENT_H));
  }
  // Inverse: the wrap model floors into the line whose top band contains the
  // position; the old model rounds — same line except at mid-row half points.
  for (const l of [0, 7, 500]) {
    const y = lineToScroll(l, 1000, spacerHeight(1000, ROW_H, SPACER_MAX), ROW_H, CLIENT_H);
    assert.ok(Math.abs(wrapScrollToLine(y, [], ROW_H, 1000, CLIENT_H, SPACER_MAX) - l) <= 1);
  }
});

test('mixed heights: topOfLine prefix identity and native exact positioning', () => {
  const heights = [18, 36, 18, 180, 54, 18]; // short line between tall wraps
  const tops = buildRowTops(heights);
  for (let i = 0; i < heights.length; i++) assert.equal(topOfLine(i, tops, 18), tops[i]);
  assert.equal(topOfLine(-3, tops, 18), 0);
  assert.equal(topOfLine(2.9, tops, 18), tops[2]); // fractional line floors
  const total = heights.length;
  const sp = wrapSpacerHeight(tops, 18, total, SPACER_MAX);
  assert.equal(sp, tops[total - 1] + heights[total - 1]); // natural height fits
  // DOM-reachable lines top-align exactly; tail lines clamp to maxScroll and
  // stay visible at the viewport bottom (same contract as the uniform model).
  const maxScroll = maxScrollOf(sp, CLIENT_H);
  for (let i = 0; i < total; i++) {
    assert.equal(wrapLineToScroll(i, tops, 18, total, CLIENT_H, SPACER_MAX), Math.min(tops[i], maxScroll));
  }
});

test('mixed heights: scrollToLine ↔ lineToScroll round trip within 1px (native and compressed)', () => {
  const heights = [18, 360, 18, 1800, 54, 90, 18, 540];
  const tops = buildRowTops(heights);
  const total = heights.length;
  for (const cap of [SPACER_MAX, 2000]) {
    // cap=2000 forces the compressed regime (natural 2898 px)
    const maxScroll = maxScrollOf(wrapSpacerHeight(tops, 18, total, cap), CLIENT_H);
    // Only DOM-reachable lines round-trip: tail lines sit at the viewport
    // bottom because scrollTop caps at (spacer - clientH).
    const reachable = tops.filter((t) => t <= maxScroll).length;
    for (let l = 0; l < reachable; l++) {
      const y = wrapLineToScroll(l, tops, 18, total, CLIENT_H, cap);
      const back = wrapScrollToLine(y, tops, 18, total, CLIENT_H, cap);
      const y2 = wrapLineToScroll(back, tops, 18, total, CLIENT_H, cap);
      assert.ok(Math.abs(y2 - y) <= 1, `cap=${cap} line=${l}: y=${y} back=${back} y2=${y2}`);
      assert.ok(Math.abs(back - l) <= 1, `cap=${cap} line=${l}: inverse landed on ${back}`);
    }
  }
});

test('estimate segment: materialized prefix + estRowH extrapolation is consistent', () => {
  const heights = [18, 18, 18, 36, 18, 18, 18, 18, 36, 18]; // 10 scanned lines
  const tops = buildRowTops(heights);
  const est = 36; // average guess for the unseen tail
  const total = 100;
  // top of line 50 = exact prefix top of line 9 + 41 estimated rows
  assert.equal(topOfLine(50, tops, est), tops[9] + 41 * est);
  assert.equal(wrapNaturalHeight(tops, est, total), tops[9] + 91 * est);
  assert.equal(wrapSpacerHeight(tops, est, total, SPACER_MAX), tops[9] + 91 * est);
  // Mapping stays monotone through the materialized→estimated seam...
  let prev = -1;
  for (const l of [0, 5, 9, 10, 11, 50, 99]) {
    const y = wrapLineToScroll(l, tops, est, total, CLIENT_H, SPACER_MAX);
    assert.ok(y > prev, `line ${l} not monotone: ${y} <= ${prev}`);
    prev = y;
  }
  // ...and round-trips within a pixel inside the estimate segment (lines the
  // DOM can still top-align — the tail sits at the viewport bottom).
  const maxScroll = maxScrollOf(wrapSpacerHeight(tops, est, total, SPACER_MAX), CLIENT_H);
  for (const l of [15, 50, 99].filter((l) => topOfLine(l, tops, est) <= maxScroll)) {
    const y = wrapLineToScroll(l, tops, est, total, CLIENT_H, SPACER_MAX);
    const back = wrapScrollToLine(y, tops, est, total, CLIENT_H, SPACER_MAX);
    assert.ok(Math.abs(wrapLineToScroll(back, tops, est, total, CLIENT_H, SPACER_MAX) - y) <= 1);
  }
});

test('degenerate totals: empty file and single line stay safe (wrap layout)', () => {
  const tops = buildRowTops([18, 36]);
  assert.equal(wrapScrollToLine(999, tops, 18, 0, CLIENT_H, SPACER_MAX), 0);
  assert.equal(wrapLineToScroll(0, tops, 18, 0, CLIENT_H, SPACER_MAX), 0);
  assert.equal(wrapSpacerHeight(tops, 18, 0, SPACER_MAX), 18);
  assert.equal(wrapScrollToLine(999, tops, 18, 1, CLIENT_H, SPACER_MAX), 0);
  assert.equal(wrapLineToScroll(0, tops, 18, 1, CLIENT_H, SPACER_MAX), 0);
  assert.equal(wrapLineToScroll(7, tops, 18, 1, CLIENT_H, SPACER_MAX), 0);
  assert.equal(wrapNaturalHeight(tops, 18, 0), 0);
  // NaN guards
  assert.equal(wrapScrollToLine(Number.NaN, tops, 18, 100, CLIENT_H, SPACER_MAX), 0);
  assert.equal(wrapLineToScroll(Number.NaN, tops, 18, 100, CLIENT_H, SPACER_MAX), 0);
  // A non-positive estimate still produces a sane, monotone table.
  assert.equal(topOfLine(5, [], 0), 5); // guarded to 1px per line
});

test('SPACER_MAX cap boundary: below stays native, above compresses and keeps the tail reachable', () => {
  const below = Math.floor(SPACER_MAX / ROW_H); // natural = 58254 × 18 < 2^20
  assert.equal(wrapSpacerHeight([], ROW_H, below, SPACER_MAX), below * ROW_H);
  assert.equal(wrapLineToScroll(7, [], ROW_H, below, CLIENT_H, SPACER_MAX), 7 * ROW_H);
  const above = below + 1; // natural crosses the cap by one row
  assert.equal(wrapSpacerHeight([], ROW_H, above, SPACER_MAX), SPACER_MAX);
  const maxScroll = maxScrollOf(SPACER_MAX, CLIENT_H);
  assert.equal(wrapLineToScroll(above - 1, [], ROW_H, above, CLIENT_H, SPACER_MAX), maxScroll);
  assert.equal(wrapScrollToLine(maxScroll, [], ROW_H, above, CLIENT_H, SPACER_MAX), above - 1);
});

test('zoom: rebuilding rowTops at a scaled unitRowH keeps every line anchored', () => {
  const vis = [1, 2, 1, 10, 3, 1, 2]; // visual lines per line (effective fixed)
  const tops1 = buildRowTops(vis.map((v) => v * 18));
  const tops2 = buildRowTops(vis.map((v) => v * 27)); // 18 → 27 (× 1.5)
  const total = vis.length;
  for (let i = 0; i < total; i++) assert.equal(topOfLine(i, tops2, 27), Math.round(topOfLine(i, tops1, 18) * 1.5));
  // The line under a given scroll position before the zoom is the line the
  // scaled position lands on afterwards (anchor semantics).
  for (let l = 0; l < total; l++) {
    const y1 = wrapLineToScroll(l, tops1, 18, total, CLIENT_H, SPACER_MAX);
    const line1 = wrapScrollToLine(y1, tops1, 18, total, CLIENT_H, SPACER_MAX);
    const y2 = wrapLineToScroll(line1, tops2, 27, total, CLIENT_H, SPACER_MAX);
    const line2 = wrapScrollToLine(y2, tops2, 27, total, CLIENT_H, SPACER_MAX);
    assert.equal(line2, line1, `line ${l}: anchor moved after zoom`);
  }
});

test('seedWrapTops: a sparse batch (materialized 2000, batch at 499999) stays finite, dense and monotone', () => {
  // Table materialized to 2000 lines at a uniform 36 px/line (2 visual lines).
  const EST = 36;
  const tops: number[] = [];
  let acc = 0;
  for (let i = 0; i < 2000; i++) {
    tops.push(acc);
    acc += EST;
  }
  // P0 regression: a batch landing at firstLine=499999 used to seed from
  // rowTops[499998] === undefined → NaN poisons every top below and the gap
  // [2000, 499999) stays a hole of undefined entries.
  const seed = seedWrapTops(tops, 499999, EST);
  assert.ok(Number.isFinite(seed), `seed must be finite (got ${seed})`);
  assert.equal(tops.length, 499999, 'the gap must be backfilled, not left as a hole');
  assert.equal(seed, tops[499998], 'seed = natural top of the line above the batch');
  for (let i = 2000; i < tops.length; i++) {
    if (!Number.isFinite(tops[i])) {
      assert.fail(`tops[${i}] is not finite`);
    }
    assert.ok(tops[i] > tops[i - 1], `tops must stay strictly monotone at ${i}`);
  }
  assert.equal(tops[2000], 2000 * EST, 'gap tops extrapolate from the table tail');
  // Spacer and scroll mapping over the seeded table stay usable.
  const sp = wrapSpacerHeight(tops, EST, 500099, SPACER_MAX);
  assert.ok(Number.isFinite(sp) && sp > 0, `spacer must be finite (got ${sp})`);
  // A follow-up CONTIGUOUS batch (the window after the sparse one) still
  // seeds from the real table and keeps growing monotonically.
  const seed2 = seedWrapTops(tops, 500099, EST);
  assert.ok(Number.isFinite(seed2) && seed2 > seed, `contiguous seed must extend the table (got ${seed2})`);
  assert.equal(seed2, seed + 100 * EST, 'estimated rows advance by est × gap');
});

test('seedWrapTops: dense table and degenerate inputs behave like the plain read', () => {
  const tops = buildRowTops([18, 36, 54, 72]);
  assert.equal(seedWrapTops(tops, 2, 18), tops[1], 'from inside the table reads rowTops[from-1] verbatim');
  assert.equal(seedWrapTops(tops, 0, 18), 0, 'from 0 seeds at the file top');
  assert.equal(seedWrapTops([], 3, 18), 2 * 18, 'empty table is all-estimate: top(i) = (i-1+1) × est');
  assert.equal(seedWrapTops(tops, Number.NaN, 18), 0, 'non-finite from fails closed to 0');
  assert.equal(seedWrapTops(tops, 2, 0), tops[1], 'non-positive estimate still reads the dense table');
});

// ---- fullWrap byte budget + display-byte cap (T9a) ----

test('shouldUseFullWrap: byte budget keeps binary-like files off full DOM wrap', () => {
  assert.equal(shouldUseFullWrap(true, true, 4000, 1024 * 1024), false, '1MB / 4k-line binary must stay virtual');
  assert.equal(shouldUseFullWrap(true, true, 5000, 100 * 1024), true, '100KB / 5k-line text still full-wraps');
  assert.equal(shouldUseFullWrap(true, true, WRAP_FULL_LIMIT, 100 * 1024), true, 'line limit is inclusive');
  assert.equal(shouldUseFullWrap(true, true, WRAP_FULL_LIMIT + 1, 100 * 1024), false, 'over line limit');
  assert.equal(shouldUseFullWrap(true, true, 100, FULLWRAP_MAX_BYTES), true, 'byte limit is inclusive');
  assert.equal(shouldUseFullWrap(true, true, 100, FULLWRAP_MAX_BYTES + 1), false, 'one byte over budget');
  assert.equal(shouldUseFullWrap(false, true, 100, 100), false, 'wordWrap off');
  assert.equal(shouldUseFullWrap(true, false, 100, 100), false, 'scan not done');
  assert.equal(shouldUseFullWrap(true, true, 0, 100), false, 'zero lines');
  assert.equal(shouldUseFullWrap(true, true, 100, Number.NaN), false, 'unknown size fails closed');
  assert.equal(shouldUseFullWrap(true, true, 100, -1), false, 'negative size fails closed');
});

test('displayedLineBytes: giant lines cap at display-column budget; short lines unchanged', () => {
  assert.equal(MAX_DISPLAY_BYTES_DEFAULT, 2000 * 2); // 2 columns per maxLineDisplayChars code unit
  assert.equal(WALK_BYTE_CAP, 8 * 1024 * 1024, 'mirrors host per-line read cap');
  assert.equal(displayedLineBytes(10 * 1024 * 1024), MAX_DISPLAY_BYTES_DEFAULT);
  assert.equal(displayedLineBytes(MAX_DISPLAY_BYTES_DEFAULT + 1), MAX_DISPLAY_BYTES_DEFAULT);
  assert.equal(displayedLineBytes(MAX_DISPLAY_BYTES_DEFAULT), MAX_DISPLAY_BYTES_DEFAULT);
  assert.equal(displayedLineBytes(500), 500, 'short line byte count untouched');
  assert.equal(displayedLineBytes(0), 0);
  assert.equal(displayedLineBytes(-5), 0);
  assert.equal(displayedLineBytes(Number.NaN), 0);
  assert.equal(displayedLineBytes(500, Number.NaN), 500, 'invalid cap falls back to default');
  assert.equal(displayedLineBytes(10 * 1024 * 1024, 0), MAX_DISPLAY_BYTES_DEFAULT);
  assert.equal(maxDisplayBytesFor(2000), MAX_DISPLAY_BYTES_DEFAULT);
  assert.equal(maxDisplayBytesFor(500), 500 * 2);
  assert.equal(maxDisplayBytesFor(Number.NaN), MAX_DISPLAY_BYTES_DEFAULT);
  assert.equal(maxDisplayBytesFor(0), MAX_DISPLAY_BYTES_DEFAULT);
  assert.equal(maxDisplayBytesFor(-10), MAX_DISPLAY_BYTES_DEFAULT);
  assert.equal(maxDisplayBytesFor(10_000_000), WALK_BYTE_CAP, 'huge maxChars clamps to WALK_BYTE_CAP');
  // Encoding-aware caps: single-byte maxChars bytes, UTF-16 2*maxChars bytes,
  // multibyte scaled by the loaded-line bytes/char ratio.
  assert.equal(maxDisplayBytesFor(2000, 'windows-1252'), 2000);
  assert.equal(maxDisplayBytesFor(2000, 'iso-8859-1'), 2000);
  assert.equal(maxDisplayBytesFor(2000, 'ascii'), 2000);
  assert.equal(maxDisplayBytesFor(2000, 'utf16le'), 4000);
  assert.equal(maxDisplayBytesFor(2000, 'utf16be'), 4000);
  assert.equal(maxDisplayBytesFor(2000, 'utf8', 3), 6000);
  assert.equal(maxDisplayBytesFor(15, 'windows-1252'), 15);
  assert.equal(displayedLineBytes(maxDisplayBytesFor(2000, 'windows-1252')), 2000);
  // Typical viewport column budgets are well below the visual-line ceiling:
  const giant = displayedLineBytes(10 * 1024 * 1024);
  assert.equal(visLinesOf(giant, 100), 40); // ceil(4000/100)
  assert.equal(visLinesOf(giant, 69), 58);
  assert.ok(visLinesOf(giant, 69) * 18 < 1800, 'long-line row height drops below 1800px at 69 cols');
  assert.equal(visLinesOf(giant, 40), 100);
  assert.equal(visLinesOf(displayedLineBytes(2000), 40), 50);
  // Narrow viewport: the actual 4000 columns fit (cap ceiling is ceil(4000/20)+2 = 202).
  assert.equal(visLinesOf(giant, 20), Math.ceil(4000 / 20));
  assert.equal(visLinesOf(displayedLineBytes(500), 100), visLinesOf(500, 100));
  assert.equal(visLinesOf(displayedLineBytes(4000), 40), visLinesOf(4000, 40));
});

test('encoding-aware content/display length: terminator excluded, encoding caps', () => {
  assert.equal(encodingFamilyOf('windows-1252'), 'single');
  assert.equal(encodingFamilyOf('iso-8859-1'), 'single');
  assert.equal(encodingFamilyOf('ascii'), 'single');
  assert.equal(encodingFamilyOf('utf16le'), 'utf16');
  assert.equal(encodingFamilyOf('utf16be'), 'utf16');
  assert.equal(encodingFamilyOf('utf8'), 'multibyte');
  assert.equal(encodingFamilyOf('gbk'), 'multibyte');
  assert.equal(newlineBytesOf('windows-1252'), 1);
  assert.equal(newlineBytesOf('utf16le'), 2);
  assert.equal(contentBytesOf(51, 'utf8'), 50);
  assert.equal(contentBytesOf(51, 'utf16le'), 49);
  assert.equal(contentBytesOf(0, 'utf8'), 0);
  assert.equal(contentBytesOf(Number.NaN, 'utf8'), 0);
  // Single-byte: cap maxChars bytes; display length ≈ bytes after terminator.
  assert.equal(displayLengthOfLine(5001, 2000, 'windows-1252'), 2000);
  assert.equal(displayLengthOfLine(801, 2000, 'windows-1252'), 800);
  // UTF-16: content bytes / 2 code units, capped at maxChars units × cols/char.
  assert.equal(displayLengthOfLine(4002, 2000, 'utf16le', 2, 2), 4000);
  assert.equal(displayLengthOfLine(1002, 500, 'utf16le', 2, 1), 500);
  assert.equal(displayLengthOfLine(10002, 2000, 'utf16le', 2, 2), 4000);
  // Multibyte: adaptive bytes/char ratio for unloaded lines, capped at maxChars.
  assert.equal(displayLengthOfLine(6001, 2000, 'utf8', 3, 2), 4000);
  assert.equal(displayLengthOfLine(301, 2000, 'utf8', 3, 2), 200);
  assert.equal(displayLengthOfLine(60001, 2000, 'utf8', 3, 2), 4000);
  assert.equal(displayLengthOfLine(1001, 2000, 'gbk', 2, 2), 1000);
  // No samples: conservative defaults (2 bytes/char, 2 cols/char).
  assert.equal(displayLengthOfLine(1001, 2000, 'utf8'), 1000);
});

test('textColumns: wide CJK glyphs use measured width and tabs expand to stops', () => {
  assert.equal(textColumns('abc'), 3);
  assert.equal(textColumns('中文'), 4);
  assert.equal(textColumns('中a', 1.5), 2.5);
  assert.equal(textColumns('\t'), 4);
  assert.equal(textColumns('ab\t'), 4);
  assert.equal(textColumns(''), 0);
});

test('textColumns: emoji wide ranges, regional indicators, zero-width modifiers and combining marks', () => {
  // Emoji blocks absent from the old table render two columns.
  assert.equal(textColumns('🚀'), 2); // U+1F680 (U+1F680..1F6FF)
  assert.equal(textColumns('🩷'), 2); // U+1FA77 (U+1FA70..1FAFF)
  assert.equal(textColumns('☀'), 1); // U+2600 is text-presentation (narrow)
  assert.equal(textColumns('✓'), 1); // U+2713 text-presentation dingbat
  assert.equal(textColumns('✗'), 1); // U+2717 text-presentation dingbat
  assert.equal(textColumns('✅'), 2); // U+2705 Emoji_Presentation
  assert.equal(textColumns('✨'), 2); // U+2728 Emoji_Presentation
  assert.equal(textColumns('되어'), 4); // Hangul syllables fast-path still wide (2 each)
  // Regional-indicator pairs form one 2-column flag; a lone RI is wide too.
  assert.equal(textColumns('🇨🇳'), 2);
  assert.equal(textColumns('🇨'), 2);
  // Zero-width code points do not consume a column.
  assert.equal(textColumns('e\u0301'), 1); // combining acute
  assert.equal(textColumns('a\ufe0f'), 1); // VS16 on non-wide base
  assert.equal(textColumns('👍🏽'), 2); // skin-tone modifier
  assert.equal(textColumns('👨‍👩‍👧‍👦'), 2); // ZWJ family is one wide cluster
  assert.equal(textColumns('ab\u200dcd'), 4); // ZWJ itself is zero width
  // GBK / Big5 give two display columns for a wide CJK glyph decoded via TextDecoder.
  const gbk = new TextDecoder('gbk').decode(new Uint8Array([0xd6, 0xd0])); // 中
  const big5 = new TextDecoder('big5').decode(new Uint8Array([0xa4, 0xa4])); // 中
  assert.equal(gbk, '中');
  assert.equal(big5, '中');
  assert.equal(textColumns(gbk), 2);
  assert.equal(textColumns(big5), 2);
  // Encoding-aware display length for legacy CJK encodings stays in the 2-col family.
  assert.equal(encodingFamilyOf('gbk'), 'multibyte');
  assert.equal(encodingFamilyOf('big5'), 'multibyte');
  assert.equal(displayLengthOfLine(4001, 2000, 'gbk', 2, 2), 4000);
  assert.equal(displayLengthOfLine(4001, 2000, 'big5', 2, 2), 4000);
});

test('wrapLineCount: greedy word-wrap pre-measure estimate includes break slack', () => {
  assert.equal(wrapLineCount('a'.repeat(40), 40), 1);
  assert.equal(wrapLineCount('a'.repeat(41), 40), 2);
  assert.equal(wrapLineCount('a'.repeat(39) + ' b', 40), 2);
  assert.equal(wrapLineCount('a'.repeat(39) + '  b', 40), 2);
  assert.equal(wrapLineCount('中'.repeat(20), 40, 2), 1);
  assert.equal(wrapLineCount('中'.repeat(21), 40, 2), 2);
  assert.equal(wrapLineCount('e\u0301'.repeat(40), 40), 1); // combining mark zero width
  assert.equal(wrapLineCount('', 40), 1);
});

test('insertIndexOrdered: lower_bound insertion keeps line numbers ascending', () => {
  const lines = [1, 3, 5];
  assert.equal(insertIndexOrdered(lines, 0), 0);
  assert.equal(insertIndexOrdered(lines, 1), 0);
  assert.equal(insertIndexOrdered(lines, 2), 1);
  assert.equal(insertIndexOrdered(lines, 5), 2);
  assert.equal(insertIndexOrdered(lines, 6), 3);
  assert.equal(insertIndexOrdered([], 7), 0);
});

// ---- T10a: nowrap compressed grid same-source render + wrap state machine ----

test('nowrap compressed grid: render top uses scrollToY so lines sit at their scroll position', () => {
  const total = 100000;
  const sp = spacerHeight(total, ROW_H, SPACER_MAX);
  const maxScroll = maxScrollOf(sp, CLIENT_H);
  assert.ok(total * ROW_H > sp, 'fixture must be in the compressed regime');
  for (const target of [50000, 90000, total - 1]) {
    const y = lineToScroll(target, total, sp, ROW_H, CLIENT_H);
    const first = scrollToLine(y, total, sp, ROW_H, CLIENT_H);
    // render(): block translateY(scrollToY(first)) + row (target-first)*rowH
    const renderedTop = lineToScroll(first, total, sp, ROW_H, CLIENT_H) + (target - first) * ROW_H;
    const screenY = renderedTop - y;
    assert.ok(Math.abs(screenY) <= ROW_H, `line ${target} screenY=${screenY} y=${y} first=${first}`);
    assert.ok(Math.abs(first - target) <= 1, `line ${target} first visible ${first}`);
  }
  // The old ratio formula ((first / total) * spacerH) drifted far beyond one
  // row on the same fixture — prove the assertion is not vacuous.
  const target = 50000;
  const y = lineToScroll(target, total, sp, ROW_H, CLIENT_H);
  const oldRenderedTop = (target / total) * sp;
  assert.ok(Math.abs(oldRenderedTop - y) > ROW_H, 'old ratio form must exceed the tolerance');
  assert.ok(maxScroll > 0);
});

test('wrapStateOf/wrapStateChanged: any wrap toggle flips the state machine', () => {
  const nowrap = wrapStateOf(false, 0, false);
  const full = wrapStateOf(true, 0, true);
  const virtual = wrapStateOf(true, 0, false);
  const manual = wrapStateOf(true, 40, false);
  assert.deepEqual(full, { wordWrap: true, wrapLines: 0, fullWrap: true, perLine: false });
  assert.equal(virtual.perLine, true, 'auto virtual wrap is per-line');
  assert.equal(manual.perLine, false, 'manual wrapLines uses uniform rows');
  assert.equal(wrapStateChanged(full, full), false);
  assert.equal(wrapStateChanged(full, nowrap), true, 'leaving fullWrap (wrap off)');
  assert.equal(wrapStateChanged(nowrap, full), true, 'entering fullWrap');
  assert.equal(wrapStateChanged(virtual, nowrap), true, 'leaving virtual per-line wrap');
  assert.equal(wrapStateChanged(virtual, manual), true, 'auto ↔ manual wrapLines');
  assert.equal(wrapStateChanged(full, manual), true, 'fullWrap ↔ manual wrapLines');
  // fullWrap only counts while wordWrap is on.
  assert.equal(wrapStateOf(false, 0, true).fullWrap, false);
  assert.equal(wrapStateChanged(wrapStateOf(false, 0, false), wrapStateOf(false, 0, true)), false);
});

test('unlimited display (maxChars = 0): full column/length branches + slice window mapping', () => {
  // cap=0 formatting branch: no truncation for any encoding family.
  assert.equal(displayLengthOfLine(5001, 0, 'windows-1252'), 5000);
  assert.equal(displayLengthOfLine(4002, 0, 'utf16le', 2, 2), 4000);
  assert.equal(displayLengthOfLine(1002, 0, 'utf16be', 2, 1), 500);
  assert.equal(displayLengthOfLine(6001, 0, 'utf8', 3, 2), 4000);
  assert.equal(displayLengthOfLine(1001, 0, 'gbk', 2, 2), 1000);
  // visLinesOf uncapped branch allocates the full column estimate.
  assert.equal(visLinesOf(1_000_000, 100, 0), 10_000);
  assert.equal(visLinesOf(4_000, 40, 0), 100);
  assert.equal(visLinesOf(0, 40, 0), 1);
  assert.equal(visLinesOf(1e12, 1, 0), 1_500_000, 'pathological line hits the safety cap');
  // Positive caps still truncate (explicit user cap keeps legacy behavior).
  assert.equal(displayLengthOfLine(6001, 2000, 'windows-1252'), 2000);
  assert.equal(visLinesOf(1_000_000, 100, 2000), Math.min(100, Math.max(100, Math.ceil(4000 / 100) + 2)));
  // sliceRangeForVisualBand: margins around the visible band, snap to tail.
  const mid = sliceRangeForVisualBand(1000, 10, 2, 4, 10);
  assert.deepEqual(mid, { start: 190, end: 410 });
  const tail = sliceRangeForVisualBand(1000, 10, 8, 10, 10);
  assert.equal(tail.end, 1000, 'reaching the last visual lines snaps to line end');
  assert.equal(tail.start, 790);
  assert.deepEqual(sliceRangeForVisualBand(0, 10, 0, 1, 10), { start: 0, end: 0 });
  const clamped = sliceRangeForVisualBand(50, 5, 0, 99, 1000);
  assert.deepEqual(clamped, { start: 0, end: 50 });
});

test('pickEvictionLines: longest entries leave first, visible window is never evicted', () => {
  const entries = [
    { line: 0, chars: 100 },
    { line: 1, chars: 50_000 },
    { line: 2, chars: 10 },
    { line: 3, chars: 20_000 },
    { line: 4, chars: 30_000 },
  ];
  // Under limit -> nothing evicted.
  assert.deepEqual(pickEvictionLines(entries, 0, 2, 200_000, 100_000), []);
  // Visible [0,2) protects lines 0-1 even though line 1 is longest.
  const dropped = pickEvictionLines(entries, 0, 2, 60_000, 40_000);
  assert.deepEqual(dropped, [4, 3, 2], 'longest non-visible lines evicted until target');
  // Zero limit disables char eviction safely.
  assert.deepEqual(pickEvictionLines(entries, 0, 2, 0, 0), []);
});
