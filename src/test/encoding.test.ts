import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeTextDisplay,
  decodeTextRaw,
  decodeToByteCells,
  encodeText,
  encodingOptions,
  isUtf16,
  newlineStep,
  parseEncodingSetting,
  resolveAutoEncoding,
  textDecoderLabel,
} from '../encoding.js';

/** 中文 in GBK (no encoder ships with Node — these are the canonical bytes). */
const GBK_ZHONGWEN = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
/** 你好 in GBK. */
const GBK_NIHAO = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);

test('resolveAutoEncoding: BOM wins over any heuristic', () => {
  assert.equal(resolveAutoEncoding(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x')])), 'utf8');
  assert.equal(resolveAutoEncoding(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('x', 'utf16le')])), 'utf16le');
  assert.equal(resolveAutoEncoding(Buffer.from([0xfe, 0xff, 0x00, 0x61])), 'utf16be');
});

test('resolveAutoEncoding: BOM-less UTF-16 by zero-byte parity', () => {
  const le = Buffer.from('alpha\nbeta\ngamma\n', 'utf16le');
  const be = Buffer.from(le);
  for (let i = 0; i + 1 < be.length; i += 2) {
    const b = be[i];
    be[i] = be[i + 1];
    be[i + 1] = b;
  }
  assert.equal(resolveAutoEncoding(le), 'utf16le');
  assert.equal(resolveAutoEncoding(be), 'utf16be');
});

test('resolveAutoEncoding: plain ASCII and valid UTF-8 resolve to utf8', () => {
  assert.equal(resolveAutoEncoding(Buffer.from('plain text, no BOM\nsecond line\n')), 'utf8');
  assert.equal(resolveAutoEncoding(Buffer.from('中文 UTF-8 文本\nдругая строка\n', 'utf8')), 'utf8');
  assert.equal(resolveAutoEncoding(Buffer.alloc(0)), 'utf8');
});

test('resolveAutoEncoding: GBK / binary samples fall back to windows-1252', () => {
  const gbk = Buffer.concat([GBK_ZHONGWEN, Buffer.from('\n', 'latin1'), GBK_NIHAO, Buffer.from('\n', 'latin1')]);
  assert.equal(resolveAutoEncoding(gbk), 'windows-1252');
  // a control-byte-heavy sample is never mistaken for UTF-8 text
  assert.equal(resolveAutoEncoding(Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08])), 'windows-1252');
});

test('decodeTextRaw decodes each encoding and keeps control characters verbatim', () => {
  assert.equal(decodeTextRaw(GBK_ZHONGWEN, 'gbk'), '中文');
  assert.equal(decodeTextRaw(GBK_NIHAO, 'gb18030'), '你好');
  assert.equal(decodeTextRaw(GBK_ZHONGWEN, 'windows-1252'), 'ÖÐÎÄ');
  assert.equal(decodeTextRaw(Buffer.from('hi', 'utf8'), 'utf8'), 'hi');
  assert.equal(decodeTextRaw(Buffer.from('AB', 'utf16le'), 'utf16le'), 'AB');
  assert.equal(decodeTextRaw(Buffer.from([0x00, 0x41, 0x00, 0x42]), 'utf16be'), 'AB');
  // no '.' substitution for control characters (unlike a hexdump text column)
  assert.equal(decodeTextRaw(Buffer.from('a\tb\x01c', 'latin1'), 'utf8'), 'a\tb\x01c');
  assert.equal(decodeTextRaw(Buffer.from([0x41, 0x09, 0x42]), 'ascii'), 'A\tB');
});

