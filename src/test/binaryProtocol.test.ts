import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offsetWidthFor, reanchorRow, rowOfByte, totalRowsFor } from '../binaryProtocol.js';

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

test('reanchorRow keeps the viewport on the same byte across a bpr hot-switch', () => {
  // The byte the old top row pointed at (row × old bpr) must stay the byte
  // the new top row points at: 16→32 halves the row index, 32→16 doubles it.
  assert.equal(reanchorRow(100, 16, 32, 1000), 50, '16→32: byte 1600 is row 50');
  assert.equal(reanchorRow(50, 32, 16, 1000), 100, '32→16: byte 1600 is row 100');
  assert.equal(reanchorRow(7, 16, 8, 1000), 14, '16→8 doubles');
  assert.equal(reanchorRow(0, 16, 32, 1000), 0, 'top of file stays put');
  // Same bpr (a non-binary config change) is an identity re-anchor.
  assert.equal(reanchorRow(123, 16, 16, 1000), 123);
  // Clamped into the NEW row range: past-EOF bytes land on the last row.
  assert.equal(reanchorRow(999, 16, 32, 10), 9, 'clamps to totalRows - 1');
  assert.equal(reanchorRow(5000, 16, 16, 10), 9);
  // Degenerate grids fail closed to row 0.
  assert.equal(reanchorRow(100, 0, 32, 1000), 0);
  assert.equal(reanchorRow(100, 16, 0, 1000), 0);
  assert.equal(reanchorRow(100, 16, 32, 0), 0, 'empty file has no rows');
  assert.equal(reanchorRow(Number.NaN, 16, 32, 1000), 0);
});
