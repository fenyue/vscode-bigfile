# Changelog

## 0.2.3 — 2026-11-04

### Fixed

- Wrap mode now renders every line at its **natural height** for files up to
  10,000 lines: a short line is one 18 px row, and a long line takes exactly
  the wrapped height it needs. This removes the huge blank gaps caused by the
  uniform maxLineDisplayChars row height. Larger files keep the fixed-height
  virtual model, now sized from the longest line discovered by the background
  scan (`maxLineBytes`) instead of the configured display cap.
- The Wrap toggle's active state is a filled button instead of the thick
  generic outline.

## 0.2.2 — 2026-11-03

### Fixed

- Wrap mode actually wraps now: the content cell is a flex item, so it needs
  `min-width: 0` to shrink to the row width — without it the cell expanded to
  the unbroken line width and the text stayed on one line.

### Changed

- `viewbigfile.wordWrap` defaults to `true`; the toolbar **Wrap** button turns
  wrap off and restores the horizontal scrollbar.

## 0.2.1 — 2026-11-03

### Added

- **Horizontal scrollbar**: long lines are no longer clipped; the scroll range
  grows to the widest rendered line and the line-number gutter stays pinned on
  the left.
- **Word wrap** (toolbar button, `viewbigfile.wordWrap`): wraps long lines in a
  fixed-height row derived from the viewport and `maxLineDisplayChars`;
  `viewbigfile.wrapLines` pins the visual-line budget (`0` = auto).

### Fixed

- A long line previously vanished at the right edge with no way to reach it.

## 0.2.0 — 2026-11-03

### Added

- Encoding dropdown (auto-detect + UTF-8, UTF-16LE/BE, GBK, GB18030, Big5,
  Shift-JIS, EUC-KR, Windows-1252, ISO-8859-1, ASCII). ASCII-compatible
  encodings swap the decoder in place; a newline-grid change (UTF-16 LE↔BE or
  1-byte↔2-byte) rebuilds the line index. Dirty sessions refuse the switch so
  pending patches are never re-interpreted.
- Per-line syntax highlighting for JavaScript/TypeScript, JSON, C/C++, Python,
  shell, Go, Rust, Java, SQL, YAML, INI, markup, CSS and Markdown, plus
  timestamp/log-level coloring in `.log` files (`viewbigfile.syntaxHighlight`).
- Tab width follows `editor.tabSize` via CSS `tab-size` (display only; the file
  is never rewritten with expanded spaces).
- Find and Go-to-line moved into a self-drawn, screen-centered, draggable
  dialog; transient messages use a centered draggable toast.
- Legacy encodings are searchable in the decoded domain, including CJK needles
  and case-insensitive matches.

### Fixed

- Display-truncated lines are no longer editable — committing the visible
  slice would have deleted the rest of the real line.
- `viewbigfile.encoding` changes are applied to already-open panels (no startup
  config snapshot).
- An encoding switch during a live index scan rebuilds the indexer instead of
  mutating a running scanner.

### Performance (measured)

- Synthetic 1 GiB log (8.46 M lines): open 2.4 ms, first paint 0.6 ms, full
  line index 2.97 s, 100 random 60-line windows 86 ms, full-file search
  0.46 s (120 hits).
- 12.4 GB VM disk image (100.5 M lines): index 106.2 s, random windows
  122 ms, full-file search 16.8 s (0 hits).
- 53.3 GB VM disk image (425.9 M lines): index 427.3 s, random windows
  241 ms, full-file search 265.0 s (0 hits).
Environment: Windows 11, AMD Ryzen 7 7840HS, NVMe SSD (`F:`), Node 26.4.0,
VSCode 1.144.0. Search is a cold full scan for a needle that does not occur.

## 0.1.0 — 2026-11-03

### Performance (measured: 1 GiB text, 8.46 M lines, local NVMe)

- Open to first paint <5 ms (positioned read, nothing is fully loaded);
  background full line index ~3.0 s; 100 random 60-line windows ~82 ms;
  rare-token whole-file search ~0.52 s.

### Added

- Initial release: open multi-gigabyte text/log files with positioned reads,
  a bounded LRU window cache, virtualized scrolling over a capped spacer and a
  background streaming line index (`\n`, `\r\n`, lone `\r`; UTF-8 / UTF-16LE /
  UTF-16BE with BOM detection).
- Streaming whole-file search with progress, case toggle (UTF-8), next /
  previous hit navigation and jump-to-hit.
- Go to line (Ctrl+G), search keybindings (Ctrl+F, F3, Shift+F3) scoped to the
  viewer via context keys.
- Opt-in line editing with an explicit confirmation: same-length lines patch
  in place, length-changing lines rewrite the file through a temp file +
  rename; saves are refused when the file changed on disk (size/mtime check).
- Big-file prompt when the built-in editor opens a file above
  `viewbigfile.autoOpenThresholdMB`.
- English and Chinese UI; settings `viewbigfile.autoOpenThresholdMB` and
  `viewbigfile.maxLineDisplayChars` hot-reload without a window reload.
