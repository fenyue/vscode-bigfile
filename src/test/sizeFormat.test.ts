import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatFileSize } from '../webview/sizeFormat.js';

// All expected strings verified against the actual ES2022 double math
// (1024-based division, toFixed(1)) — see task T1.
test('below 1 KiB: plain byte count, no parentheses', () => {
  assert.equal(formatFileSize(0), '0');
  assert.equal(formatFileSize(999), '999');
  assert.equal(formatFileSize(1023), '1023');
});

test('1 KiB boundary: switches to parenthesized KB', () => {
  assert.equal(formatFileSize(1024), '1024 (1.0 KB)');
});

test('KiB range example: no grouping separators in the byte count', () => {
  assert.equal(formatFileSize(10111), '10111 (9.9 KB)');
});

test('just below 1 MiB: stays in KB even when toFixed rounds up to 1024.0', () => {
  assert.equal(formatFileSize(1048575), '1048575 (1024.0 KB)');
});

test('1 MiB boundary: switches to MB', () => {
  assert.equal(formatFileSize(1048576), '1048576 (1.0 MB)');
});

test('MB range: 1024-based division with GB-style labels', () => {
  assert.equal(formatFileSize(123456789), '123456789 (117.7 MB)');
});

test('1 GiB boundary: switches to GB', () => {
  assert.equal(formatFileSize(1073741824), '1073741824 (1.0 GB)');
});

test('above 1 GiB: toFixed rounds up (1.05 GiB -> 1.1 GB)', () => {
  assert.equal(formatFileSize(1073741824 * 1.05), '1127428915.2 (1.1 GB)');
});

test('labels never use IEC spellings', () => {
  const s = formatFileSize(1073741824);
  assert.ok(!s.includes('KiB') && !s.includes('MiB') && !s.includes('GiB'), s);
});
