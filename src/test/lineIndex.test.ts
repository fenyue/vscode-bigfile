import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ChunkReader, RandomReadFile } from '../chunkReader.js';
import {
  LineIndexer,
  detectEncoding,
  bomLengthFor,
  estimateLineForOffsetAdaptive,
  offsetOfLineFromAdaptiveSamples,
  offsetOfLineFromSamples,
  estimateLineForOffset,
} from '../lineIndex.js';
import type { TextEncoding } from '../protocol.js';
import { decodeTextRaw } from '../encoding.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function tmpFile(data: Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bigfile-li-'));
  const f = path.join(dir, 'data.txt');
  fs.writeFileSync(f, data);
  return f;
}

async function makeIndex(content: Buffer, opts?: { sampleEvery?: number; encoding?: TextEncoding; bomLength?: number }): Promise<{ indexer: LineIndexer; reader: ChunkReader; file: string }> {
  const file = tmpFile(content);
  const reader = new ChunkReader(file);
  const encoding = opts?.encoding ?? 'utf8';
  const utf16 = encoding === 'utf16le' || encoding === 'utf16be';
  const indexer = new LineIndexer(reader, encoding, {
    sampleEvery: opts?.sampleEvery ?? 1024,
    bomLength: opts?.bomLength ?? (utf16 ? 2 : 0),
  });
  await indexer.startScan();
  return { indexer, reader, file };
}

/** Virtual file for offsets beyond 2^31 and delayed scans (no disk needed). */
class MockReader implements RandomReadFile {
  constructor(
    readonly size: number,
    private readonly segments: { offset: number; data: Buffer }[] = [],
    private readonly delayMs = 0,
  ) {}
  async read(offset: number, length: number): Promise<Buffer> {
    if (this.delayMs > 0) await sleep(this.delayMs);
    return this.slice(offset, length);
  }
  async readDirect(offset: number, length: number): Promise<Buffer> {
    return this.read(offset, length);
  }
  close(): void {}
  private slice(offset: number, length: number): Buffer {
    const start = Math.max(0, offset);
    const end = Math.min(start + Math.max(0, length), this.size);
    const out = Buffer.alloc(Math.max(0, end - start));
    for (const seg of this.segments) {
      const from = Math.max(seg.offset, start);
      const to = Math.min(seg.offset + seg.data.length, end);
      if (from < to) seg.data.copy(out, from - start, from - seg.offset, to - seg.offset);
    }
    return out;
  }
}

test('detectEncoding: BOM matrix', () => {
  assert.equal(detectEncoding(Buffer.from([0xef, 0xbb, 0xbf, 0x61])), 'utf8');
  assert.equal(detectEncoding(Buffer.from([0xff, 0xfe, 0x61, 0x00])), 'utf16le');
  assert.equal(detectEncoding(Buffer.from([0xfe, 0xff, 0x00, 0x61])), 'utf16be');
  assert.equal(detectEncoding(Buffer.from('plain text')), 'utf8');
  assert.equal(detectEncoding(Buffer.alloc(0)), 'utf8');
  assert.equal(bomLengthFor(Buffer.from([0xef, 0xbb, 0xbf, 0x61]), 'utf8'), 3);
  assert.equal(bomLengthFor(Buffer.from([0xff, 0xfe]), 'utf16le'), 2);
  assert.equal(bomLengthFor(Buffer.from('abc'), 'utf8'), 0);
});

test('sampling boundary matrix: sampleEvery-1 / sampleEvery / sampleEvery+1 lines, with and without trailing newline', async () => {
  const e = 4;
  for (const n of [e - 1, e, e + 1]) {
    for (const trailing of [true, false]) {
      const names = Array.from({ length: n }, (_, i) => `line-${i}`);
      const content = Buffer.from(names.join('\n') + (trailing && n > 0 ? '\n' : ''));
      const { indexer, reader, file } = await makeIndex(content, { sampleEvery: e });
      try {
        assert.equal(indexer.totalLines, n, `n=${n} trailing=${trailing}`);
        const res = await indexer.getLines(0, n + 5);
        assert.deepEqual(res.lines, names, `n=${n} trailing=${trailing}`);
        // exact byte offsets of sampled lines
        let acc = 0;
        const expOffsets: number[] = [];
        for (const nm of names) {
          expOffsets.push(acc);
          acc += Buffer.byteLength(nm, 'utf8') + 1;
        }
        for (let k = 0; k < n; k += e) {
          assert.equal(indexer.offsetOfLine(k), expOffsets[k], `offsetOfLine(${k}) n=${n}`);
        }
        // mid-range fetch crossing a sample boundary
        if (n >= 5) {
          const mid = await indexer.getLines(e - 1, 2);
          assert.deepEqual(mid.lines, names.slice(e - 1, e + 1));
          assert.equal(mid.offsets[0], expOffsets[e - 1]);
        }
      } finally {
        reader.close();
        fs.rmSync(path.dirname(file), { recursive: true, force: true });
      }
    }
  }
});

test('offsetOfLineFromSamples: exact samples, interpolation, extrapolation and scanDone tail', () => {
  const samples = [0, 100, 200];
  assert.equal(offsetOfLineFromSamples(samples, 10, 0, 500), 0);
  assert.equal(offsetOfLineFromSamples(samples, 10, -5, 500), 0);
  assert.equal(offsetOfLineFromSamples(samples, 10, 10, 500), 100);
  assert.equal(offsetOfLineFromSamples(samples, 10, 20, 500), 200);
  assert.equal(offsetOfLineFromSamples(samples, 10, 5, 500), 50);
  assert.equal(offsetOfLineFromSamples(samples, 10, 15, 500), 150);
  // Scanning beyond the last sample extrapolates from the last interval.
  assert.equal(offsetOfLineFromSamples(samples, 10, 25, 500, true), 250);
  assert.equal(offsetOfLineFromSamples(samples, 10, 35, 500, true), 350);
  // Legacy scanDone tail interpolates toward endOffset.
  assert.equal(offsetOfLineFromSamples(samples, 10, 30, 500, false), 500);
  assert.equal(offsetOfLineFromSamples([], 10, 5, 500), 0);
});

