/**
 * Text encodings for the big-file viewer (host side only).
 *
 * The same `TextEncoding` id must drive every text path — line decoding,
 * search needle encoding, edit commits and save writes (plan red line: encoding
 * consistency). `decodeTextRaw` is the plain decoder used for file content: it
 * never substitutes control characters with '.', because the viewer shows the
 * line text verbatim (Tab / control bytes stay as they are).
 *
 * Auto-detection order: BOM first, then a 64 KB sample — zero-byte parity for
 * BOM-less UTF-16, a fatal UTF-8 validation pass, and windows-1252 as the
 * last-resort single-byte fallback.
 *
 * Encoding is ASCII-only for the CJK legacy code pages (Node ships decoders
 * but no encoders for them): `encodeText` returns `lossy: true` for anything
 * outside ASCII so callers can refuse the edit instead of corrupting bytes.
 */
import type { TextEncoding } from './protocol.js';

/** Resolved encoding id (never 'auto'). */
export type EncodingId = TextEncoding;
/** Config / dropdown value: an explicit id or automatic detection. */
export type EncodingSetting = 'auto' | EncodingId;

export interface EncodingOption {
  readonly id: EncodingSetting;
  readonly label: string;
}

/** Labels are display-only; ids are the stable wire values. */
const LABELS: ReadonlyArray<readonly [EncodingSetting, string]> = [
  ['auto', 'Auto'],
  ['utf8', 'UTF-8'],
  ['utf16le', 'UTF-16 LE'],
  ['utf16be', 'UTF-16 BE'],
  ['gbk', 'GBK'],
  ['gb18030', 'GB18030'],
  ['big5', 'Big5'],
  ['shift_jis', 'Shift-JIS'],
  ['euc-kr', 'EUC-KR'],
  ['windows-1252', 'Windows-1252'],
  ['iso-8859-1', 'ISO-8859-1'],
  ['ascii', 'ASCII'],
];

const ENCODING_IDS: ReadonlyArray<EncodingSetting> = LABELS.map(([id]) => id);

/** Full dropdown list; `autoLabel` is the localized text for the 'auto' entry. */
export function encodingOptions(autoLabel: string): EncodingOption[] {
  return LABELS.map(([id, label]) => ({ id, label: id === 'auto' ? autoLabel : label }));
}

/** True for the two UTF-16 variants (2-byte code units, 2-byte terminators). */
export function isUtf16(id: EncodingSetting): boolean {
  return id === 'utf16le' || id === 'utf16be';
}

/** Bytes per line-terminator code unit: 2 for UTF-16, 1 for every other. */
export function newlineStep(id: EncodingSetting): 1 | 2 {
  return isUtf16(id) ? 2 : 1;
}

/**
 * True when two encodings find line terminators on the SAME byte grid, so a
 * scanned offset table stays valid without a rescan.
 *
 * Width alone is not enough: UTF-16LE terminators are `0A 00` and UTF-16BE
 * terminators are `00 0A`, so LE↔BE needs a rebuild even though both are
 * 2-byte newlines. All ASCII-compatible encodings (UTF-8, GBK, Big5,
 * Shift-JIS, EUC-KR, Windows-1252, ISO-8859-1, ASCII) share the 0x0A grid.
 */
export function scanCompatible(a: EncodingSetting, b: EncodingSetting): boolean {
  if (isUtf16(a) || isUtf16(b)) return a === b;
  return true;
}

/** Validates a settings string; unknown values fall back to 'auto'. */
export function parseEncodingSetting(v: unknown): EncodingSetting {
  return typeof v === 'string' && (ENCODING_IDS as readonly string[]).includes(v)
    ? (v as EncodingSetting)
    : 'auto';
}

/** Human-readable name for status text / errors. */
export function encodingLabel(id: EncodingSetting): string {
  const hit = LABELS.find(([key]) => key === id);
  return hit ? hit[1] : id;
}

// ---- detection ----

const SAMPLE_BYTES = 64 * 1024;

/**
 * Resolves 'auto' from a head sample (up to 64 KB). BOM always wins; without
 * one, UTF-16 is inferred from zero-byte parity, then UTF-8 is validated with a
 * fatal decoder, then windows-1252 is assumed. Pure ASCII is reported as utf8
 * (byte-compatible and matches the historical default).
 */
export function resolveAutoEncoding(head: Buffer): EncodingId {
  const n = Math.min(head.length, SAMPLE_BYTES);
  if (n >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return 'utf8';
  if (n >= 2 && head[0] === 0xff && head[1] === 0xfe) return 'utf16le';
  if (n >= 2 && head[0] === 0xfe && head[1] === 0xff) return 'utf16be';
  if (n === 0) return 'utf8';

  // Zero-byte parity: ASCII-heavy UTF-16 has a zero high byte on every pair.
  const pairs = Math.floor(n / 2);
  if (pairs >= 4) {
    let evenZero = 0;
    let oddZero = 0;
    for (let i = 0; i + 1 < n; i += 2) {
      if (head[i] === 0) evenZero++;
      if (head[i + 1] === 0) oddZero++;
    }
    const hi = pairs * 0.6;
    const lo = pairs * 0.1;
    if (evenZero >= hi && oddZero <= lo) return 'utf16be';
    if (oddZero >= hi && evenZero <= lo) return 'utf16le';
  }

  // Binary fingerprint: NULs or a heavy share of control bytes are not text.
  // (UTF-16 was already excluded by the parity check above.)
  let nul = 0;
  let ctrl = 0;
  for (let i = 0; i < n; i++) {
    const b = head[i];
    if (b === 0) nul++;
    else if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0b && b !== 0x0c) ctrl++;
  }
  if (nul > 0 || ctrl > n * 0.1) return 'windows-1252';

  return looksLikeUtf8(head.subarray(0, n)) ? 'utf8' : 'windows-1252';
}

