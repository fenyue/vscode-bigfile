import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  firstMissingRowRun,
  hasGroupGap,
  offsetWidthFor,
  parseBytesPerGroup,
  reanchorRow,
  rowOfByte,
  totalRowsFor,
} from '../binaryProtocol.js';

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

test('parseBytesPerGroup accepts only 1/2/4/8 and fails closed to 1', () => {
  for (const ok of [1, 2, 4, 8]) assert.equal(parseBytesPerGroup(ok), ok);
  for (const bad of [0, 3, 5, 16, -1, '4', null, undefined, Number.NaN, {}]) {
    assert.equal(parseBytesPerGroup(bad), 1, `must fall back to 1 for ${String(bad)}`);
  }
});

test('hasGroupGap marks every group tail except the row last column', () => {
  // Default group 1: a gap after every byte except the last column.
  for (let c = 0; c < 16; c++) assert.equal(hasGroupGap(c, 16, 1), c < 15);
  // Group 2 on 8 columns: gaps after columns 1, 3, 5 (not 7).
  assert.deepEqual(
    Array.from({ length: 8 }, (_, c) => hasGroupGap(c, 8, 2)),
    [false, true, false, true, false, true, false, false],
  );
  // Group 4 on 16 columns: gaps after 3, 7, 11 (not 15).
  assert.deepEqual(
    Array.from({ length: 16 }, (_, c) => hasGroupGap(c, 16, 4)),
    [false, false, false, true, false, false, false, true, false, false, false, true, false, false, false, false],
  );
  // Group 8 on 16 columns: gap only after column 7.
  assert.equal(hasGroupGap(7, 16, 8), true);
  assert.equal(hasGroupGap(15, 16, 8), false);
  // Degenerate group/column inputs never emit a gap.
  assert.equal(hasGroupGap(3, 16, 0), false);
  assert.equal(hasGroupGap(3, 0, 2), false);
});

test('firstMissingRowRun returns the first contiguous uncached run in [lo, hi)', () => {
  const cached = (...rows: number[]) => (r: number) => rows.includes(r);

  // Empty / degenerate window → nothing to request.
  assert.equal(firstMissingRowRun(5, 5, () => false), undefined);
  assert.equal(firstMissingRowRun(7, 3, () => false), undefined);
  assert.equal(firstMissingRowRun(Number.NaN, 10, () => false), undefined);
  assert.equal(firstMissingRowRun(0, Number.POSITIVE_INFINITY, () => false), undefined);

  // Empty cache: whole window is one run.
  assert.deepEqual(firstMissingRowRun(10, 15, () => false), { firstRow: 10, count: 5 });

  // Fully cached: no request at all.
  assert.equal(firstMissingRowRun(0, 4, cached(0, 1, 2, 3)), undefined);

  // One-row scroll: only the newly exposed row is requested (not the window).
  assert.deepEqual(firstMissingRowRun(0, 6, cached(0, 1, 2, 3, 4)), { firstRow: 5, count: 1 });

  // Middle gap: cache has edges, the hole is one contiguous run.
  assert.deepEqual(firstMissingRowRun(0, 10, cached(0, 1, 2, 3, 7, 8, 9)), { firstRow: 4, count: 3 });
  assert.deepEqual(firstMissingRowRun(0, 10, cached(0, 1, 2, 3, 4, 5, 8, 9)), { firstRow: 6, count: 2 });

  // Several disjoint gaps: only the first run is sent now; the reply's
  // re-render asks for the next one.
  assert.deepEqual(
    firstMissingRowRun(0, 12, cached(0, 1, 2, 5, 6, 9, 10, 11)),
    { firstRow: 3, count: 2 },
  );

  // Gap at the window edge + non-zero lo.
  assert.deepEqual(firstMissingRowRun(4, 8, cached(4, 5, 6)), { firstRow: 7, count: 1 });

  // hasRow is only consulted inside [lo, hi) — a cached row outside never hides
  // a missing row inside.
  const calls: number[] = [];
  const first = firstMissingRowRun(2, 4, (r) => {
    calls.push(r);
    return false;
  });
  assert.deepEqual(first, { firstRow: 2, count: 2 });
  assert.deepEqual(calls, [2, 3]);
});