test('estimateLineForOffset: interpolates, extrapolates, clamps and falls back to file size', () => {
  const samples = [0, 100, 200];
  assert.equal(estimateLineForOffset(samples, 10, 0, 100, 1000), 0);
  assert.equal(estimateLineForOffset(samples, 10, 50, 100, 1000), 5);
  assert.equal(estimateLineForOffset(samples, 10, 100, 100, 1000), 10);
  assert.equal(estimateLineForOffset(samples, 10, 150, 100, 1000), 15);
  // Offset beyond the last sample: extrapolate using its interval, clamp to totalLines-1.
  assert.equal(estimateLineForOffset(samples, 10, 250, 100, 1000), 25);
  assert.equal(estimateLineForOffset(samples, 10, 250, 20, 1000), 19);
  // Fewer than two samples: proportional to file size.
  assert.equal(estimateLineForOffset([0], 10, 500, 100, 1000), 50);
  assert.equal(estimateLineForOffset([0], 10, 750, 100, 1000), 75);
  assert.equal(estimateLineForOffset([0], 10, 500, 100, 0), 0);
  // Invalid inputs never throw.
  assert.equal(estimateLineForOffset([], 0, Number.NaN, 0, 0), 0);
});

test('estimateLineForOffset: <2 samples extrapolates from the scanned prefix instead of a fake total', () => {
  const fakeTotal = 10_000_000; // ceil(size/100) style synthetic line count
  const estimateWithPrefix = estimateLineForOffset as unknown as (
    samples: ArrayLike<number>,
    sampleEvery: number,
    offset: number,
    totalLines: number,
    fileSize?: number,
    scannedBytes?: number,
    completedLines?: number,
  ) => number;
  // 5 lines completed in the 250-byte scanned prefix; offset 500 is ~10 lines.
  assert.equal(estimateWithPrefix([0], 10, 500, fakeTotal, 1000, 250, 5), 10);
  // No completed prefix evidence yet: conservative line 0 (never millions).
  assert.equal(estimateWithPrefix([0], 10, 500, fakeTotal, 1000, 0, 0), 0);
  assert.equal(estimateWithPrefix([0], 10, 500, fakeTotal, 1000, 250, 0), 0);
  // Legacy callers without prefix args keep the file-size fallback.
  assert.equal(estimateWithPrefix([0], 10, 500, 100, 1000), 50);
});

test('LineIndexer: in-scan estimates use the scanned prefix and lineOffsetInfo flags estimates', async () => {
  const mock = new MockReader(10_000, [{ offset: 0, data: Buffer.from('a\nb\n') }], 25);
  const indexer = new LineIndexer(mock, 'utf8', { sampleEvery: 4 });
  const infoIndexer = indexer as unknown as {
    lineOffsetInfo(line: number): Promise<{ offset: number; exact: boolean } | undefined>;
  };
  const done = indexer.startScan();
  assert.equal(indexer.scanDone, false);
  // offset == dataStart is line 0's exact start even before any chunk lands.
  assert.equal(indexer.isOffsetScanned(0), true, 'dataStart boundary is already scanned');
  assert.equal(indexer.isOffsetScanned(1), false, 'past the scanned prefix is not scanned');
  // No completed lines in the scanned prefix: conservative line 0, not 50
  // derived from the synthetic ceil(size/100) total.
  assert.equal(indexer.estimateLineAtOffset(5000), 0);
  const est = await infoIndexer.lineOffsetInfo(50);
  assert.ok(est, 'unscanned line still returns an estimate');
  assert.equal(est.exact, false, 'unscanned line must be labelled as an estimate');
  assert.equal(est.offset, indexer.offsetOfLine(50));
  assert.deepEqual(await infoIndexer.lineOffsetInfo(0), { offset: 0, exact: true });
  await done;
  const exact = await infoIndexer.lineOffsetInfo(2);
  assert.ok(exact);
  assert.equal(exact.exact, true, 'scanned line becomes exact after scanDone');
});

