import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FONT_PX,
  HEX_MIN_UNIT_ROW_H,
  MAX_FONT_PX,
  MIN_FONT_PX,
  WHEEL_THRESHOLD,
  accumulateWheel,
  clampFontPx,
  hexUnitRowHeight,
  nextFontPx,
  normalizeWheelDelta,
  unitRowHeight,
} from '../webview/zoom.js';

test('clampFontPx: invalid values fall back to the default, valid ones round + clamp', () => {
  assert.equal(clampFontPx(Number.NaN), DEFAULT_FONT_PX);
  assert.equal(clampFontPx(0), DEFAULT_FONT_PX);
  assert.equal(clampFontPx(-4), DEFAULT_FONT_PX);
  assert.equal(clampFontPx(4), MIN_FONT_PX);
  assert.equal(clampFontPx(1000), MAX_FONT_PX);
  assert.equal(clampFontPx(13.4), 13);
  assert.equal(clampFontPx(13.6), 14);
  assert.equal(clampFontPx(13), 13);
});

test('nextFontPx: one px per step, clamped at both ends (never wraps around)', () => {
  assert.equal(nextFontPx(13, 1), 14);
  assert.equal(nextFontPx(13, -1), 12);
  assert.equal(nextFontPx(MAX_FONT_PX, 1), MAX_FONT_PX);
  assert.equal(nextFontPx(MIN_FONT_PX, -1), MIN_FONT_PX);
  assert.equal(nextFontPx(Number.NaN, 1), DEFAULT_FONT_PX + 1);
});

test('unitRowHeight keeps the 18 px grid at the 13 px baseline', () => {
  assert.equal(unitRowHeight(13), 18);
  assert.equal(unitRowHeight(26), 36);
  assert.equal(unitRowHeight(8), Math.round((8 * 18) / 13)); // 11
  assert.equal(unitRowHeight(40), Math.round((40 * 18) / 13)); // 55
  assert.ok(unitRowHeight(1) >= 10, 'an out-of-range font size never collapses the row');
});

test('normalizeWheelDelta honors all three DeltaModes', () => {
  assert.equal(normalizeWheelDelta(-120, 0, 18, 800), -120);
  assert.equal(normalizeWheelDelta(-3, 1, 18, 800), -54);
  assert.equal(normalizeWheelDelta(1, 2, 18, 800), 800);
  assert.equal(normalizeWheelDelta(Number.NaN, 0, 18, 800), 0);
  // degenerate metrics must not produce 0 for a line/page delta
  assert.equal(normalizeWheelDelta(-1, 1, 0, 800), -18);
  assert.equal(normalizeWheelDelta(-1, 2, 18, 0), -1);
});

test('accumulateWheel: below the threshold it only carries the remainder', () => {
  const a = accumulateWheel(0, -(WHEEL_THRESHOLD - 1));
  assert.equal(a.step, 0);
  assert.equal(a.accum, WHEEL_THRESHOLD - 1);
  const b = accumulateWheel(a.accum, 1); // back towards zero, still no step
  assert.equal(b.step, 0);
  assert.equal(b.accum, WHEEL_THRESHOLD - 2);
});

test('accumulateWheel: wheel-up (negative deltaY) steps +1 and resets the accumulator', () => {
  let acc = 0;
  let step: -1 | 0 | 1 = 0;
  for (let i = 0; i < 4 && step === 0; i++) {
    const r = accumulateWheel(acc, -20); // half a threshold per notch
    acc = r.accum;
    step = r.step;
  }
  assert.equal(step, 1, 'two 20 px notches reach the threshold and zoom in');
  assert.equal(acc, 0, 'a step resets the accumulator');

  const big = accumulateWheel(0, -120);
  assert.equal(big.step, 1);
  assert.equal(big.accum, 0);
});

test('accumulateWheel: wheel-down (positive deltaY) steps -1, custom threshold honored', () => {
  assert.equal(accumulateWheel(0, 120).step, -1);
  const r1 = accumulateWheel(0, 25, 20);
  assert.equal(r1.step, -1);
  assert.equal(r1.accum, 0);
  const r2 = accumulateWheel(0, 10, 20);
  assert.equal(r2.step, 0);
  assert.equal(r2.accum, -10);
  const r3 = accumulateWheel(r2.accum, 10, 20);
  assert.equal(r3.step, -1);
  assert.equal(accumulateWheel(Number.NaN, Number.NaN).step, 0);
});

test('hexUnitRowHeight: 20/12 grid independent of the text 18/10 grid', () => {
  assert.equal(hexUnitRowHeight(DEFAULT_FONT_PX), 20, '20 px at the 13 px baseline');
  assert.equal(hexUnitRowHeight(8), HEX_MIN_UNIT_ROW_H, 'smallest legal font clamps at 12 px');
  assert.equal(hexUnitRowHeight(26), 40, 'scales linearly with the font');
  // same font size must never produce the text row height — the two layouts
  // must stay decoupled (binary/text zoom constants are separate systems)
  assert.notEqual(hexUnitRowHeight(13), unitRowHeight(13));
  assert.equal(hexUnitRowHeight(Number.NaN), 20, 'invalid input falls back to the baseline');
});
