import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lineToScroll, scrollToLine, spacerHeight, maxScrollOf } from '../webview/scrollMath.js';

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
