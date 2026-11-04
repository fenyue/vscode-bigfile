# Changelog

## 0.2.6 — 2026-11-04

### 改进（冒烟反馈）

- **命中关键字高亮改饱和橙黄**（`rgba(245,166,35,.45)`）：浅灰命中行上关键字
  一眼可辨；不再随主题高亮色变化。

## 0.2.5 — 2026-11-04

### 改进（冒烟反馈）

- **搜索对话框不再阻塞下方内容**：去掉全屏暗化黑罩，对话框层改为点击穿透
  （`pointer-events: none`，仅对话框自身接收点击）——对话框开着也能直接
  滚动、选择、复制下面的文本；位置从屏幕居中改为工具栏正下方（可拖动不变）。
- **命中行底色改中性浅灰**（`rgba(128,128,128,.16)`）：命中词仍保持较深的
  主题琥珀高亮，行浅词深更易定位。

## 0.2.4 — 2026-11-04

### 新增

- **Ctrl + 滚轮 / 触控板捏合缩放字号**：以光标所在行为锚点，缩放后不跳行。
  滚轮增量先按 `deltaMode` 归一为像素，再累积到 40 px 阈值才步进 1 px，
  触控板误触不会让字号乱跳；字号范围 8–40 px。
- **`Ctrl+=` / `Ctrl+-` / `Ctrl+0`**：放大 / 缩小 / 重置（重置 = 跟随主题编辑器字号）。
  只作用于查看器的行字号，不改工作台 `window.zoomLevel`；快捷键以
  `viewbigfileViewerFocused` 为条件注册，离开本视图即失效。
- **字号持久化**：缩放值写入 user 级 globalState（`viewbigfile.fontSize`），
  重开标签页或重启 VSCode 后保留；多个查看器标签之间同步。
- **键盘滚动**：内容区可点击聚焦（`#scroller tabindex="0"` + `:focus-visible` 焦点描边），
  方向键 / `PageUp` / `PageDown` 交原生滚动，`Home` / `End` 直接跳到首行 / 末行
  （包括 capped spacer 的超大文件）。
- **`Ctrl+A` 显式提示**：虚拟滚动下只能选中已渲染的可见行，此时弹出提示，
  不再静默产生不完整的复制内容。

### 修复

- 行高与字号同源：`.row` 的 `height` / `line-height` 与 fullwrap 的 `min-height`
  改为由 `applyRowMetrics()` 写入的 CSS 变量（`--row-h` / `--unit-row-h`），
  放大字号不再裁切文本，虚拟滚动映射也不会与视觉行高脱钩。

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