test('encodeText round-trips what it claims and flags lossy text', () => {
  const u8 = encodeText('中文 abc', 'utf8');
  assert.equal(u8.lossy, false);
  assert.deepEqual(u8.buf, Buffer.from('中文 abc', 'utf8'));

  const le = encodeText('AB', 'utf16le');
  assert.equal(le.lossy, false);
  assert.deepEqual([...le.buf], [0x41, 0x00, 0x42, 0x00]);

  const be = encodeText('AB', 'utf16be');
  assert.equal(be.lossy, false);
  assert.deepEqual([...be.buf], [0x00, 0x41, 0x00, 0x42]);
  assert.equal(decodeTextRaw(be.buf, 'utf16be'), 'AB');

  // windows-1252 map, including the 0x80..0x9F specials
  const euro = encodeText('€ 5', 'windows-1252');
  assert.equal(euro.lossy, false);
  assert.deepEqual([...euro.buf], [0x80, 0x20, 0x35]);
  // undefined C1 bytes decode to themselves; encoding must keep identity too
  for (const b of [0x81, 0x8d, 0x8f, 0x90, 0x9d]) {
    const s = decodeTextRaw(Buffer.from([b]), 'windows-1252');
    const r = encodeText(s, 'windows-1252');
    assert.equal(r.lossy, false, `byte 0x${b.toString(16)} must not be lossy`);
    assert.deepEqual([...r.buf], [b], `byte 0x${b.toString(16)} must round-trip`);
  }

  assert.equal(encodeText('é', 'iso-8859-1').lossy, false);
  assert.deepEqual([...encodeText('é', 'iso-8859-1').buf], [0xe9]);

  // ASCII-only text stays exact in every legacy page; anything else is lossy
  const gbkAscii = encodeText('plain ascii', 'gbk');
  assert.equal(gbkAscii.lossy, false);
  assert.deepEqual([...gbkAscii.buf], [...Buffer.from('plain ascii', 'latin1')]);
  assert.equal(encodeText('中文', 'gbk').lossy, true);
  assert.equal(encodeText('中文', 'big5').lossy, true);
  assert.equal(encodeText('é', 'ascii').lossy, true);
});

test('newlineStep / isUtf16 / parseEncodingSetting', () => {
  assert.equal(newlineStep('utf16le'), 2);
  assert.equal(newlineStep('utf16be'), 2);
  for (const id of ['auto', 'utf8', 'gbk', 'gb18030', 'big5', 'shift_jis', 'euc-kr', 'windows-1252', 'iso-8859-1', 'ascii'] as const) {
    assert.equal(newlineStep(id), 1, `step(${id})`);
  }
  assert.equal(isUtf16('utf16le'), true);
  assert.equal(isUtf16('auto'), false);
  assert.equal(isUtf16('gbk'), false);
  assert.equal(parseEncodingSetting('gbk'), 'gbk');
  assert.equal(parseEncodingSetting('bogus'), 'auto');
  assert.equal(parseEncodingSetting(undefined), 'auto');
  assert.equal(textDecoderLabel('gbk'), 'gbk');
  assert.equal(textDecoderLabel('utf8'), 'utf-8');
  assert.equal(textDecoderLabel('ascii'), 'windows-1252');
});

test('encodingOptions: every id present, auto first, labels usable', () => {
  const opts = encodingOptions('自动');
  assert.deepEqual(
    opts.map((o) => o.id),
    [
      'auto', 'utf8', 'utf16le', 'utf16be', 'gbk', 'gb18030', 'big5',
      'shift_jis', 'euc-kr', 'windows-1252', 'iso-8859-1', 'ascii',
    ],
  );
  assert.equal(opts[0].label, '自动');
  assert.equal(new Set(opts.map((o) => o.id)).size, opts.length, 'ids are unique');
  for (const o of opts) assert.ok(o.label.length > 0, `label for ${o.id}`);
  JSON.stringify(opts); // must be postMessage-serializable
});

// ---- hex binary-mode byte cells (decodeToByteCells / decodeTextDisplay) ----

test('decodeToByteCells: GBK puts each character on its first byte cell', () => {
  assert.deepEqual(decodeToByteCells(GBK_ZHONGWEN, 'gbk'), ['中', '', '文', '']);
});