/** Fatal UTF-8 validation of a sample; a sequence split by the sample end is
 * retried with up to 3 trailing bytes dropped (never silently accepted). */
function looksLikeUtf8(sample: Buffer): boolean {
  for (let drop = 0; drop <= Math.min(3, sample.length); drop++) {
    const slice = drop === 0 ? sample : sample.subarray(0, sample.length - drop);
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(slice);
      return true;
    } catch {
      /* try a shorter sample — the tail may be a partial sequence */
    }
  }
  return false;
}

// ---- decoding ----

const DECODER_LABEL: Record<Exclude<TextEncoding, 'utf8' | 'utf16le' | 'utf16be'>, string> = {
  gbk: 'gbk',
  gb18030: 'gb18030',
  big5: 'big5',
  shift_jis: 'shift_jis',
  'euc-kr': 'euc-kr',
  'windows-1252': 'windows-1252',
  'iso-8859-1': 'iso-8859-1',
  ascii: 'windows-1252', // ASCII is a windows-1252 subset: high bytes stay visible
};

const decoders = new Map<string, TextDecoder>();

function legacyDecoder(id: Exclude<TextEncoding, 'utf8' | 'utf16le' | 'utf16be'>): TextDecoder {
  const label = DECODER_LABEL[id];
  let d = decoders.get(label);
  if (!d) {
    d = new TextDecoder(label);
    decoders.set(label, d);
  }
  return d;
}

/** TextDecoder label for any encoding (the searcher decodes chunks with it). */
export function textDecoderLabel(id: TextEncoding): string {
  switch (id) {
    case 'utf8':
      return 'utf-8';
    case 'utf16le':
      return 'utf-16le';
    case 'utf16be':
      return 'utf-16be';
    default:
      return DECODER_LABEL[id];
  }
}

/** Byte-swaps UTF-16 code units in a fresh buffer (BE ⇄ LE). */
function swap16(buf: Buffer): Buffer {
  const out = Buffer.from(buf);
  for (let i = 0; i + 1 < out.length; i += 2) {
    const b = out[i];
    out[i] = out[i + 1];
    out[i + 1] = b;
  }
  return out;
}

/**
 * Decodes bytes for display. Control characters are preserved verbatim (the
 * viewer is a file viewer, not a terminal); invalid sequences become U+FFFD.
 * Not streaming: line boundaries always fall on terminator bytes, so a
 * multi-byte sequence is never split by a per-line call.
 */
export function decodeTextRaw(buf: Buffer, id: TextEncoding): string {
  switch (id) {
    case 'utf8':
      return buf.toString('utf8');
    case 'utf16le':
      return buf.toString('utf16le');
    case 'utf16be':
      return swap16(buf).toString('utf16le');
    default:
      return legacyDecoder(id).decode(buf);
  }
}

// ---- encoding ----

export interface EncodeResult {
  buf: Buffer;
  /** True when the text could not be represented (buf then holds '?' bytes). */
  lossy: boolean;
}

/** windows-1252 code points that are not identity-mapped to bytes 0x80..0x9F. */
const CP1252_SPECIAL = new Map<number, number>([
  [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84], [0x2026, 0x85],
  [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88], [0x2030, 0x89], [0x0160, 0x8a],
  [0x2039, 0x8b], [0x0152, 0x8c], [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92],
  [0x201c, 0x93], [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
  [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b], [0x0153, 0x9c],
  [0x017e, 0x9e], [0x0178, 0x9f],
]);

function encodeSingleByte(text: string, map: (cp: number) => number | undefined): EncodeResult {
  const out = Buffer.allocUnsafe(text.length);
  let n = 0;
  let lossy = false;
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    const b = map(cp);
    if (b === undefined) {
      lossy = true;
      out[n++] = 0x3f; // '?'
    } else {
      out[n++] = b;
    }
  }
  return { buf: out.subarray(0, n), lossy };
}

/**
 * Encodes edited text back to the file's encoding. ASCII is always exact; the
 * CJK legacy pages only round-trip ASCII, everything else is reported lossy so
 * the caller can refuse the edit (`editEncodingUnsupported`).
 */
export function encodeText(text: string, id: TextEncoding): EncodeResult {
  switch (id) {
    case 'utf8':
      return { buf: Buffer.from(text, 'utf8'), lossy: false };
    case 'utf16le':
      return { buf: Buffer.from(text, 'utf16le'), lossy: false };
    case 'utf16be':
      return { buf: swap16(Buffer.from(text, 'utf16le')), lossy: false };
    case 'ascii':
      return encodeSingleByte(text, (cp) => (cp < 0x80 ? cp : undefined));
    case 'iso-8859-1':
      return encodeSingleByte(text, (cp) => (cp <= 0xff ? cp : undefined));
    case 'windows-1252':
      return encodeSingleByte(text, (cp) => {
        // 0x00..0xFF identity: TextDecoder maps undefined C1 bytes (0x81/0x8D/
        // 0x8F/0x90/0x9D) to the same code point; keeping identity here makes
        // decode→encode round-trip exact for every decoded line.
        if (cp <= 0xff) return cp;
        return CP1252_SPECIAL.get(cp);
      });
    default:
      // gbk / gb18030 / big5 / shift_jis / euc-kr: no encoder in Node — ASCII
      // is byte-identical in all of them, anything else is lossy.
      return encodeSingleByte(text, (cp) => (cp < 0x80 ? cp : undefined));
  }
}