test('LineIndexer: exact lineOffsetAt, offset scan prefix and in-scan estimate', async () => {
  const names = Array.from({ length: 200 }, (_, i) => `line-${String(i).padStart(3, '0')}`);
  const content = Buffer.from(names.join('\n') + '\n');
  const starts: number[] = [];
  let acc = 0;
  for (const nm of names) {
    starts.push(acc);
    acc += Buffer.byteLength(nm, 'utf8') + 1;
  }
  const { indexer, reader, file } = await makeIndex(content, { sampleEvery: 8 });
  try {
    assert.equal(indexer.scanDone, true);
    assert.equal(indexer.isOffsetScanned(0), true);
    assert.equal(indexer.isOffsetScanned(content.length + 100), true);
    for (let line = 0; line < names.length; line += 17) {
      assert.equal(await indexer.lineOffsetAt(line), starts[line], `lineOffsetAt(${line})`);
    }
    assert.equal(await indexer.lineOffsetAt(199), starts[199]);
    // estimateLineAtOffset returns the containing line for uniform lines.
    const uniform = Buffer.from(Array.from({ length: 100 }, () => 'abcdefghij').join('\n') + '\n');
    const uni = await makeIndex(uniform, { sampleEvery: 8 });
    try {
      for (const line of [0, 1, 7, 8, 37, 99]) {
        const offset = line * 11;
        assert.equal(uni.indexer.estimateLineAtOffset(offset), line, `uniform estimate line ${line}`);
      }
    } finally {
      uni.reader.close();
      fs.rmSync(path.dirname(uni.file), { recursive: true, force: true });
    }
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('no trailing newline: last line still counted and fetchable', async () => {
  const { indexer, reader, file } = await makeIndex(Buffer.from('a\nb\nc'));
  try {
    assert.equal(indexer.totalLines, 3);
    const last = await indexer.getLines(2, 1);
    assert.deepEqual(last.lines, ['c']);
    assert.equal(last.offsets[0], 4);
    assert.equal(last.totals[0], 1);
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('single giant line (1 MB, no newline) is one line', async () => {
  const { indexer, reader, file } = await makeIndex(Buffer.alloc(1024 * 1024, 0x78));
  try {
    assert.equal(indexer.totalLines, 1);
    const res = await indexer.getLines(0, 1);
    assert.equal(res.lines[0].length, 1024 * 1024);
    // capped fetch: text clipped to maxChars, total unknown (-1) because the
    // line (1 MB) exceeds the per-line fetch cap (maxChars*4+64 = 128 B)
    const capped = await indexer.getLines(0, 1, 16);
    assert.equal(capped.lines[0].length, 16);
    assert.equal(capped.totals[0], -1);
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('lone \\r and mixed CRLF/CR/LF all count as line terminators', async () => {
  const { indexer, reader, file } = await makeIndex(Buffer.from('a\r\nb\rc\nd\r\n'));
  try {
    assert.equal(indexer.totalLines, 4);
    const res = await indexer.getLines(0, 10);
    assert.deepEqual(res.lines, ['a', 'b', 'c', 'd']);
    // CRLF is ONE terminator: line 1 starts at 3, line 2 at 5
    assert.deepEqual(res.offsets, [0, 3, 5, 7]);
    const span = await indexer.lineSpan(0);
    assert.deepEqual(span, { offset: 0, contentBytes: 1, terminatorBytes: 2 });
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('UTF-16LE with BOM: newlines found at 0A 00', async () => {
  const text = 'one\ntwo\nthree';
  const content = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  const { indexer, reader, file } = await makeIndex(content, { encoding: 'utf16le', sampleEvery: 2 });
  try {
    assert.equal(indexer.totalLines, 3);
    const res = await indexer.getLines(0, 10);
    assert.deepEqual(res.lines, ['one', 'two', 'three']);
    assert.equal(res.offsets[0], 2); // after BOM
    assert.equal(res.offsets[1], 2 + 4 * 2);
    const span = await indexer.lineSpan(1);
    assert.deepEqual(span, { offset: 10, contentBytes: 6, terminatorBytes: 2 });
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('UTF-16BE with BOM: newlines found at 00 0A, CRLF handled', async () => {
  const le = Buffer.from('alpha\r\nbeta\ngamma', 'utf16le');
  for (let i = 0; i + 1 < le.length; i += 2) {
    const b = le[i];
    le[i] = le[i + 1];
    le[i + 1] = b;
  }
  const content = Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
  const { indexer, reader, file } = await makeIndex(content, { encoding: 'utf16be', sampleEvery: 1 });
  try {
    assert.equal(indexer.totalLines, 3);
    const res = await indexer.getLines(0, 10);
    assert.deepEqual(res.lines, ['alpha', 'beta', 'gamma']);
    assert.equal(indexer.offsetOfLine(1), 2 + 5 * 2 + 4); // BOM + alpha + CRLF
    const span = await indexer.lineSpan(0);
    assert.deepEqual(span, { offset: 2, contentBytes: 10, terminatorBytes: 4 });
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('totalLines estimate while scanning switches to exact on completion', async () => {
  const mock = new MockReader(10_000, [{ offset: 0, data: Buffer.from('a\nb\n') }], 25);
  const indexer = new LineIndexer(mock, 'utf8', { sampleEvery: 4 });
  const done = indexer.startScan();
  // synchronous peek before the delayed first read completes
  assert.equal(indexer.scanDone, false);
  assert.equal(indexer.totalLines, 100, 'estimate = max(seen, ceil(size/100))');
  await done;
  assert.equal(indexer.scanDone, true);
  // 'a', 'b', plus the zero-filled tail (9996 NUL bytes) as one giant third line
  assert.equal(indexer.totalLines, 3);
});

test('offsets beyond 2^31 never truncate (mock reader, sampleEvery=1)', async () => {
  const base = 2 ** 31 + 100;
  const seg = Buffer.from('L1\nL2\nL3'); // no trailing newline → 3 lines
  const mock = new MockReader(base + seg.length + 500, [{ offset: base, data: seg }]);
  const indexer = new LineIndexer(mock, 'utf8', { sampleEvery: 1 });
  await indexer.startScan();
  assert.equal(indexer.totalLines, 3);
  assert.ok(indexer.offsetOfLine(1) > 2 ** 31, `got ${indexer.offsetOfLine(1)}`);
  assert.equal(indexer.offsetOfLine(1), base + 3); // exact: 'L1\n' is 3 bytes
  assert.equal(indexer.offsetOfLine(2), base + 6);

  const res = await indexer.getLines(1, 1);
  assert.deepEqual(res.lines, ['L2']);
  assert.equal(res.offsets[0], base + 3);

  const at = await indexer.getLinesAtOffset(base + 3, 1);
  assert.equal(at.firstLine, 1);
  assert.deepEqual(at.lines, ['L2']);

  // final line runs to EOF: 'L3' + the zero-filled tail
  const span = await indexer.lineSpan(2);
  assert.deepEqual(span, { offset: base + 6, contentBytes: mock.size - (base + 6), terminatorBytes: 0 });

  // getLinesAtOffset on an offset inside the first line resolves line 0
  const at0 = await indexer.getLinesAtOffset(base + 1, 1);
  assert.equal(at0.firstLine, 0);
});

test('empty file and BOM-only file have zero lines', async () => {
  const { indexer, reader, file } = await makeIndex(Buffer.alloc(0));
  try {
    assert.equal(indexer.totalLines, 0);
    assert.deepEqual((await indexer.getLines(0, 5)).lines, []);
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
  const { indexer: i2, reader: r2, file: f2 } = await makeIndex(Buffer.from([0xef, 0xbb, 0xbf]), { bomLength: 3 });
  try {
    assert.equal(i2.totalLines, 0);
  } finally {
    r2.close();
    fs.rmSync(path.dirname(f2), { recursive: true, force: true });
  }
});

test('GBK file: 0x0A terminators and GBK-decoded line text', async () => {
  const gbk = Buffer.concat([
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), // 中文
    Buffer.from([0x0a]),
    Buffer.from([0xc4, 0xe3, 0xba, 0xc3]), // 你好
    Buffer.from([0x0a]),
  ]);
  const { indexer, reader, file } = await makeIndex(gbk, { encoding: 'gbk' });
  try {
    assert.equal(indexer.totalLines, 2);
    const res = await indexer.getLines(0, 5);
    assert.deepEqual(res.lines, ['中文', '你好']);
    assert.deepEqual(res.offsets, [0, 5]);
    const span = await indexer.lineSpan(1);
    assert.deepEqual(span, { offset: 5, contentBytes: 4, terminatorBytes: 1 });
    assert.equal(decodeTextRaw(gbk.subarray(5, 9), 'gbk'), '你好');
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('bomLengthFor: any BOM is skipped regardless of the selected encoding', () => {
  const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf, 0x61]);
  const leBom = Buffer.from([0xff, 0xfe, 0x61, 0x00]);
  const beBom = Buffer.from([0xfe, 0xff, 0x00, 0x61]);
  for (const enc of ['utf8', 'utf16le', 'utf16be', 'gbk', 'windows-1252'] as const) {
    assert.equal(bomLengthFor(utf8Bom, enc), 3, `utf-8 BOM / ${enc}`);
    assert.equal(bomLengthFor(leBom, enc), 2, `FF FE BOM / ${enc}`);
    assert.equal(bomLengthFor(beBom, enc), 2, `FE FF BOM / ${enc}`);
    assert.equal(bomLengthFor(Buffer.from('abc'), enc), 0, `no BOM / ${enc}`);
  }
});

test('updateEncoding: in place only when the newline width is unchanged', async () => {
  const { indexer, reader, file } = await makeIndex(Buffer.from('a\nb\nc\n'));
  try {
    assert.equal(indexer.updateEncoding('windows-1252'), true);
    assert.equal(indexer.encoding, 'windows-1252');
    assert.equal(indexer.updateEncoding('gbk'), true);
    assert.equal(indexer.encoding, 'gbk');
    assert.equal(indexer.updateEncoding('utf16le'), false, '1→2 must be refused');
    assert.equal(indexer.encoding, 'gbk', 'a refused swap keeps the old encoding');
    assert.equal(indexer.updateEncoding('utf16be'), false);
    const res = await indexer.getLines(0, 3);
    assert.deepEqual(res.lines, ['a', 'b', 'c']);
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('updateEncoding: only the same terminator byte grid is accepted', async () => {
  const content = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('one\ntwo', 'utf16le')]);
  const { indexer, reader, file } = await makeIndex(content, { encoding: 'utf16le' });
  try {
    assert.equal(indexer.totalLines, 2);
    assert.equal(indexer.updateEncoding('utf16le'), true, 'same endianness keeps the 0A 00 grid');
    assert.equal(indexer.updateEncoding('utf16be'), false, 'LE→BE moves the grid to 00 0A');
    assert.equal(indexer.encoding, 'utf16le', 'a refused swap keeps the old encoding');
    assert.equal(indexer.updateEncoding('utf8'), false);
    assert.equal(indexer.encoding, 'utf16le');
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('maxLineBytes tracks the longest line across LF / CRLF / lone CR', async () => {
  const { indexer, reader, file } = await makeIndex(Buffer.from('a\r\nbb\rccc\ndddd\n'));
  try {
    assert.equal(indexer.totalLines, 4);
    assert.equal(indexer.maxLineBytes, 4, 'dddd is the longest content line');
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('maxLineBytes counts UTF-16 content bytes (2 per code unit)', async () => {
  const content = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ab\ncdef\n', 'utf16le')]);
  const { indexer, reader, file } = await makeIndex(content, { encoding: 'utf16le' });
  try {
    assert.equal(indexer.totalLines, 2);
    assert.equal(indexer.maxLineBytes, 8, 'cdef is four UTF-16 code units');
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

class CountingReader implements RandomReadFile {
  reads = 0;
  bytes = 0;
  constructor(private readonly inner: RandomReadFile) {}
  get size(): number {
    return this.inner.size;
  }
  async read(offset: number, length: number): Promise<Buffer> {
    this.reads++;
    const buf = await this.inner.read(offset, length);
    this.bytes += buf.length;
    return buf;
  }
  async readDirect(offset: number, length: number): Promise<Buffer> {
    return this.inner.readDirect(offset, length);
  }
  close(): void {
    this.inner.close();
  }
}

test('span cache: repeated getLines on a giant single line does not re-walk the file', async () => {
  const size = 4 * 1024 * 1024; // 4MB with no newline
  const inner = new MockReader(size, [{ offset: 0, data: Buffer.alloc(size, 0x78) }]);
  const reader = new CountingReader(inner);
  const indexer = new LineIndexer(reader, 'utf8', { sampleEvery: 1024 });
  await indexer.startScan();
  assert.equal(indexer.totalLines, 1);

  reader.reads = 0;
  reader.bytes = 0;
  const first = await indexer.getLines(0, 1, 2000);
  assert.equal(first.lines[0].length, 2000);
  assert.equal(first.totals[0], -1);
  assert.equal(first.offsets[0], 0);
  assert.ok(reader.bytes >= size, `first fetch walks the whole line (read ${reader.bytes} bytes)`);

  reader.reads = 0;
  reader.bytes = 0;
  const second = await indexer.getLines(0, 1, 2000);
  assert.equal(second.lines[0], first.lines[0]);
  assert.equal(second.totals[0], first.totals[0]);
  assert.equal(second.offsets[0], 0);
  assert.equal(reader.reads, 1, 'cache hit: only the pushed line content is read');
  assert.ok(reader.bytes <= 2000 * 4 + 64, `second fetch must not re-walk (read ${reader.bytes} bytes)`);
});

test('span cache: repeated and mid-bracket fetches stay exact across samples', async () => {
  const names = Array.from({ length: 3000 }, (_, i) => `row-${i}`);
  const content = Buffer.from(names.join('\n') + '\n');
  const { indexer, reader, file } = await makeIndex(content, { sampleEvery: 1024 });
  try {
    assert.equal(indexer.totalLines, 3000);
    const a = await indexer.getLines(0, 60, 2000);
    const b = await indexer.getLines(0, 60, 2000);
    assert.deepEqual(b, a, 'cached repeat returns identical batch');
    const mid = await indexer.getLines(500, 60, 2000);
    assert.deepEqual(mid.lines, names.slice(500, 560));
    const mid2 = await indexer.getLines(500, 60, 2000);
    assert.deepEqual(mid2, mid, 'cached mid-bracket repeat identical');
    const at = await indexer.getLinesAtOffset(content.indexOf('\n') + 1, 3);
    assert.equal(at.firstLine, 1);
    assert.deepEqual(at.lines, names.slice(1, 4));
    const span = await indexer.lineSpan(2);
    assert.deepEqual(span, { offset: Buffer.byteLength(`${names[0]}\n${names[1]}\n`), contentBytes: 5, terminatorBytes: 1 });
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('scan: CRLF spanning the 8MB chunk boundary stays one terminator', async () => {
  const chunk = 8 * 1024 * 1024;
  const buf = Buffer.alloc(chunk + 2, 0x61); // 'a' fill
  buf[chunk - 1] = 0x0d; // \r = last byte of chunk 0
  buf[chunk] = 0x0a; // \n = first byte of chunk 1
  buf[chunk + 1] = 0x62; // 'b'
  const inner = new MockReader(buf.length, [{ offset: 0, data: buf }]);
  const reader = new CountingReader(inner);
  const indexer = new LineIndexer(reader, 'utf8', { sampleEvery: 1 });
  await indexer.startScan();
  assert.equal(indexer.totalLines, 2);
  assert.equal(indexer.offsetOfLine(1), chunk + 1);
  const res = await indexer.getLines(1, 1);
  assert.deepEqual(res.lines, ['b']);
  const span = await indexer.lineSpan(0);
  assert.deepEqual(span, { offset: 0, contentBytes: chunk - 1, terminatorBytes: 2 });
});

test('spansFrom: lone \\r at the 256KB WALK_CHUNK boundary is a one-byte terminator', async () => {
  const chunk = 256 * 1024;
  const buf = Buffer.alloc(chunk + 1, 0x61); // 'a' fill
  buf[chunk - 1] = 0x0d; // \r at the last byte of the walk chunk
  buf[chunk] = 0x62; // 'b' (not \n → lone CR)
  const { indexer, reader, file } = await makeIndex(buf);
  try {
    assert.equal(indexer.totalLines, 2);
    assert.deepEqual(await indexer.lineSpan(0), {
      offset: 0,
      contentBytes: chunk - 1,
      terminatorBytes: 1,
    });
    assert.deepEqual(await indexer.lineSpan(1), {
      offset: chunk,
      contentBytes: 1,
      terminatorBytes: 0,
    });
    const res = await indexer.getLines(0, 5, 16);
    assert.equal(res.firstLine, 0);
    assert.equal(res.lines.length, 2);
    assert.equal(res.lines[0].length, 16);
    assert.equal(res.lines[1], 'b');
    assert.deepEqual(res.offsets, [0, chunk]);
    assert.equal(res.totals[1], 1);
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('spansFrom: lone \\r at EOF and no-newline EOF terminate exactly at file end', async () => {
  const cr = await makeIndex(Buffer.from('ab\r'));
  try {
    assert.equal(cr.indexer.totalLines, 1);
    assert.deepEqual(await cr.indexer.getLines(0, 5), {
      firstLine: 0,
      lines: ['ab'],
      totals: [2],
      offsets: [0],
    });
    assert.deepEqual(await cr.indexer.lineSpan(0), { offset: 0, contentBytes: 2, terminatorBytes: 1 });
    assert.equal(await cr.indexer.lineSpan(1), undefined, 'trailing CR does not create an empty line');
  } finally {
    cr.reader.close();
    fs.rmSync(path.dirname(cr.file), { recursive: true, force: true });
  }
  const noNl = await makeIndex(Buffer.from('abc'));
  try {
    assert.equal(noNl.indexer.totalLines, 1);
    assert.deepEqual(await noNl.indexer.getLines(0, 5), {
      firstLine: 0,
      lines: ['abc'],
      totals: [3],
      offsets: [0],
    });
    assert.deepEqual(await noNl.indexer.lineSpan(0), { offset: 0, contentBytes: 3, terminatorBytes: 0 });
    assert.equal(await noNl.indexer.lineSpan(1), undefined);
  } finally {
    noNl.reader.close();
    fs.rmSync(path.dirname(noNl.file), { recursive: true, force: true });
  }
});

test('spanCache: bounded at 8192 entries with FIFO eviction of the oldest', async () => {
  const lineCount = 8194;
  const { indexer, reader, file } = await makeIndex(Buffer.from('x\n'.repeat(lineCount)));
  try {
    assert.equal(indexer.totalLines, lineCount);
    const cache = (indexer as unknown as {
      spanCache: Map<number, { offset: number; contentBytes: number; terminatorBytes: number }>;
    }).spanCache;
    for (let start = 0; start < 8192; start += 500) {
      const count = Math.min(500, 8192 - start);
      const res = await indexer.getLines(start, count);
      assert.equal(res.lines.length, count, `batch at ${start}`);
    }
    assert.equal(cache.size, 8192, 'cache saturates at SPAN_CACHE_LIMIT');
    assert.equal(cache.has(0), true, 'oldest entry still present at exactly the limit');
    assert.equal(cache.has(8191), true, 'newest filled entry present');
    const next = await indexer.getLines(8192, 1);
    assert.deepEqual(next.lines, ['x']);
    assert.equal(cache.size, 8192);
    assert.equal(cache.has(0), false, 'oldest entry evicted once the limit is exceeded');
    assert.equal(cache.has(1), true, 'second oldest survives one eviction');
    assert.equal(cache.has(8192), true, 'newly walked entry cached');
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('spanCache: UTF-16 path replays cached spans without re-walking chunks', async () => {
  const text = 'alpha\nbeta\ngamma\n';
  const content = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  const file = tmpFile(content);
  const inner = new ChunkReader(file);
  const reader = new CountingReader(inner);
  const indexer = new LineIndexer(reader, 'utf16le', { sampleEvery: 2, bomLength: 2 });
  try {
    await indexer.startScan();
    assert.equal(indexer.totalLines, 3);
    reader.reads = 0;
    reader.bytes = 0;
    const first = await indexer.getLines(0, 2);
    assert.deepEqual(first.lines, ['alpha', 'beta']);
    assert.deepEqual(first.offsets, [2, 2 + 6 * 2]);
    const firstReads = reader.reads;
    reader.reads = 0;
    reader.bytes = 0;
    const second = await indexer.getLines(0, 2);
    assert.deepEqual(second, first, 'cached UTF-16 replay returns an identical batch');
    assert.equal(reader.reads, 2, 'only per-line content reads remain on a cache hit');
    assert.ok(firstReads > reader.reads, `first fetch walks the chunk (${firstReads} vs ${reader.reads})`);
    assert.deepEqual(await indexer.lineSpan(1), {
      offset: 2 + 6 * 2,
      contentBytes: 4 * 2,
      terminatorBytes: 2,
    });
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

// ---- T12b: adaptive sampling, UTF-16 chunked newline search, sliced reads ----

test('adaptive sampling pure helpers: interpolation, scan-time extrapolation, tail fit', () => {
  const samples = [0, 1000, 2500];
  const lines = [0, 100, 250];
  assert.equal(offsetOfLineFromAdaptiveSamples(samples, lines, 0, 10000, 1000), 0);
  assert.equal(offsetOfLineFromAdaptiveSamples(samples, lines, 100, 10000, 1000), 1000, 'exact on sample');
  assert.equal(offsetOfLineFromAdaptiveSamples(samples, lines, 50, 10000, 1000), 500, 'interpolates bracket');
  assert.equal(offsetOfLineFromAdaptiveSamples(samples, lines, 175, 10000, 1000), 1750);
  assert.equal(offsetOfLineFromAdaptiveSamples(samples, lines, 300, 10000, 1000, true), 3000, 'scan-time last-interval extrapolation');
  const expectedTail = Math.round(2500 + ((300 - 250) / (999 - 250)) * (10000 - 2500));
  assert.equal(offsetOfLineFromAdaptiveSamples(samples, lines, 300, 10000, 1000, false), expectedTail);
  assert.equal(estimateLineForOffsetAdaptive(samples, lines, 0, 1000, 10000), 0);
  assert.equal(estimateLineForOffsetAdaptive(samples, lines, 500, 1000, 10000), 50);
  assert.equal(estimateLineForOffsetAdaptive(samples, lines, 1750, 1000, 10000), 175);
  assert.equal(estimateLineForOffsetAdaptive(samples, lines, 3000, 1000, 10000), 300, 'beyond last sample uses last interval');
});

test('adaptive indexer (default, >1MB): far-offset lookup is exact and reads stay bounded', async () => {
  const lens = [100, 200, 300, 400];
  const lines: string[] = [];
  const offsets: number[] = [];
  let off = 0;
  for (let i = 0; i < 8000; i++) {
    offsets.push(off);
    const s = String.fromCharCode(97 + (i % 26)).repeat(lens[i % 4]);
    lines.push(s);
    off += s.length + 1;
  }
  const content = Buffer.from(lines.join('\n') + '\n');
  assert.ok(content.length > 1.5 * 1024 * 1024, 'fixture must span several 1MB sample intervals');
  const file = tmpFile(content);
  const counting = new CountingReader(new ChunkReader(file));
  // No sampleEvery option -> byte-adaptive default layout.
  const indexer = new LineIndexer(counting, 'utf8', { bomLength: 0 });
  try {
    await indexer.startScan();
    assert.equal(indexer.totalLines, 8000);
    counting.reads = 0;
    counting.bytes = 0;
    const target = 7000;
    const r = await indexer.getLinesAtOffset(offsets[target], 2);
    assert.equal(r.firstLine, target);
    assert.equal(r.lines[0], lines[target]);
    assert.equal(r.lines[1], lines[target + 1]);
    assert.ok(counting.bytes > 0);
    assert.ok(counting.bytes <= 4 * 1024 * 1024, `adaptive jump read ${counting.bytes} bytes (must stay bounded)`);
    const o0 = indexer.offsetOfLine(7000);
    const o1 = indexer.offsetOfLine(7001);
    assert.ok(o0 <= o1 && o1 <= content.length, 'offsets remain monotone and in range');
  } finally {
    counting.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('UTF-16LE/BE: CRLF and lone CR straddling the 256KB chunk boundary keep span semantics', async () => {
  const CHUNK_BYTES = 256 * 1024;
  const UNITS_IN_CHUNK = CHUNK_BYTES / 2;
  const pack = (enc: TextEncoding, units: number[]): Buffer => {
    const buf = Buffer.alloc(2 + units.length * 2);
    if (enc === 'utf16le') {
      buf[0] = 0xff;
      buf[1] = 0xfe;
    } else {
      buf[0] = 0xfe;
      buf[1] = 0xff;
    }
    for (let i = 0; i < units.length; i++) {
      if (enc === 'utf16le') buf.writeUInt16LE(units[i], 2 + i * 2);
      else buf.writeUInt16BE(units[i], 2 + i * 2);
    }
    return buf;
  };
  for (const enc of ['utf16le', 'utf16be'] as const) {
    // CRLF case: CR is the last code unit of the first 256KB read chunk.
    {
      const units: number[] = [];
      for (let i = 0; i < UNITS_IN_CHUNK - 1; i++) units.push(0x61);
      units.push(0x0d, 0x0a);
      for (let i = 0; i < 1000; i++) units.push(0x62);
      units.push(0x0a);
      const { indexer, reader, file } = await makeIndex(pack(enc, units), {
        encoding: enc,
        bomLength: 2,
        sampleEvery: 10,
      });
      try {
        assert.equal(indexer.totalLines, 2);
        const batch = await indexer.getLines(0, 2);
        assert.equal(batch.lines[0].length, UNITS_IN_CHUNK - 1);
        assert.equal(batch.lines[1], 'b'.repeat(1000));
        assert.deepEqual(await indexer.lineSpan(0), {
          offset: 2,
          contentBytes: (UNITS_IN_CHUNK - 1) * 2,
          terminatorBytes: 4,
        });
        assert.deepEqual(await indexer.lineSpan(1), {
          offset: 2 + (UNITS_IN_CHUNK + 1) * 2,
          contentBytes: 1000 * 2,
          terminatorBytes: 2,
        });
      } finally {
        reader.close();
        fs.rmSync(path.dirname(file), { recursive: true, force: true });
      }
    }
    // Lone CR case: CR at the chunk end is followed by a non-LF code unit.
    {
      const units: number[] = [];
      for (let i = 0; i < UNITS_IN_CHUNK - 1; i++) units.push(0x61);
      units.push(0x0d);
      for (let i = 0; i < 10; i++) units.push(0x63);
      units.push(0x0a, 0x64);
      const { indexer, reader, file } = await makeIndex(pack(enc, units), {
        encoding: enc,
        bomLength: 2,
        sampleEvery: 10,
      });
      try {
        assert.equal(indexer.totalLines, 3);
        const batch = await indexer.getLines(0, 3);
        assert.equal(batch.lines[0].length, UNITS_IN_CHUNK - 1);
        assert.equal(batch.lines[1], 'c'.repeat(10));
        assert.equal(batch.lines[2], 'd');
        assert.deepEqual(await indexer.lineSpan(0), {
          offset: 2,
          contentBytes: (UNITS_IN_CHUNK - 1) * 2,
          terminatorBytes: 2,
        });
      } finally {
        reader.close();
        fs.rmSync(path.dirname(file), { recursive: true, force: true });
      }
    }
  }
});

test('getLinesSliced / getLineSlice: long single-byte and UTF-16 lines slice exactly', async () => {
  // > FULL_RELOAD_DIRECT_BYTES (256KB) so long lines arrive as bounded prefixes.
  const longChars = 300000;
  const body = Buffer.alloc(longChars + 1 + 20);
  body.fill(0x61);
  body[0] = 0x41; // 'A'
  body[longChars] = 0x0a;
  body.fill(0x62, longChars + 1);
  const { indexer, reader, file } = await makeIndex(body, { encoding: 'windows-1252', sampleEvery: 1024 });
  try {
    const sliced = await indexer.getLinesSliced(0, 2, 1000);
    assert.equal(sliced.partial[0], true);
    assert.equal(sliced.lines[0].length, 1000);
    assert.equal(sliced.lines[0][0], 'A');
    assert.equal(sliced.totals[0], longChars);
    assert.equal(sliced.contentBytes[0], longChars);
    assert.equal(sliced.partial[1], false);
    assert.equal(sliced.lines[1], 'b'.repeat(20));
    const mid = await indexer.getLineSlice(0, 5000, 7);
    assert.equal(mid.text, 'a'.repeat(7));
    assert.equal(mid.total, longChars);
    assert.equal(mid.done, false);
    const tail = await indexer.getLineSlice(0, longChars - 5, 100);
    assert.equal(tail.text, 'a'.repeat(5));
    assert.equal(tail.done, true);
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
  const utf16Chars = 150000;
  const utf16 = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('Z'.repeat(utf16Chars) + '\n', 'utf16le'),
  ]);
  {
    const m = await makeIndex(utf16, { encoding: 'utf16le', bomLength: 2, sampleEvery: 1024 });
    try {
      const sl = await m.indexer.getLinesSliced(0, 1, 256);
      assert.equal(sl.partial[0], true);
      assert.equal(sl.lines[0], 'Z'.repeat(256));
      assert.equal(sl.totals[0], utf16Chars);
      const mid = await m.indexer.getLineSlice(0, 100000, 5);
      assert.equal(mid.text, 'ZZZZZ');
      assert.equal(mid.total, utf16Chars);
      assert.equal(mid.done, false);
      const tail = await m.indexer.getLineSlice(0, utf16Chars - 5, 100);
      assert.equal(tail.text, 'ZZZZZ');
      assert.equal(tail.done, true);
    } finally {
      m.reader.close();
      fs.rmSync(path.dirname(m.file), { recursive: true, force: true });
    }
  }
});

test('getLineSlice: UTF-8 mixed CJK/ASCII long line slices by byte window with exact corrected total', async () => {
  const full = 'a汉b'.repeat(80000) + 'end';
  const lineBuf = Buffer.from(full, 'utf8');
  assert.ok(lineBuf.length > 256 * 1024, 'UTF-8 mixed fixture must exceed the 256KB full-decode ceiling');
  const content = Buffer.concat([lineBuf, Buffer.from('\n'), Buffer.from('tail\n')]);
  const file = tmpFile(content);
  const reader = new CountingReader(new ChunkReader(file));
  const indexer = new LineIndexer(reader, 'utf8', { sampleEvery: 1024, bomLength: 0 });
  try {
    await indexer.startScan();
    assert.equal(indexer.totalLines, 2);
    const sliced = await indexer.getLinesSliced(0, 2, 300);
    assert.equal(sliced.partial[0], true);
    assert.equal(sliced.lines[0], full.slice(0, 300));
    assert.equal(sliced.partial[1], false);
    assert.equal(sliced.lines[1], 'tail');
    assert.equal(sliced.totalEstimated?.[0], true, 'prefix reply carries a correctable ratio estimate');
    assert.ok(sliced.totals[0] > 0 && Math.abs(sliced.totals[0] - full.length) < full.length * 0.2);

    // Small prefix request must stay a bounded byte window, not decode the line.
    reader.bytes = 0;
    reader.reads = 0;
    const prefix = await indexer.getLineSlice(0, 0, 256);
    assert.equal(prefix.text, full.slice(0, 256));
    assert.equal(prefix.totalEstimated, true);
    assert.ok(!prefix.text.includes('\uFFFD'), 'prefix boundary must not split a multibyte sequence');
    assert.ok(reader.bytes <= 256 * 4 + 1024, `prefix read ${reader.bytes} bytes (expected bounded window)`);

    // Exact map-backed slices across every boundary kind, including the tail.
    const exactHead = await indexer.getLineSlice(0, 0, 20000);
    assert.equal(exactHead.total, full.length);
    assert.notEqual(exactHead.totalEstimated, true);
    assert.equal(exactHead.text, full.slice(0, 20000));
    const starts = [1, 2, 3, 7, 299, 12345, full.length - 5, full.length - 1, full.length];
    for (const start of starts) {
      const r = await indexer.getLineSlice(0, start, 500);
      assert.equal(r.charStart, Math.min(start, full.length));
      assert.equal(r.total, full.length, `total must be exact at start=${start}`);
      const want = full.slice(Math.min(start, full.length), Math.min(start, full.length) + 500);
      assert.equal(r.text, want, `slice text mismatch at start=${start}`);
      assert.ok(!r.text.includes('\uFFFD'), `no broken multibyte sequence at start=${start}`);
      assert.equal(r.done, Math.min(start, full.length) + want.length >= full.length);
    }
    const tail = await indexer.getLineSlice(0, full.length - 5, 100);
    assert.equal(tail.text, full.slice(-5));
    assert.equal(tail.done, true);
    assert.equal(tail.total, full.length);
    // The last cached map is the only retained structure; no decoded full line.
    const maps = (indexer as unknown as { charMaps: Map<number, { text?: string }> }).charMaps;
    assert.ok(maps.size <= 1);
    for (const m of maps.values()) assert.equal(m.text, undefined, 'no decoded whole-line cache');
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('getLineSlice: GBK long line slices by byte window without splitting double-byte characters', async () => {
  const pat = Buffer.from([0x61, 0x62, 0xc4, 0xe3, 0xba, 0xc3, 0xd6, 0xd0, 0xce, 0xc4]);
  const lineBuf = Buffer.concat(Array.from({ length: 30000 }, () => pat));
  const full = decodeTextRaw(lineBuf, 'gbk');
  assert.ok(lineBuf.length > 256 * 1024, 'GBK fixture must exceed the 256KB full-decode ceiling');
  assert.ok(full.length > 100000);
  const { indexer, reader, file } = await makeIndex(
    Buffer.concat([lineBuf, Buffer.from('\n'), Buffer.from('tail-gbk\n')]),
    { encoding: 'gbk', sampleEvery: 1024 },
  );
  try {
    const sliced = await indexer.getLinesSliced(0, 2, 400);
    assert.equal(sliced.partial[0], true);
    assert.equal(sliced.lines[0], full.slice(0, 400));
    assert.equal(sliced.totalEstimated?.[0], true, 'GBK prefix total is a correctable estimate');
    for (const start of [1, 2, 3, 399, 400, 401, 12345, full.length - 7, full.length]) {
      const r = await indexer.getLineSlice(0, start, 600);
      assert.equal(r.charStart, Math.min(start, full.length));
      assert.equal(r.total, full.length);
      const want = full.slice(Math.min(start, full.length), Math.min(start, full.length) + 600);
      assert.equal(r.text, want, `GBK slice mismatch at start=${start}`);
      assert.ok(!r.text.includes('\uFFFD'), `GBK boundary corrupt at start=${start}`);
      assert.equal(r.done, Math.min(start, full.length) + want.length >= full.length);
    }
    const tail = await indexer.getLineSlice(0, full.length - 4, 50);
    assert.equal(tail.text, full.slice(-4));
    assert.equal(tail.done, true);
    assert.equal(tail.total, full.length);
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('getLineSlice: GBK odd offset past the incremental-build budget stays byte-exact', async () => {
  // 10-byte GBK pattern (2 ASCII + 4 double-byte chars): char 65536 sits at
  // pattern offset 65536 % 10 === 6 — mid-character-sequence and NOT on a
  // 64KB chunk boundary, so a window split that lost character alignment
  // would surface here (T12b P1-7). 6 MB of content exceeds the
  // CHAR_MAP_COMPLETE_BUDGET so the map builds incrementally and the first
  // mid-line slice reports a correctable estimate instead of decoding the
  // whole line.
  const pat = Buffer.from([0x61, 0x62, 0xc4, 0xe3, 0xba, 0xc3, 0xd6, 0xd0, 0xce, 0xc4]);
  const lineBuf = Buffer.concat(Array.from({ length: 600000 }, () => pat));
  assert.ok(lineBuf.length > 4 * 1024 * 1024, 'fixture must exceed the complete-in-one-call budget');
  const full = decodeTextRaw(lineBuf, 'gbk');
  const { indexer, reader, file } = await makeIndex(
    Buffer.concat([lineBuf, Buffer.from('\n'), Buffer.from('tail-gbk-2\n')]),
    { encoding: 'gbk', sampleEvery: 1024 },
  );
  try {
    const start = 65536;
    const count = 1000;
    assert.equal(start % 10, 6, 'fixture contract: odd mid-pattern offset');
    const mid = await indexer.getLineSlice(0, start, count);
    assert.equal(mid.charStart, start);
    assert.equal(mid.text, full.slice(start, start + count), 'odd-offset window must be byte-exact');
    assert.ok(!mid.text.includes('\uFFFD'), 'no split double-byte character');
    assert.equal(mid.totalEstimated, true, 'incremental build reports a correctable estimate');
    // Ratio estimate over ~92 chunk boundaries: tolerance covers boundary
    // rounding; a wrong-ratio bug (inverted bytes/char) lands orders away.
    assert.ok(Math.abs(mid.total - full.length) <= 64, `estimate near exact (got ${mid.total}, want ~${full.length})`);
    assert.equal(mid.done, false);
    // Same window again: served from the cached partial map, identical bytes.
    const again = await indexer.getLineSlice(0, start, count);
    assert.equal(again.text, mid.text);
    // A tail request finishes the map: exact total, exact tail bytes.
    const tail = await indexer.getLineSlice(0, full.length - 3, 60);
    assert.equal(tail.totalEstimated, undefined);
    assert.equal(tail.total, full.length);
    assert.equal(tail.text, full.slice(-3));
    assert.equal(tail.done, true);
    const after = await indexer.getLineSlice(0, start, count);
    assert.equal(after.total, full.length, 'completed map serves exact totals retroactively');
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('adaptive scan span index: CRLF and lone CR terminators stay exact', async () => {
  const content = Buffer.from('aa\r\nbb\rcc\nlast');
  const file = tmpFile(content);
  const reader = new ChunkReader(file);
  // Omitted sampleEvery -> adaptive sampling + scan span index enabled.
  const indexer = new LineIndexer(reader, 'utf8', { bomLength: 0 });
  try {
    await indexer.startScan();
    assert.equal(indexer.totalLines, 4);
    const all = await indexer.getLines(0, 4);
    assert.deepEqual(all.lines, ['aa', 'bb', 'cc', 'last']);
    assert.deepEqual(await indexer.lineSpan(0), { offset: 0, contentBytes: 2, terminatorBytes: 2 });
    assert.deepEqual(await indexer.lineSpan(1), { offset: 4, contentBytes: 2, terminatorBytes: 1 });
    assert.deepEqual(await indexer.lineSpan(2), { offset: 7, contentBytes: 2, terminatorBytes: 1 });
    assert.deepEqual(await indexer.lineSpan(3), { offset: 10, contentBytes: 4, terminatorBytes: 0 });
  } finally {
    reader.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});
