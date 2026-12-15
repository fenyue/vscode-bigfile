/**
 * Pure file-size formatting for the status bar (no vscode import, unit-tested).
 *
 * Shows the exact byte count first (no grouping separators), followed by a
 * 1024-based approximation in parentheses. Labels use the familiar KB/MB/GB
 * spellings even though the divisor is 1024 — never KiB/MiB. Below 1 KiB the
 * raw count is the exact size, so no parentheses. One decimal place covers
 * the useful range; toFixed rounds, so a value just under a unit boundary
 * (1048575 → "1024.0 KB") deliberately stays in the smaller unit.
 */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return String(bytes);
  if (bytes >= 1024 ** 3) return `${bytes} (${(bytes / 1024 ** 3).toFixed(1)} GB)`;
  if (bytes >= 1024 ** 2) return `${bytes} (${(bytes / 1024 ** 2).toFixed(1)} MB)`;
  return `${bytes} (${(bytes / 1024).toFixed(1)} KB)`;
}
