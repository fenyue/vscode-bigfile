/**
 * Streaming byte-sequence search over a RandomReadFile (ported from the hex
 * viewer's searchBytes; drives the binary-mode hex/text search).
 *
 * Reads forward in chunks with a needle.length-1 overlap so hits spanning a
 * chunk boundary are found exactly once: a match fully inside a chunk always
 * starts before the next chunk begins (next start = end - needle.length + 1),
 * and a straddling match is only complete — hence only found — inside the
 * following chunk. Offsets are plain numbers — chunk positions stay far below
 * 2^53 for any realistic file.
 *
 * Uses readDirect (chunkReader.ts): a sequential scan must never pollute the
 * viewport LRU.
 */
import type { RandomReadFile } from './chunkReader.js';

/**
 * Structurally identical to SearchHooks (searcher.ts) so one callbacks object
 * can serve both the text-domain and the byte-domain search.
 */
export interface ByteSearchHooks {
  /** Called once per hit, in ascending offset order. */
  onHit?(offset: number, length: number): void;
  /** Called after each chunk with the bytes scanned so far and the total size. */
  onProgress?(bytesDone: number, totalBytes: number): void;
  /** Polled between chunks; true stops the scan early. */
  shouldStop?(): boolean;
}

export interface ByteSearchOptions {
  /** Scan granularity in bytes. Default 1 MiB. Must exceed needle.length. */
  readonly chunkBytes?: number;
}

export async function searchBytes(
  reader: RandomReadFile,
  needle: Buffer,
  hooks?: ByteSearchHooks,
  opts?: ByteSearchOptions,
): Promise<number> {
  if (needle.length === 0) {
    throw new Error('searchBytes: empty needle');
  }
  const chunkBytes = Math.max(needle.length + 1, opts?.chunkBytes ?? 1024 * 1024);
  const overlap = needle.length - 1;
  let pos = 0;
  let hits = 0;
  while (pos < reader.size) {
    if (hooks?.shouldStop?.()) break;
    const end = Math.min(reader.size, pos + chunkBytes);
    const chunk = await reader.readDirect(pos, end - pos);
    let idx = chunk.indexOf(needle);
    while (idx !== -1) {
      hits += 1;
      hooks?.onHit?.(pos + idx, needle.length);
      idx = chunk.indexOf(needle, idx + 1);
    }
    hooks?.onProgress?.(end, reader.size);
    if (end >= reader.size) break;
    pos = end - overlap;
  }
  return hits;
}
