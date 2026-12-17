/**
 * Positioned random-access reads over a single fd with a bounded LRU of
 * 64 KB-aligned windows.
 *
 * Offsets are plain numbers end to end — never Int32Array / `|0` / `<<`:
 * files > 2 GB are a first-class target (plan red line #1). fs.read with an
 * explicit `position` keeps concurrent calls safe (no shared file pointer).
 */
import { promisify } from 'util';
import * as fs from 'fs';

const fsRead = promisify(fs.read) as (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
) => Promise<{ bytesRead: number; buffer: Buffer }>;

/** The byte-range access shape LineIndexer / searchFile need. ChunkReader
 * satisfies it; tests can substitute virtual readers (offsets beyond 2^31). */
export interface RandomReadFile {
  readonly size: number;
  read(offset: number, length: number): Promise<Buffer>;
  readDirect(offset: number, length: number): Promise<Buffer>;
  close(): void;
}

export interface ChunkReaderOptions {
  /** Window size in bytes (default 64 KB). */
  windowBytes?: number;
  /** Maximum cached windows (default 64 — bounded, plan red line #2). */
  cacheWindows?: number;
}

export class ChunkReader implements RandomReadFile {
  readonly size: number;
  private readonly windowBytes: number;
  private readonly cacheWindows: number;
  private readonly cache = new Map<number, Buffer>();
  private fd: number;

  constructor(filePath: string, opts?: ChunkReaderOptions) {
    this.windowBytes = Math.max(64, Math.floor(opts?.windowBytes ?? 64 * 1024));
    this.cacheWindows = Math.max(1, Math.floor(opts?.cacheWindows ?? 64));
    this.fd = fs.openSync(filePath, 'r');
    this.size = fs.fstatSync(this.fd).size;
  }

  /** Cached window count — exposed for the LRU-bounds unit test. */
  get cachedWindowCount(): number {
    return this.cache.size;
  }

  /** True once close() released the descriptor. */
  get isClosed(): boolean {
    return this.fd < 0;
  }

  close(): void {
    if (this.fd >= 0) {
      const fd = this.fd;
      this.fd = -1;
      this.cache.clear();
      fs.closeSync(fd);
    }
  }

  /** Random read through the aligned-window LRU (viewport line fetches). */
  async read(offset: number, length: number): Promise<Buffer> {
    this.checkOpen();
    const [start, end] = this.clampRange(offset, length);
    if (end <= start) return Buffer.alloc(0);
    const out = Buffer.alloc(end - start);
    let pos = start;
    let done = 0;
    while (pos < end) {
      const windowIndex = Math.floor(pos / this.windowBytes);
      const win = await this.loadWindow(windowIndex);
      const inWindow = pos - windowIndex * this.windowBytes;
      const take = Math.min(win.length - inWindow, end - pos);
      win.copy(out, done, inWindow, inWindow + take);
      done += take;
      pos += take;
    }
    return out;
  }

  /** Uncached single positioned read (sequential scanner / searcher — never
   * pollutes the LRU). Clamps at EOF exactly like read(). */
  async readDirect(offset: number, length: number): Promise<Buffer> {
    this.checkOpen();
    const [start, end] = this.clampRange(offset, length);
    if (end <= start) return Buffer.alloc(0);
    const out = Buffer.alloc(end - start);
    let done = 0;
    while (done < out.length) {
      const { bytesRead } = await fsRead(this.fd, out, done, out.length - done, start + done);
      if (bytesRead <= 0) break;
      done += bytesRead;
    }
    return done === out.length ? out : out.subarray(0, done);
  }

  private checkOpen(): void {
    if (this.fd < 0) throw new Error('ChunkReader is closed');
  }

  /** Validate + clamp to EOF. Negative offset is a caller bug → throw. */
  private clampRange(offset: number, length: number): [number, number] {
    if (!Number.isFinite(offset) || offset < 0) {
      throw new RangeError(`invalid offset: ${offset}`);
    }
    if (!Number.isFinite(length) || length < 0) {
      throw new RangeError(`invalid length: ${length}`);
    }
    const start = Math.min(offset, this.size);
    const end = Math.min(start + length, this.size);
    return [start, end];
  }

  private async loadWindow(index: number): Promise<Buffer> {
    const hit = this.cache.get(index);
    if (hit) {
      // refresh LRU recency
      this.cache.delete(index);
      this.cache.set(index, hit);
      return hit;
    }
    const start = index * this.windowBytes; // number — safe beyond 2^31
    const buf = await this.readDirect(start, this.windowBytes);
    this.cache.set(index, buf);
    while (this.cache.size > this.cacheWindows) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    return buf;
  }
}