test('decodeToByteCells: utf8 multi-byte straddling a row boundary stays intact', () => {
  const buf = Buffer.alloc(32, 0x41); // 'A' run
  Buffer.from('你', 'utf8').copy(buf, 15); // occupies 15,16,17
  const cells = decodeToByteCells(buf, 'utf8');
  assert.equal(cells[14], 'A');
  assert.equal(cells[15], '你', 'character sits on its first byte');
  assert.equal(cells[16], '');
  assert.equal(cells[17], '');
  assert.equal(cells.slice(0, 16).filter((c) => c !== '').length, 16, 'row 0 is fully populated');
});

test('decodeToByteCells: utf8 BOM bytes yield empty cells, content unshifted', () => {
  const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('A')]);
  assert.deepEqual(decodeToByteCells(buf, 'utf8'), ['', '', '', 'A']);
});

test('decodeToByteCells: utf16le BOM, ASCII and a surrogate pair land on first byte cells', () => {
  const ascii = Buffer.from('\ufeffHi', 'utf16le'); // BOM + "Hi"
  const cells = decodeToByteCells(ascii, 'utf16le');
  assert.equal(cells[0], '');
  assert.equal(cells[1], '');
  assert.equal(cells[2], 'H');
  assert.equal(cells[3], '');
  assert.equal(cells[4], 'i');

  const emoji = Buffer.from('\ufeff\u{1F600}', 'utf16le'); // BOM + 😀
  const ecells = decodeToByteCells(emoji, 'utf16le');
  assert.equal(ecells[2], '\u{1F600}', 'whole surrogate pair in one cell');
  assert.equal(ecells[2].length, 2, 'kept as two code units');
  for (const i of [3, 4, 5]) assert.equal(ecells[i], '', `byte ${i} is a continuation`);
});

test('decodeToByteCells: ASCII high bytes dot out, Latin-1 stays byte-true', () => {
  assert.deepEqual(decodeToByteCells(Buffer.from([0x41, 0x80, 0xe9]), 'ascii'), ['A', '.', '.']);
  // 0x80 is U+0080 (C1 → dot) in Latin-1 but € in windows-1252 — proves the split
  assert.deepEqual(decodeToByteCells(Buffer.from([0x41, 0x80, 0xe9]), 'iso-8859-1'), ['A', '.', 'é']);
  assert.deepEqual(decodeToByteCells(Buffer.from([0x80]), 'windows-1252'), ['€']);
});

test('decodeToByteCells: auto resolves control-heavy bytes through windows-1252', () => {
  const buf = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
  assert.deepEqual(decodeToByteCells(buf, 'auto'), new Array<string>(8).fill('.'));
});

test('decodeToByteCells: utf8 text keeps printable bytes, a tab cell renders as a dot', () => {
  assert.deepEqual(decodeToByteCells(Buffer.from('a\tb', 'utf8'), 'utf8'), ['a', '.', 'b']);
});

test('decodeTextDisplay: control characters become dots, printables stay', () => {
  assert.equal(
    decodeTextDisplay(Buffer.from([0x00, 0x1f, 0x20, 0x7e, 0x7f]), 'windows-1252'),
    '.. ~.',
  );
  assert.equal(decodeTextDisplay(Buffer.from('中文', 'utf8'), 'utf8'), '中文');
});

test('decodeTextDisplay: ASCII high bytes dot out; utf16le BOM is stripped', () => {
  assert.equal(decodeTextDisplay(Buffer.from([0x41, 0x80]), 'ascii'), 'A.');
  assert.equal(decodeTextDisplay(Buffer.from([0x41, 0x80]), 'iso-8859-1'), 'A.', 'U+0080 is a C1 control → dot');
  assert.equal(decodeTextDisplay(Buffer.from('\ufeffHi', 'utf16le'), 'utf16le'), 'Hi');
});
