/**
 * Streaming whole-file search. Memory usage is O(chunk + needle) regardless
 * of file size (red line #2).
 *
 * UTF-8 searches in the decoded domain (supports case-insensitive via
 * toLowerCase). Chunk starts are re-aligned to UTF-8 codepoint boundaries so
 * decoded byte offsets stay exact; a `needle.length * 4 + 32` byte overlap
 * prevents boundary misses, and each hit is owned by exactly one chunk (hit
 * accepted iff its start is below the chunk's aligned main-region end — the
 * final chunk accepts everything).
 *
 * UTF-16 searches in the byte-exact domain (Buffer.indexOf), case-sensitive
 * only — case-insensitive UTF-16 throws per plan ("UTF-16 不做不区分大小写
 * 搜索"). Chunk starts stay 2-byte aligned.
 */
import type { RandomReadFile } from './chunkReader.js';
import type { TextEncoding } from './protocol.js';

export interface SearchParams {
  needle: string;
  caseSensitive: boolean;
  encoding: TextEncoding;
  /** Test hook: main-region size in bytes (default 8 MB). */
  chunkBytes?: number;
}

export interface SearchHooks {
  onHit?(offset: number, length: number): void;
  onProgress?(bytesDone: number, totalBytes: number): void;
  shouldStop?(): boolean;
}

export async function searchFile(
  reader: RandomReadFile,
  params: SearchParams,
  hooks?: SearchHooks,
): Promise<number> {
  const { needle, caseSensitive, encoding } = params;
  if (needle.length === 0) throw new Error('empty needle');
  const chunkBytes = Math.max(16, Math.floor(params.chunkBytes ?? 8 * 1024 * 1024));
  if (encoding === 'utf8') return searchUtf8(reader, needle, caseSensitive, chunkBytes, hooks);
  if (!caseSensitive) throw new Error('case-insensitive search is not supported for UTF-16');
  return searchUtf16(reader, needle, encoding, chunkBytes, hooks);
}

async function searchUtf8(
  reader: RandomReadFile,
  needle: string,
  caseSensitive: boolean,
  chunkBytes: number,
  hooks?: SearchHooks,
): Promise<number> {
  const cmp = caseSensitive ? needle : needle.toLowerCase();
  const overlapBytes = cmp.length * 4 + 32;
  let pos = 0;
  let hits = 0;
  while (pos < reader.size) {
    if (hooks?.shouldStop?.()) break;
    const remaining = reader.size - pos;
    const mainWanted = Math.min(chunkBytes, remaining);
    const raw = await reader.readDirect(pos, Math.min(mainWanted + overlapBytes, remaining));
    const lastChunk = pos + raw.length >= reader.size;
    const mainRel = lastChunk ? raw.length : alignUtf8Boundary(raw, Math.min(mainWanted, raw.length));
    const text = lastChunk ? raw.toString('utf8') : trimPartialUtf8Tail(raw).toString('utf8');
    const hay = caseSensitive ? text : text.toLowerCase();
    let idx = hay.indexOf(cmp);
    while (idx !== -1) {
      const byteStart = pos + Buffer.byteLength(text.slice(0, idx), 'utf8');
      if (lastChunk || byteStart < pos + mainRel) {
        const byteLen = Buffer.byteLength(text.slice(idx, idx + cmp.length), 'utf8');
        hits++;
        hooks?.onHit?.(byteStart, byteLen);
        if (hooks?.shouldStop?.()) return hits;
      }
      idx = hay.indexOf(cmp, idx + 1); // step 1 char — overlapping matches count
    }
    if (lastChunk) {
      hooks?.onProgress?.(reader.size, reader.size);
      break;
    }
    pos += mainRel; // codepoint-aligned start for the next chunk
    hooks?.onProgress?.(Math.min(pos, reader.size), reader.size);
  }
  return hits;
}

async function searchUtf16(
  reader: RandomReadFile,
  needle: string,
  encoding: TextEncoding,
  chunkBytes: number,
  hooks?: SearchHooks,
): Promise<number> {
  let needleBuf = Buffer.from(needle, 'utf16le');
  if (encoding === 'utf16be') {
    for (let i = 0; i + 1 < needleBuf.length; i += 2) {
      const b = needleBuf[i];
      needleBuf[i] = needleBuf[i + 1];
      needleBuf[i + 1] = b;
    }
  }
  const mainBytes = Math.max(2, Math.floor(chunkBytes / 2) * 2);
  const overlapBytes = needleBuf.length + 4;
  let pos = 0; // 0 and all advances are even → code-unit aligned
  let hits = 0;
  while (pos < reader.size) {
    if (hooks?.shouldStop?.()) break;
    const remaining = reader.size - pos;
    const mainWanted = Math.min(mainBytes, Math.floor(remaining / 2) * 2);
    const raw = await reader.readDirect(pos, Math.min(mainWanted + overlapBytes, remaining));
    const lastChunk = pos + raw.length >= reader.size;
    let searchFrom = 0;
    for (;;) {
      const idx = raw.indexOf(needleBuf, searchFrom);
      if (idx === -1) break;
      if (idx % 2 === 0) {
        const absStart = pos + idx;
        if (lastChunk || absStart < pos + mainWanted) {
          hits++;
          hooks?.onHit?.(absStart, needleBuf.length);
          if (hooks?.shouldStop?.()) return hits;
        }
        searchFrom = idx + 2; // one code unit — overlapping matches count
      } else {
        searchFrom = idx + 1; // realign to the even grid
      }
    }
    if (lastChunk || mainWanted <= 0) break;
    pos += mainWanted;
    hooks?.onProgress?.(Math.min(pos, reader.size), reader.size);
  }
  return hits;
}

/**
 * Moves an index back off a UTF-8 codepoint boundary: if the sequence ending
 * at `idx` straddles it, the whole codeunit belongs to the next chunk.
 */
function alignUtf8Boundary(raw: Buffer, idx: number): number {
  for (let k = 1; k <= 3 && k <= idx; k++) {
    const b = raw[idx - k];
    if (b < 0x80) return idx; // ASCII — boundary is clean
    const isLead = (b & 0xe0) === 0xc0 || (b & 0xf0) === 0xe0 || (b & 0xf8) === 0xf0;
    if (isLead) {
      const seqLen = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
      return k >= seqLen ? idx : idx - k;
    }
    // continuation byte — keep walking back
  }
  return idx; // malformed — leave as-is, decoder will cope
}

/** Drops a trailing incomplete UTF-8 sequence (≤ 3 bytes) so a chunk decodes
 * without a spurious replacement char at the end. */
function trimPartialUtf8Tail(raw: Buffer): Buffer {
  for (let k = 1; k <= 4 && k <= raw.length; k++) {
    const b = raw[raw.length - k];
    if (b < 0x80) return raw;
    const isLead = (b & 0xe0) === 0xc0 || (b & 0xf0) === 0xe0 || (b & 0xf8) === 0xf0;
    if (isLead) {
      const seqLen = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
      return k < seqLen ? raw.subarray(0, raw.length - k) : raw;
    }
  }
  return raw;
}
