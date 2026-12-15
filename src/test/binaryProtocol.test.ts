import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offsetWidthFor, rowOfByte, totalRowsFor } from '../binaryProtocol.js';

test('totalRowsFor rounds up and fails closed on degenerate input', () => {
  assert.equal(totalRowsFor(0, 16), 0);
  assert.equal(totalRowsFor(1, 16), 1);
  assert.equal(totalRowsFor(16, 16), 1);
  assert.equal(totalRowsFor(17, 16), 2);
  assert.equal(totalRowsFor(10111, 16), 632);
  assert.equal(totalRowsFor(100, 0), 0, 'no columns → no rows');
  assert.equal(totalRowsFor(-1, 16), 0);
  assert.equal(totalRowsFor(Number.NaN, 16), 0);
});

test('rowOfByte maps offsets onto byte-addressed rows', () => {
  assert.equal(rowOfByte(0, 16), 0);
  assert.equal(rowOfByte(15, 16), 0);
  assert.equal(rowOfByte(16, 16), 1);
  assert.equal(rowOfByte(0x12345, 16), 0x1234);
  assert.equal(rowOfByte(33, 32), 1);
  assert.equal(rowOfByte(-5, 16), 0, 'negative input clamps to row 0');
  assert.equal(rowOfByte(4, 0), 0, 'degenerate bytesPerRow clamps to row 0');
});

test('offsetWidthFor keeps at least 8 hex digits (formatOffset contract)', () => {
  assert.equal(offsetWidthFor(0), 8);
  assert.equal(offsetWidthFor(1), 8);
  assert.equal(offsetWidthFor(0xffffffff), 8);
  assert.equal(offsetWidthFor(0x123456789), 9, 'files beyond 4 GB widen the column');
});
