import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ChunkReader } from '../chunkReader.js';
import { searchFile } from '../searcher.js';

function tmpFile(data: Buffer | string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bigfile-se-'));
  const f = path.join(dir, 'data.txt');
  fs.writeFileSync(f, data);
  return f;
}

function cleanup(f: string): void {
  fs.rmSync(path.dirname(f), { recursive: true, force: true });
}

async function withReader(content: Buffer | string, fn: (r: ChunkReader, f: string) => Promise<void>): Promise<void> {
  const f = tmpFile(content);
  const r = new ChunkReader(f);
  try {
    await fn(r, f);
  } finally {
    r.close();
    cleanup(f);
  }
}

test('needle exactly crossing the chunk boundary is found once (chunkBytes=64)', async () => {
  await withReader('A'.repeat(58) + 'NEEDLE' + 'B'.repeat(70), async (r) => {
    const hits: { offset: number; length: number }[] = [];
    const n = await searchFile(
      r,
      { needle: 'NEEDLE', caseSensitive: true, encoding: 'utf8', chunkBytes: 64 },
      { onHit: (offset, length) => hits.push({ offset, length }) },
    );
    assert.equal(n, 1);
    assert.deepEqual(hits, [{ offset: 58, length: 6 }]);
  });
});

test('needle starting exactly at the chunk boundary is found once', async () => {
  await withReader('C'.repeat(64) + 'XYXY' + 'D'.repeat(30), async (r) => {
    const hits: number[] = [];
    const n = await searchFile(
      r,
      { needle: 'XYXY', caseSensitive: true, encoding: 'utf8', chunkBytes: 64 },
      { onHit: (offset) => hits.push(offset) },
    );
    assert.equal(n, 1);
    assert.deepEqual(hits, [64]);
  });
});

test('multi-chunk scan: all hits counted, offsets exact', async () => {
  const parts: string[] = [];
  const expected: number[] = [];
  let len = 0;
  for (let i = 0; i < 40; i++) {
    if (i % 5 === 0) {
      parts.push('hit\n');
      expected.push(len);
      len += 4;
    } else {
      const filler = `filler-${i}\n`;
      parts.push(filler);
      len += filler.length;
    }
  }
  const content = parts.join('');
  await withReader(content, async (r) => {
    const hits: number[] = [];
    const n = await searchFile(
      r,
      { needle: 'hit', caseSensitive: true, encoding: 'utf8', chunkBytes: 32 },
      { onHit: (offset) => hits.push(offset) },
    );
    assert.equal(n, expected.length);
    assert.deepEqual(hits, expected);
  });
});

test('overlapping matches all count (aa in aaaa → 3)', async () => {
  await withReader('aaaa', async (r) => {
    const n = await searchFile(r, { needle: 'aa', caseSensitive: true, encoding: 'utf8', chunkBytes: 3 }, undefined);
    assert.equal(n, 3);
  });
});

test('case sensitivity toggle', async () => {
  await withReader('Foo foo FOO\n', async (r) => {
    const sensitive = await searchFile(
      r,
      { needle: 'foo', caseSensitive: true, encoding: 'utf8' },
      undefined,
    );
    assert.equal(sensitive, 1);
    const insensitive = await searchFile(
      r,
      { needle: 'foo', caseSensitive: false, encoding: 'utf8' },
      undefined,
    );
    assert.equal(insensitive, 3);
  });
});

test('UTF-16LE hit reports the exact byte offset (BOM included in file)', async () => {
  const content = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('alpha NEEDLE beta', 'utf16le')]);
  await withReader(content, async (r) => {
    const hits: { offset: number; length: number }[] = [];
    const n = await searchFile(
      r,
      { needle: 'NEEDLE', caseSensitive: true, encoding: 'utf16le' },
      { onHit: (offset, length) => hits.push({ offset, length }) },
    );
    assert.equal(n, 1);
    assert.deepEqual(hits, [{ offset: 2 + 6 * 2, length: 6 * 2 }]);
  });
});

test('UTF-16 case-insensitive search is rejected', async () => {
  await withReader('abc', async (r) => {
    await assert.rejects(
      () => searchFile(r, { needle: 'a', caseSensitive: false, encoding: 'utf16le' }, undefined),
      /case-insensitive/,
    );
  });
});

test('shouldStop halts the scan early', async () => {
  await withReader('go\n'.repeat(200), async (r) => {
    const hits: number[] = [];
    const n = await searchFile(
      r,
      { needle: 'go', caseSensitive: true, encoding: 'utf8' },
      {
        onHit: (offset) => hits.push(offset),
        shouldStop: () => hits.length >= 3,
      },
    );
    assert.equal(n, 3);
    assert.deepEqual(hits, [0, 3, 6]);
  });
});

test('empty needle is rejected; zero-hit search returns 0', async () => {
  await withReader('abcdef', async (r) => {
    await assert.rejects(() => searchFile(r, { needle: '', caseSensitive: true, encoding: 'utf8' }, undefined), /empty/);
    const zero = await searchFile(r, { needle: 'zzz', caseSensitive: true, encoding: 'utf8' }, undefined);
    assert.equal(zero, 0);
  });
});

test('onProgress reports monotonically increasing byte positions', async () => {
  await withReader('xy'.repeat(500), async (r) => {
    const progress: number[] = [];
    await searchFile(
      r,
      { needle: 'zz', caseSensitive: true, encoding: 'utf8', chunkBytes: 64 },
      { onProgress: (bytesDone) => progress.push(bytesDone) },
    );
    assert.ok(progress.length > 0);
    for (let i = 1; i < progress.length; i++) {
      assert.ok(progress[i] > progress[i - 1], `progress must advance: ${progress.join(',')}`);
    }
    assert.equal(progress[progress.length - 1], 1000);
  });
});

test('GBK: CJK needle straddling the chunk boundary is found once, byte offsets exact', async () => {
  const gbkZw = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文
  const content = Buffer.concat([Buffer.from('x'.repeat(63)), gbkZw, Buffer.from('tail')]);
  await withReader(content, async (r) => {
    const hits: { offset: number; length: number }[] = [];
    const n = await searchFile(
      r,
      { needle: '中文', caseSensitive: true, encoding: 'gbk', chunkBytes: 64 },
      { onHit: (offset, length) => hits.push({ offset, length }) },
    );
    assert.equal(n, 1, 'the hit belongs to exactly one chunk');
    assert.deepEqual(hits, [{ offset: 63, length: 4 }]);
    // the same needle is not the byte sequence in windows-1252
    assert.equal(await searchFile(r, { needle: '中文', caseSensitive: true, encoding: 'windows-1252' }, undefined), 0);
  });
});

test('GBK: case-insensitive search works in the decoded domain', async () => {
  const content = Buffer.concat([
    Buffer.from('Hello ', 'latin1'),
    Buffer.from([0xd6, 0xd0]), // 中
    Buffer.from(' World', 'latin1'),
  ]);
  await withReader(content, async (r) => {
    const hits: number[] = [];
    const n = await searchFile(
      r,
      { needle: 'hello', caseSensitive: false, encoding: 'gbk' },
      { onHit: (offset) => hits.push(offset) },
    );
    assert.equal(n, 1);
    assert.deepEqual(hits, [0]);
  });
});
