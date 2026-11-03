import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ChunkReader } from '../chunkReader.js';

function tmpFile(data: Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bigfile-cr-'));
  const f = path.join(dir, 'data.bin');
  fs.writeFileSync(f, data);
  return f;
}

function cleanup(f: string): void {
  fs.rmSync(path.dirname(f), { recursive: true, force: true });
}

function makeData(): Buffer {
  const data = Buffer.alloc(300 * 1024);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7 + 13) & 0xff;
  return data;
}

test('random offsets return exact bytes, EOF clamps, past-EOF and zero-length are empty', async () => {
  const data = makeData();
  const f = tmpFile(data);
  const r = new ChunkReader(f);
  try {
    assert.equal(r.size, data.length);
    const probes = [0, 1, 64 * 1024 - 1, 64 * 1024, 64 * 1024 + 5, 100_000, data.length - 10, data.length - 1];
    for (const off of probes) {
      const got = await r.read(off, 1000);
      const exp = data.subarray(off, Math.min(off + 1000, data.length));
      assert.ok(got.equals(exp), `offset ${off}: got ${got.length}B, expected ${exp.length}B`);
    }
    assert.equal((await r.read(data.length, 10)).length, 0); // exactly EOF
    assert.equal((await r.read(data.length + 500, 10)).length, 0); // past EOF
    assert.equal((await r.read(0, 0)).length, 0); // zero length
    await assert.rejects(() => r.read(-1, 5), RangeError);
    await assert.rejects(() => r.read(0, -5), RangeError);
  } finally {
    r.close();
    cleanup(f);
  }
});

test('reads spanning several windows stitch correctly', async () => {
  const data = makeData();
  const f = tmpFile(data);
  const r = new ChunkReader(f, { windowBytes: 1024, cacheWindows: 4 });
  try {
    // request crosses 3 window boundaries
    const got = await r.read(900, 2500);
    assert.ok(got.equals(data.subarray(900, 3400)));
  } finally {
    r.close();
    cleanup(f);
  }
});

test('100 concurrent reads all return exact bytes', async () => {
  const data = makeData();
  const f = tmpFile(data);
  const r = new ChunkReader(f);
  try {
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => {
        const off = (i * 7919) % (data.length - 64); // deterministic pseudo-random
        return r.read(off, 64).then((got) => ({ off, got }));
      }),
    );
    for (const { off, got } of results) {
      assert.ok(got.equals(data.subarray(off, off + 64)), `concurrent read at ${off}`);
    }
  } finally {
    r.close();
    cleanup(f);
  }
});

test('LRU window cache is bounded (cacheWindows=2)', async () => {
  const f = tmpFile(Buffer.alloc(4096, 0x41));
  const r = new ChunkReader(f, { windowBytes: 64, cacheWindows: 2 });
  try {
    assert.equal(r.cachedWindowCount, 0);
    for (let w = 0; w < 10; w++) {
      await r.read(w * 64, 64);
      assert.ok(r.cachedWindowCount <= 2, `after window ${w}: ${r.cachedWindowCount}`);
    }
    // after all the thrashing, data is still readable
    const got = await r.read(0, 128);
    assert.equal(got.length, 128);
    assert.ok(got.every((b: number) => b === 0x41));
  } finally {
    r.close();
    cleanup(f);
  }
});

test('readDirect matches read and bypasses the cache', async () => {
  const data = makeData();
  const f = tmpFile(data);
  const r = new ChunkReader(f);
  try {
    const viaCache = await r.read(12345, 321);
    const direct = await r.readDirect(12345, 321);
    assert.ok(viaCache.equals(direct));
    assert.ok(r.cachedWindowCount > 0); // read() cached its windows
    r.close();
    // closed reader rejects both paths
    await assert.rejects(() => r.read(0, 1));
    await assert.rejects(() => r.readDirect(0, 1));
  } finally {
    r.close();
    cleanup(f);
  }
});
