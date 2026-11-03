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
 *
 * Legacy single/double-byte encodings (GBK/Big5/Shift-JIS/EUC-KR/windows-1252/
 * ISO-8859-1/ASCII) search in the DECODED domain: Node ships decoders but no
 * encoders for them, so encoding the needle would silently fail for CJK. Each
 * chunk is decoded with a TextDecoder and matched with indexOf (case folding
 * works on the decoded text too); only for chunks that actually contain a hit
 * is the character index mapped back to a byte offset by streaming the decoder
 * over the chunk again.
 */
import type { RandomReadFile } from './chunkReader.js';
import type { TextEncoding } from './protocol.js';
import { isUtf16, textDecoderLabel } from './encoding.js';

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
  if (isUtf16(encoding)) {
    if (!caseSensitive) throw new Error('case-insensitive search is not supported for UTF-16');
    return searchUtf16(reader, needle, encoding, chunkBytes, hooks);
  }
  return searchDecoded(reader, needle, caseSensitive, encoding, chunkBytes, hooks);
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
 * Decode-domain search for legacy byte encodings. The chunk window carries a
 * `needle.length * 2 + 16` byte overlap (at most 2 bytes per decoded char in
 * these code pages, so a needle starting in the main region always completes
 * inside the window). Each hit is owned by exactly one chunk: its start must
 * lie before the chunk's main-region end (the final chunk accepts all).
 */
async function searchDecoded(
  reader: RandomReadFile,
  needle: string,
  caseSensitive: boolean,
  encoding: TextEncoding,
  chunkBytes: number,
  hooks?: SearchHooks,
): Promise<number> {
  const label = textDecoderLabel(encoding);
  const cmp = caseSensitive ? needle : needle.toLowerCase();
  // Up to 4 bytes per decoded char (GB18030 supplementary planes) + slack:
  // a needle starting near the main-region end must complete inside the window.
  const overlapBytes = cmp.length * 4 + 32;
  let pos = 0;
  let hits = 0;
  while (pos < reader.size) {
    if (hooks?.shouldStop?.()) break;
    const remaining = reader.size - pos;
    const mainWanted = Math.min(chunkBytes, remaining);
    const raw = await reader.readDirect(pos, Math.min(mainWanted + overlapBytes, remaining));
    const lastChunk = pos + raw.length >= reader.size;
    const text = new TextDecoder(label, { fatal: false }).decode(raw);
    const hay = caseSensitive ? text : text.toLowerCase();
    let idx = hay.indexOf(cmp);
    while (idx !== -1) {
      const relStart = byteOffsetOfChar(raw, label, idx);
      const absStart = pos + relStart;
      if (lastChunk || absStart < pos + mainWanted) {
        const relEnd = byteOffsetOfChar(raw, label, idx + cmp.length);
        hits++;
        hooks?.onHit?.(absStart, Math.max(1, relEnd - relStart));
        if (hooks?.shouldStop?.()) return hits;
      }
      idx = hay.indexOf(cmp, idx + 1); // step 1 char — overlapping matches count
    }
    if (lastChunk || mainWanted <= 0) {
      hooks?.onProgress?.(reader.size, reader.size);
      break;
    }
    pos += mainWanted;
    hooks?.onProgress?.(Math.min(pos, reader.size), reader.size);
  }
  return hits;
}

/** Byte offset where decoded character `charIndex` starts in `raw`. */
function byteOffsetOfChar(raw: Buffer, label: string, charIndex: number): number {
  if (charIndex <= 0) return 0;
  const td = new TextDecoder(label, { fatal: false });
  const BLOCK = 8192;
  let chars = 0;
  let i = 0;
  while (i < raw.length) {
    const end = Math.min(raw.length, i + BLOCK);
    const piece = td.decode(raw.subarray(i, end), { stream: true });
    if (chars + piece.length > charIndex) {
      // The target starts inside [i, end): replay with a decoder restored to
      // the exact state at i (streaming decode of a prefix is state-identical)
      // and walk byte by byte.
      const td2 = new TextDecoder(label, { fatal: false });
      td2.decode(raw.subarray(0, i), { stream: true });
      let c = chars;
      let segStart = i;
      for (let j = i; j < end; j++) {
        if (c >= charIndex) return segStart;
        const out = td2.decode(raw.subarray(j, j + 1), { stream: true });
        if (out.length === 0) continue; // still buffering a multi-byte char
        c += out.length;
        segStart = j + 1;
      }
      return segStart;
    }
    chars += piece.length;
    i = end;
  }
  return raw.length;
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
