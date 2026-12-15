/**
 * Pure hex-view formatting/parsing helpers. No vscode import; Buffer is the
 * only Node dependency, so this module is also bundled into the webview.
 */

/** Uppercase zero-padded hex offset, e.g. formatOffset(0x20, 8) → "00000020". */
export function formatOffset(offset: number, width: number): string {
  const hex = Math.max(0, Math.floor(offset)).toString(16).toUpperCase();
  return hex.padStart(width, '0');
}

/** HxD convention: printable ASCII 0x20..0x7E renders itself, anything else '.' */
export function asciiChar(byte: number): string {
  return byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.';
}

export function asciiColumn(bytes: Buffer): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += asciiChar(bytes[i]);
  return out;
}

/**
 * Parse user hex input. Accepts "DE AD", "deadbeef", "0xDE,0xAD", mixed
 * spaces/commas and mixed case. Every token (after an optional 0x/0X prefix)
 * must be non-empty hex; the concatenated digit count must be even.
 * Returns null for empty/whitespace-only input, odd digit counts or any
 * non-hex character.
 */
export function parseHexInput(text: string): Buffer | null {
  if (typeof text !== 'string') return null;
  const tokens = text.split(/[\s,]+/).filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  let digits = '';
  for (const token of tokens) {
    const body = token.length >= 2 && token[0] === '0' && (token[1] === 'x' || token[1] === 'X')
      ? token.slice(2)
      : token;
    if (body.length === 0) return null;
    if (!/^[0-9a-fA-F]+$/.test(body)) return null;
    digits += body;
  }
  if (digits.length === 0 || digits.length % 2 !== 0) return null;
  const out = Buffer.alloc(digits.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(digits.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Uppercase hex with an optional separator, e.g. bytesToHex(buf, ' ') → "DE AD". */
export function bytesToHex(bytes: Buffer, separator = ''): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    if (i > 0) out += separator;
    out += bytes[i].toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

/**
 * Parse a user offset: decimal ("16"), 0x-prefixed hex ("0x10"), or a number
 * with a binary-size suffix — K/KB, M/MB, G/GB, case-insensitive ("1kb",
 * "2MB", "3G"). Negative, fractional, empty or unrecognized input → null.
 * Results must stay within safe integers (offsets travel as `number`).
 */
export function parseOffsetInput(text: string): number | null {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (t.length === 0) return null;
  if (t.startsWith('-')) return null;
  const hex = /^0[xX]([0-9a-fA-F]+)$/.exec(t);
  if (hex) {
    const v = parseInt(hex[1], 16);
    return Number.isSafeInteger(v) ? v : null;
  }
  const dec = /^(\d+)([kKmMgG])[bB]?$/.exec(t) ?? /^(\d+)$/.exec(t);
  if (!dec) return null;
  const value = parseInt(dec[1], 10);
  if (!Number.isSafeInteger(value)) return null;
  const suffix = dec.length > 2 ? dec[2]!.toLowerCase() : undefined;
  const mult =
    suffix === 'k' ? 1024 : suffix === 'm' ? 1024 * 1024 : suffix === 'g' ? 1024 * 1024 * 1024 : 1;
  const result = value * mult;
  return Number.isSafeInteger(result) ? result : null;
}
