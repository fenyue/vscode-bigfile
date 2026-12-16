import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBinaryStatus, formatBinaryStatusSegments } from '../webview/statusText.js';

const labels = {
  size: 'Size',
  encoding: 'Encoding',
  offset: 'Offset',
  selection: 'Sel',
  bytes: 'bytes',
  row: 'Row',
};

test('formatBinaryStatus renders Size (<1KiB bytes suffix) + Encoding + Row + Offset', () => {
  const small = formatBinaryStatus(
    {
      size: 100,
      encoding: 'utf8',
      encodingSetting: 'auto',
      encodingLabel: 'Auto',
      anchorByte: -1,
      focusByte: -1,
      cursorByte: 0,
      totalRows: 7,
      row: 1,
    },
    labels,
  );
  assert.equal(small, 'Size: 100 bytes   Encoding: UTF8 (Auto)   Row: 1/7   Offset: 0x0 (0)');

  const large = formatBinaryStatus(
    {
      size: 10111,
      encoding: 'utf8',
      encodingSetting: 'utf8',
      encodingLabel: 'UTF-8',
      anchorByte: -1,
      focusByte: 34,
      cursorByte: 0,
      totalRows: 632,
      row: 3,
    },
    labels,
  );
  assert.equal(large, 'Size: 10111 (9.9 KB)   Encoding: UTF8   Row: 3/632   Offset: 0x22 (34)');
});

test('formatBinaryStatus focus wins over cursor and Sel appears only for a range', () => {
  const sel = formatBinaryStatus(
    {
      size: 300,
      encoding: 'windows-1252',
      encodingSetting: 'windows-1252',
      encodingLabel: 'Windows 1252',
      anchorByte: 3,
      focusByte: 0x2e,
      cursorByte: 9,
      totalRows: 19,
      row: 3,
    },
    labels,
  );
  assert.equal(
    sel,
    'Size: 300 bytes   Encoding: WINDOWS-1252   Row: 3/19   Offset: 0x2E (46)   Sel: 0x3..0x2E (44)',
  );

  const collapsed = formatBinaryStatus(
    {
      size: 300,
      encoding: 'utf8',
      encodingSetting: 'auto',
      encodingLabel: undefined,
      anchorByte: 5,
      focusByte: 5,
      cursorByte: 7,
      totalRows: 19,
      row: 1,
    },
    labels,
  );
  assert.equal(collapsed, 'Size: 300 bytes   Encoding: UTF8   Row: 1/19   Offset: 0x5 (5)');
  assert.ok(!collapsed.includes('Sel:'));
});

test('formatBinaryStatus omits Offset for an empty file', () => {
  const empty = formatBinaryStatus(
    {
      size: 0,
      encoding: 'utf8',
      encodingSetting: 'auto',
      encodingLabel: 'Auto',
      anchorByte: 0,
      focusByte: 0,
      cursorByte: 0,
      totalRows: 0,
      row: 0,
    },
    labels,
  );
  assert.equal(empty, 'Size: 0 bytes   Encoding: UTF8 (Auto)   Row: 0/0');
});

test('formatBinaryStatusSegments labels vs values vs offset/selection accents', () => {
  const segments = formatBinaryStatusSegments(
    {
      size: 300,
      encoding: 'utf8',
      encodingSetting: 'auto',
      encodingLabel: undefined,
      anchorByte: 3,
      focusByte: 0x2e,
      cursorByte: 9,
      totalRows: 19,
      row: 3,
    },
    labels,
  );
  const kinds = new Set(segments.map((s) => s.kind));
  assert.ok(kinds.has('label') && kinds.has('value') && kinds.has('offset') && kinds.has('selection'));
  assert.equal(segments.find((s) => s.kind === 'offset')?.text, '0x2E (46)');
  assert.equal(segments.find((s) => s.kind === 'selection')?.text, '0x3..0x2E (44)');
  assert.ok(segments.filter((s) => s.kind === 'label').every((s) => s.text.endsWith(': ')));
  assert.equal(
    formatBinaryStatus(
      {
        size: 300,
        encoding: 'utf8',
        encodingSetting: 'auto',
        encodingLabel: undefined,
        anchorByte: 3,
        focusByte: 0x2e,
        cursorByte: 9,
        totalRows: 19,
        row: 3,
      },
      labels,
    ),
    segments.map((s) => s.text).join(''),
  );
});
