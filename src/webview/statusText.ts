/**
 * Pure bottom status-bar text for the binary (hex) view (T8a), mirroring
 * hexfile's `updateStatus()` output. No DOM / vscode imports so unit tests and
 * the webview bundle share one definition.
 *
 * Parts are joined with three spaces: Size (with a "bytes" suffix below 1 KiB),
 * Encoding (auto appends the resolved option label in parentheses), Offset
 * (focus byte, else cursor byte; omitted for an empty file) and Sel (only when
 * an actual range is selected: anchor != focus).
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
}

export interface BinaryStatusLabels {
  size: string;
  encoding: string;
  offset: string;
  selection: string;
  bytes: string;
}

export function formatBinaryStatus(input: BinaryStatusInput, labels: BinaryStatusLabels): string {
  const parts: string[] = [];
  parts.push(`${labels.size}: ${formatFileSize(input.size)}${input.size < 1024 ? ` ${labels.bytes}` : ''}`);
  const autoLabel =
    input.encodingSetting === 'auto' && input.encodingLabel !== undefined && input.encodingLabel.length > 0
      ? ` (${input.encodingLabel})`
      : '';
  parts.push(`${labels.encoding}: ${input.encoding.toUpperCase()}${autoLabel}`);
  if (input.size > 0) {
    const cur = input.focusByte >= 0 ? input.focusByte : input.cursorByte;
    parts.push(`${labels.offset}: 0x${cur.toString(16).toUpperCase()}`);
  }
  if (input.anchorByte >= 0 && input.focusByte >= 0 && input.anchorByte !== input.focusByte) {
    const lo = Math.min(input.anchorByte, input.focusByte);
    const hi = Math.max(input.anchorByte, input.focusByte);
    parts.push(
      `${labels.selection}: 0x${lo.toString(16).toUpperCase()}..0x${hi.toString(16).toUpperCase()} (${hi - lo + 1})`,
    );
  }
  return parts.join('   ');
}
