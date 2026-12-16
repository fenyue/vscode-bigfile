/**
 * Pure bottom status-bar text for the binary (hex) view (T8a), mirroring
 * hexfile's `updateStatus()` output. No DOM / vscode imports so unit tests and
 * the webview bundle share one definition.
 *
 * Segments are joined with three spaces: Size (with a "bytes" suffix below
 * 1 KiB), Encoding (auto appends the resolved option label in parentheses),
 * Row (1-based current row / total rows), Offset (focus byte, else cursor byte;
 * hex + decimal; omitted for an empty file) and Sel (only when an actual range
 * is selected: anchor != focus). The webview colors each segment's label/value
 * separately through textContent-assigned spans.
 */
import { formatFileSize } from './sizeFormat.js';

export interface BinaryStatusInput {
  size: number;
  /** Resolved encoding id shown uppercased (e.g. utf8 → UTF8). */
  encoding: string;
  /** Dropdown value: 'auto' appends the option label. */
  encodingSetting: string;
  /** Localized label of the current option (used when setting is auto). */
  encodingLabel: string | undefined;
  anchorByte: number;
  focusByte: number;
  cursorByte: number;
  /** Total hex rows in the grid (0 for an empty file). */
  totalRows: number;
  /** 1-based row of the focused/cursor byte (0 when the file is empty). */
  row: number;
}

export interface BinaryStatusLabels {
  size: string;
  encoding: string;
  offset: string;
  selection: string;
  bytes: string;
  row: string;
}

export type BinaryStatusSegmentKind = 'label' | 'value' | 'offset' | 'selection' | 'plain';

export interface BinaryStatusSegment {
  kind: BinaryStatusSegmentKind;
  text: string;
}

const SEP = '   ';

/** Structured status segments: labels vs values vs offset/selection accents. */
export function formatBinaryStatusSegments(
  input: BinaryStatusInput,
  labels: BinaryStatusLabels,
): BinaryStatusSegment[] {
  const segments: BinaryStatusSegment[] = [];
  const field = (label: string, value: string, kind: BinaryStatusSegmentKind): void => {
    if (segments.length > 0) segments.push({ kind: 'plain', text: SEP });
    segments.push({ kind: 'label', text: `${label}: ` });
    segments.push({ kind, text: value });
  };
  field(labels.size, `${formatFileSize(input.size)}${input.size < 1024 ? ` ${labels.bytes}` : ''}`, 'value');
  const autoLabel =
    input.encodingSetting === 'auto' && input.encodingLabel !== undefined && input.encodingLabel.length > 0
      ? ` (${input.encodingLabel})`
      : '';
  field(labels.encoding, `${input.encoding.toUpperCase()}${autoLabel}`, 'value');
  const totalRows = Number.isFinite(input.totalRows) && input.totalRows > 0 ? Math.floor(input.totalRows) : 0;
  const row =
    Number.isFinite(input.row) && input.row > 0
      ? Math.min(Math.floor(input.row), Math.max(1, totalRows))
      : 0;
  field(labels.row, `${row}/${totalRows}`, 'value');
  if (input.size > 0) {
    const cur = input.focusByte >= 0 ? input.focusByte : input.cursorByte;
    field(labels.offset, `0x${cur.toString(16).toUpperCase()} (${cur})`, 'offset');
  }
  if (input.anchorByte >= 0 && input.focusByte >= 0 && input.anchorByte !== input.focusByte) {
    const lo = Math.min(input.anchorByte, input.focusByte);
    const hi = Math.max(input.anchorByte, input.focusByte);
    field(
      labels.selection,
      `0x${lo.toString(16).toUpperCase()}..0x${hi.toString(16).toUpperCase()} (${hi - lo + 1})`,
      'selection',
    );
  }
  return segments;
}

/** Plain-text rendering (unit tests + cache comparison). */
export function formatBinaryStatus(input: BinaryStatusInput, labels: BinaryStatusLabels): string {
  return formatBinaryStatusSegments(input, labels)
    .map((s) => s.text)
    .join('');
}
