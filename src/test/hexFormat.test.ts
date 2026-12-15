import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  asciiColumn,
  bytesToHex,
  formatOffset,
  parseHexInput,
  parseOffsetInput,
} from '../hexFormat.js';

test('formatOffset: uppercase, zero-padded to width, never truncated', () => {
  assert.equal(formatOffset(0x20, 8), '00000020');
  assert.equal(formatOffset(0, 8), '00000000');
  assert.equal(formatOffset(0xdeadbeef, 8), 'DEADBEEF');
  assert.equal(formatOffset(0x1234, 2), '1234'); // wider than width → keep full digits
  assert.equal(formatOffset(4294967296 + 5, 8), '100000005'); // >2^32 stays exact (number chain)
});

test('asciiColumn: printable 0x20..0x7E renders itself, everything else "."', () => {
  assert.equal(asciiColumn(Buffer.from([0x1f, 0x20, 0x41, 0x7e, 0x7f])), '. A~.');
  assert.equal(asciiColumn(Buffer.from([0x00])), '.');
  assert.equal(asciiColumn(Buffer.from([0xe4, 0xbd, 0xa0])), '...'); // UTF-8 中文 bytes → dots
  assert.equal(asciiColumn(Buffer.alloc(0)), '');
});

test('parseHexInput: accepted forms', () => {
  assert.ok(Buffer.from([0xde, 0xad]).equals(parseHexInput('DE AD')!));
  assert.ok(Buffer.from([0xde, 0xad, 0xbe, 0xef]).equals(parseHexInput('deadbeef')!));
  assert.ok(Buffer.from([0xde, 0xad]).equals(parseHexInput('0xDE,0xAD')!));
  assert.ok(Buffer.from([0xde, 0xad, 0xbe, 0xef]).equals(parseHexInput('0xde 0xAD be ef')!));
  assert.ok(Buffer.from([0x12, 0x34, 0x56]).equals(parseHexInput('12 34 56')!));
  assert.ok(Buffer.from([0xff]).equals(parseHexInput('  FF  ')!));
  assert.ok(Buffer.from([0x0a]).equals(parseHexInput('0x0a')!));
  assert.ok(Buffer.from([0xa1, 0xb2, 0xc3, 0xd4]).equals(parseHexInput('A1b2C3d4')!));
});

test('parseHexInput: rejected forms → null', () => {
  assert.equal(parseHexInput(''), null); // empty
  assert.equal(parseHexInput('   '), null); // whitespace only
  assert.equal(parseHexInput('D'), null); // odd digit count (single)
  assert.equal(parseHexInput('de a'), null); // odd total digits across tokens
  assert.equal(parseHexInput('abc'), null); // odd
  assert.equal(parseHexInput('0xZZ'), null); // non-hex letters
  assert.equal(parseHexInput('de ad zz'), null);
  assert.equal(parseHexInput('0x'), null); // bare prefix, no digits
  assert.equal(parseHexInput('0x,0x'), null);
  assert.equal(parseHexInput('de-ad'), null); // '-' is not a valid separator/char
});

test('bytesToHex: uppercase with optional separator', () => {
  assert.equal(bytesToHex(Buffer.from([0xde, 0xad, 0xbe, 0xef])), 'DEADBEEF');
  assert.equal(bytesToHex(Buffer.from([0xde, 0xad, 0xbe, 0xef]), ' '), 'DE AD BE EF');
  assert.equal(bytesToHex(Buffer.from([0x00, 0x0f, 0xa5])), '000FA5');
  assert.equal(bytesToHex(Buffer.alloc(0)), '');
});

test('parseOffsetInput: decimal, 0x hex, K/M/G suffixes (case-insensitive)', () => {
  assert.equal(parseOffsetInput('16'), 16);
  assert.equal(parseOffsetInput('  16  '), 16);
  assert.equal(parseOffsetInput('0x10'), 16);
  assert.equal(parseOffsetInput('0XFF'), 255);
  assert.equal(parseOffsetInput('0xff'), 255);
  assert.equal(parseOffsetInput('1kb'), 1024);
  assert.equal(parseOffsetInput('1KB'), 1024);
  assert.equal(parseOffsetInput('1k'), 1024);
  assert.equal(parseOffsetInput('2MB'), 2 * 1024 * 1024);
  assert.equal(parseOffsetInput('2m'), 2 * 1024 * 1024);
  assert.equal(parseOffsetInput('3G'), 3 * 1024 * 1024 * 1024); // > 2^31, stays exact
  assert.equal(parseOffsetInput('3GB'), 3 * 1024 * 1024 * 1024);
  assert.equal(parseOffsetInput('0'), 0);
});

test('parseOffsetInput: rejected forms → null', () => {
  assert.equal(parseOffsetInput('-1'), null); // negative
  assert.equal(parseOffsetInput('-0x10'), null);
  assert.equal(parseOffsetInput('abc'), null);
  assert.equal(parseOffsetInput('1.5'), null); // fractional
  assert.equal(parseOffsetInput('1.5K'), null);
  assert.equal(parseOffsetInput(''), null);
  assert.equal(parseOffsetInput('   '), null);
  assert.equal(parseOffsetInput('0x'), null); // bare prefix
  assert.equal(parseOffsetInput('10x20'), null);
  assert.equal(parseOffsetInput('12 34'), null); // embedded space
  assert.equal(parseOffsetInput('9999999999999999G'), null); // beyond safe integers
});
