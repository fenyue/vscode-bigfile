import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  firstMissingRowRun,
  hasGroupGap,
  inflightCoversStart,
  offsetWidthFor,
  parseBytesPerGroup,
  reanchorRow,
  releaseInflightRuns,
  rowOfByte,
  totalRowsFor,
  trackInflightRun,
} from '../binaryProtocol.js';
import type { RowRun } from '../binaryProtocol.js';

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

test('inflight tracking: overlapping start is deduped, concurrent ranges accumulate', () => {
  assert.equal(inflightCoversStart([], { firstRow: 10, count: 5 }), false);
  const runs: RowRun[] = [];
  const first = trackInflightRun(runs, { firstRow: 10, count: 5 });
  assert.deepEqual(first, [{ firstRow: 10, count: 5 }]);
  assert.deepEqual(runs, [], 'input array is never mutated');
  assert.equal(trackInflightRun(first!, { firstRow: 10, count: 5 }), undefined, 'same run deduped');
  assert.equal(trackInflightRun(first!, { firstRow: 12, count: 1 }), undefined, 'start inside range deduped');
  assert.equal(trackInflightRun(first!, { firstRow: 14, count: 1 }), undefined, 'last row inside [10,15)');
  // First row 9 / 15 are outside the half-open range [10,15), so new requests.
  const withLeft = trackInflightRun(first!, { firstRow: 9, count: 1 });
  assert.deepEqual(withLeft, [
    { firstRow: 10, count: 5 },
    { firstRow: 9, count: 1 },
  ]);
  const withRight = trackInflightRun(first!, { firstRow: 15, count: 1 });
  assert.deepEqual(withRight, [
    { firstRow: 10, count: 5 },
    { firstRow: 15, count: 1 },
  ]);
  const withSecond = trackInflightRun(withLeft!, { firstRow: 100, count: 20 });
  assert.deepEqual(withSecond, [
    { firstRow: 10, count: 5 },
    { firstRow: 9, count: 1 },
    { firstRow: 100, count: 20 },
  ]);
  // Degenerate runs are never tracked or covered.
  assert.equal(trackInflightRun(withSecond!, { firstRow: 200, count: 0 }), undefined);
  assert.equal(inflightCoversStart(withSecond!, { firstRow: 200, count: 0 }), false);
  assert.equal(inflightCoversStart(withSecond!, { firstRow: Number.NaN, count: 1 }), false);
});

test('inflight release: only ranges covered by the reply clear; older reply keeps newer request', () => {
  const a: RowRun = { firstRow: 10, count: 5 };
  const b: RowRun = { firstRow: 100, count: 20 };
  const two = [a, b];
  // Reply for A (rows 10..14) releases only A; B stays tracked.
  assert.deepEqual(releaseInflightRuns(two, 10, 5), [b]);
  assert.deepEqual(two, [a, b], 'input array is never mutated');
  // Stale/unrelated reply leaves both tracked.
  assert.deepEqual(releaseInflightRuns(two, 0, 5), two);
  assert.deepEqual(releaseInflightRuns(two, 50, 10), two);
  // Reply for B (clamped/partial count still covers B's start) releases B.
  assert.deepEqual(releaseInflightRuns(two, 100, 1), [a]);
  // Host error path: empty rows still releases the entry at the reply's start.
  assert.deepEqual(releaseInflightRuns(two, 100, 0), [a]);
  assert.deepEqual(releaseInflightRuns(two, 99, 0), two);
  // Non-finite reply coordinates fail closed (keep everything).
  assert.deepEqual(releaseInflightRuns(two, Number.NaN, 5), two);
  assert.deepEqual(releaseInflightRuns([], 0, 5), []);
  // Regression: concurrent A + B, A's old reply must not clear B's dedup slot.
  let inflight = trackInflightRun([], a)!;
  inflight = trackInflightRun(inflight, b)!;
  inflight = releaseInflightRuns(inflight, a.firstRow, a.count);
  assert.deepEqual(inflight, [b]);
  assert.equal(
    trackInflightRun(inflight, b),
    undefined,
    'B is still in flight after A replied — no duplicate reqRows',
  );
  inflight = releaseInflightRuns(inflight, b.firstRow, b.count);
  assert.deepEqual(inflight, []);
  assert.deepEqual(trackInflightRun(inflight, b), [b], 'after B replies it can be requested again');
});
