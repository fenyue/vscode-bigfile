import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  byteOffsetOfRow,
  lineForByteOffset,
  rowOfByte,
  totalRowsFor,
} from '../binaryProtocol.js';
import { loadStrings, webviewStrings } from '../i18n.js';

test('lineForByteOffset binary-searches the largest line start <= offset', () => {
  const offsets = [0, 10, 25, 40, 100];
  assert.equal(lineForByteOffset(offsets, 0), 0);
  assert.equal(lineForByteOffset(offsets, 9), 0);
  assert.equal(lineForByteOffset(offsets, 10), 1);
  assert.equal(lineForByteOffset(offsets, 24), 1);
  assert.equal(lineForByteOffset(offsets, 25), 2);
  assert.equal(lineForByteOffset(offsets, 99), 3);
  assert.equal(lineForByteOffset(offsets, 100), 4);
  assert.equal(lineForByteOffset(offsets, 1e12), 4);
});

test('lineForByteOffset fails closed on empty/before-first/invalid inputs', () => {
  assert.equal(lineForByteOffset([], 5), -1);
  assert.equal(lineForByteOffset([10, 20], 9), -1);
  assert.equal(lineForByteOffset([10, 20], -1), -1);
  assert.equal(lineForByteOffset([10, 20], Number.NaN), -1);
  assert.equal(lineForByteOffset([10, 20], Infinity), -1);
});

test('lineForByteOffset keeps offsets beyond 2^31 exact', () => {
  const big = 3 * 2 ** 30;
  const offsets = [0, big, big + 0x10000000, 5 * 2 ** 30];
  assert.equal(lineForByteOffset(offsets, big - 1), 0);
  assert.equal(lineForByteOffset(offsets, big + 5), 1);
  assert.equal(lineForByteOffset(offsets, 5 * 2 ** 30 + 123), 3);
});

test('rowOfByte ↔ byteOffsetOfRow round-trip and fail closed', () => {
  for (const bpr of [8, 16, 32]) {
    for (const row of [0, 1, 7, 3000, 123456]) {
      assert.equal(byteOffsetOfRow(row, bpr), row * bpr);
      assert.equal(rowOfByte(byteOffsetOfRow(row, bpr), bpr), row);
      assert.equal(rowOfByte(byteOffsetOfRow(row, bpr) + bpr - 1, bpr), row);
    }
  }
  assert.equal(byteOffsetOfRow(-1, 16), 0);
  assert.equal(byteOffsetOfRow(Number.NaN, 16), 0);
  assert.equal(byteOffsetOfRow(3, 0), 0);
  assert.equal(totalRowsFor(0, 16), 0);
});

test('mode-switch i18n labels exist in en and zh for host and webview', () => {
  const en = loadStrings('en');
  const zh = loadStrings('zh-cn');
  assert.equal(en.switchToHex, 'Hex');
  assert.equal(en.switchToText, 'Text');
  assert.ok(zh.switchToHex.length > 0 && zh.switchToText.length > 0);
  for (const s of [en, zh]) {
    assert.ok(s.modeSwitchDirtyTitle.length > 0);
    assert.ok(s.modeSwitchDirtyDetail.length > 0);
    assert.ok(s.modeSwitchSave.length > 0);
    assert.ok(s.modeSwitchDiscard.length > 0);
  }
  for (const lang of ['en', 'zh-cn']) {
    const sub = webviewStrings(loadStrings(lang));
    assert.equal(typeof sub.switchToHex, 'string');
    assert.equal(typeof sub.switchToText, 'string');
    JSON.stringify(sub);
  }
});
