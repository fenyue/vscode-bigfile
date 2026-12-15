import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { RandomReadFile } from '../chunkReader.js';
import { ChunkReader } from '../chunkReader.js';
import { searchBytes } from '../searcherBytes.js';

// Layout: "AA" + needle + "BB" + "BB" + needle + "CC" → hits at offsets 2 and 10
// (16 bytes total). With chunkBytes 5 the first needle spans a chunk boundary
// (chunk 0 covers bytes 0..4, only the first 3 needle bytes) — the overlap must
// recover it exactly once.
const NEEDLE = Buffer.from([0xde, 0xad, 0xbe, 0xef]);

function makeFixture(): { file: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bigfile-sr-'));
  const file = path.join(dir, 'data.bin');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xaa, 0xaa]), NEEDLE, Buffer.from([0xbb, 0xbb, 0xbb, 0xbb]), NEEDLE, Buffer.from([0xcc, 0xcc])]));
  return { file, dir };
}

/** In-memory reader that counts read (cached LRU path) vs readDirect calls. */
class FakeReader implements RandomReadFile {
  readonly size: number;
  directCalls = 0;
  cachedReadCalls = 0;
  private readonly data: Buffer;

  constructor(data: Buffer) {
    this.data = data;
    this.size = data.length;
  }

  async read(_offset: number, _length: number): Promise<Buffer> {
    this.cachedReadCalls += 1;
    return Buffer.alloc(0);
  }

  async readDirect(offset: number, length: number): Promise<Buffer> {
    this.directCalls += 1;
    const start = Math.max(0, Math.min(offset, this.data.length));
    const end = Math.max(start, Math.min(offset + length, this.data.length));
    return this.data.subarray(start, end);
  }

  close(): void {
    /* nothing to release */
  }
}

test('needle spanning chunk boundaries: both hits found exactly once', async () => {
  const { file, dir } = makeFixture();
  const reader = new ChunkReader(file);
  try {
    const hits: number[] = [];
    const lengths: number[] = [];
    let progressCalls = 0;
    const count = await searchBytes(reader, NEEDLE, {
      onHit: (offset, length) => {
        hits.push(offset);
        lengths.push(length);
      },
      onProgress: () => {
        progressCalls += 1;
      },
    }, { chunkBytes: 5 });
    assert.equal(count, 2);
    assert.deepEqual(hits, [2, 10]);
    assert.deepEqual(lengths, [NEEDLE.length, NEEDLE.length], 'onHit carries the needle length');
    assert.ok(progressCalls >= 1, 'onProgress must fire per chunk');
  } finally {
    reader.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('single chunk (chunkBytes larger than file) still finds every hit', async () => {
  const { file, dir } = makeFixture();
  const reader = new ChunkReader(file);
  try {
    const hits: number[] = [];
    const count = await searchBytes(reader, NEEDLE, { onHit: (o) => hits.push(o) });
    assert.equal(count, 2);
    assert.deepEqual(hits, [2, 10]);
  } finally {
    reader.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('needle at EOF edge', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bigfile-sr2-'));
  const file = path.join(dir, 'tail.bin');
  fs.writeFileSync(file, Buffer.concat([Buffer.alloc(20, 0x11), NEEDLE])); // ends with the needle
  const reader = new ChunkReader(file);
  try {
    const hits: number[] = [];
    await searchBytes(reader, NEEDLE, { onHit: (o) => hits.push(o) }, { chunkBytes: 6 });
    assert.deepEqual(hits, [20]);
  } finally {
    reader.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readDirect path: the scan never touches the LRU (read) and reports totals', async () => {
  const data = Buffer.concat([Buffer.from([0xaa, 0xaa]), NEEDLE, Buffer.from([0xbb, 0xbb, 0xbb, 0xbb]), NEEDLE, Buffer.from([0xcc, 0xcc])]);
  const fake = new FakeReader(data);
  const progressArgs: Array<[number, number]> = [];
  const hits: number[] = [];
  const count = await searchBytes(fake, NEEDLE, {
    onHit: (o) => hits.push(o),
    onProgress: (done, total) => progressArgs.push([done, total]),
  }, { chunkBytes: 6 });
  assert.equal(count, 2);
  assert.deepEqual(hits, [2, 10]);
  assert.ok(fake.directCalls >= 2, `must scan via readDirect (got ${fake.directCalls} calls)`);
  assert.equal(fake.cachedReadCalls, 0, 'read() would pollute the LRU — must never be called');
  const total = data.length;
  assert.deepEqual(
    progressArgs[progressArgs.length - 1],
    [total, total],
    'final onProgress reports (fileSize, fileSize)',
  );
  for (const [, t] of progressArgs) assert.equal(t, total);
});

test('shouldStop halts the scan between chunks', async () => {
  const { file, dir } = makeFixture();
  const reader = new ChunkReader(file);
  try {
    const hits: number[] = [];
    let stop = false;
    const count = await searchBytes(reader, NEEDLE, {
      onHit: (o) => {
        hits.push(o);
        stop = true; // stop right after the first hit
      },
      shouldStop: () => stop,
    }, { chunkBytes: 5 });
    // hit@2 arrives inside chunk #2; chunk #3 onward is skipped → no second hit
    assert.equal(count, 1);
    assert.deepEqual(hits, [2]);
  } finally {
    reader.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no matches → 0 hits, no throw', async () => {
  const { file, dir } = makeFixture();
  const reader = new ChunkReader(file);
  try {
    const count = await searchBytes(reader, Buffer.from([0x01, 0x02]), { onHit: () => assert.fail('no hit expected') });
    assert.equal(count, 0);
  } finally {
    reader.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('empty needle throws', async () => {
  const { file, dir } = makeFixture();
  const reader = new ChunkReader(file);
  try {
    await assert.rejects(
      () => searchBytes(reader, Buffer.alloc(0), { onHit: () => undefined }),
      /empty needle/,
    );
  } finally {
    reader.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
