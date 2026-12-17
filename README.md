# Big File Viewer

Open huge text and log files — gigabytes — without loading them into memory.
Built for the files the built-in editor chokes on: multi-gigabyte logs, exports
and data dumps.

## Features

- **Instant open** — the viewer reads only the bytes it renders; nothing is
  loaded wholesale.
- **Binary (hex) view** — open any file as fixed-size hex rows (offset column,
  hex bytes, ASCII column) via "Open as Binary (Hex)" in the explorer/editor
  context menu, the editor title bar or the command palette. Columns per row
  follow `viewbigfile.binary.bytesPerRow` (8/16/32, default 16); grouping
  follows `viewbigfile.binary.bytesPerGroup` (bytes per group: 1, 2, 4 or 8,
  default 1 — a wider gap separates groups in the hex column). The toolbar
  adds Copy Hex / Copy Text buttons (also commands
  `viewbigfile.copyHex` / `viewbigfile.copyText`), an Encoding label and an
  Editing / Unsaved mode badge (no read-only badge is shown); a bottom status
  bar shows Size, Encoding, the current row (`Row r/n`), Offset (hex and
  decimal) and the selected byte range. Find accepts hex byte strings when the
  `Hex bytes` box is checked (otherwise text in the current encoding); hits
  highlight per byte. In edit mode, typing hex nibbles (hex zone) or printable
  characters (ASCII zone) overwrites bytes; `Ctrl+C`/`Ctrl+X`/`Ctrl+V` copy the
  byte string or the decoded content, cut (overwrite `0x00`, length never
  changes) and paste at the selection. Saving patches the bytes in place and
  goes through the same backup prompt as the text view.
- **Mode switch button (text ⇄ hex)** — the toolbar button before **Search**
  switches the current tab between the text and hex views in place (label
  **Hex view** in text mode, **Text view** in binary mode), as do the
  commands `viewbigfile.toggleMode`, `viewbigfile.switchToText` and
  `viewbigfile.switchToBinary`. The same viewer panel and tab position stay
  open; its resources, listeners, webview and title (`HEX — file.log` /
  `file.log`) are rebuilt for the new mode. Your place is kept by byte
  offset: text line start → hex row `floor(offset / bytesPerRow)` and hex row
  start → the text line containing that offset (binary search once the lines
  arrive). While the background line index is still scanning and the target
  offset lies beyond the scanned prefix, the text view first jumps to a
  sample-based estimated line and shows `indexing — position is estimated`,
  then corrects once after the scan finishes unless you have scrolled in the
  meantime; offsets already inside the scanned prefix land exactly with no
  correction. If there are unsaved edits, a confirmation offers **Save and
  Switch**, **Discard Changes and Switch** or **Cancel**; a failed save or
  Cancel keeps the current mode and its edits, a running replace-all blocks
  the switch with a notice, and any failure during the switch rolls back to
  the old mode (the old webview is re-initialized at the same offset and its
  search hits/highlights are replayed, but the active hit marker and
  selection/cursor state reset). Round trips between text and hex return to
  the same text line even when its start is not row-aligned; an estimated
  landing (index still scanning or post-save line start unknown) is labelled
  `indexing — position is estimated` and never reported as an exact offset or
  a made-up zero.
- **Search & replace (text view)** — whole-file streaming search with
  progress, plus single/all replace from the Find dialog; replace-all re-scans
  in rounds and never touches lines you edited by hand.
- **Virtualized scrolling** — 40-million-line files scroll smoothly. Row
  positions map onto a capped spacer height, so the Chromium scroll clamp
  (~33.5M px) is never a limit. Rows are kept in line order across scroll
  round-trips; unchanged rows are not rebuilt on scroll, and a non-empty
  selection keeps its endpoint rows and is restored by (line, character
  offset) across re-layouts and horizontal scroll.
- **Background line index** — a one-pass streaming scan counts lines and
  samples line offsets; while it runs you already see content and an estimated
  line count.
- **Streaming search (Ctrl+F)** — whole-file search with progress, case
  toggle, next/previous hit navigation (F3 / Shift+F3) and jump-to-hit.
  UTF-8 files support case-insensitive search; UTF-16 files are searched in
  the byte-exact domain (case-sensitive only).
- **Go to line (Ctrl+G)** — 1-based line jump; the binary view jumps to a byte
  offset instead (decimal, `0x` hex, `K`/`M`/`G` suffixes).
- **Encoding support** — auto-detect (BOM + 64 KB sample) or choose UTF-8,
  UTF-16LE/BE, GBK, GB18030, Big5, Shift-JIS, EUC-KR, Windows-1252,
  ISO-8859-1 or ASCII from the toolbar. ASCII-compatible encodings keep the
  same 0x0A line grid; a UTF-16 endianness or 1-byte↔2-byte switch rebuilds
  the line index automatically. Legacy CJK encodings
  decode for viewing and search, and accept ASCII-only line edits (Node ships
  no encoder for those code pages).
- **Syntax highlighting** — a lightweight per-line highlighter for
  JavaScript/TypeScript, JSON, C/C++, Python, shell, Go, Rust, Java, SQL,
  YAML, INI, markup, CSS and Markdown, plus timestamp/log-level coloring in
  `.log` files. Toggle with `viewbigfile.syntaxHighlight` (default on).
- **Editor tab width** — Tab characters render at your `editor.tabSize`
  (display only: the file is never rewritten with expanded spaces).
- **Top-anchored, draggable dialogs** — Find (`Ctrl+F`) and Go to Line
  (`Ctrl+G`) open just below the toolbar and can be moved anywhere; the viewer
  below stays fully interactive while the dialog is open. Transient messages
  appear in a centered, draggable toast.
- **Horizontal scrolling** — long lines get a real horizontal scrollbar; line
  numbers stay pinned to the left while you scroll sideways. Toolbar, dialog
  and status-bar text follows the editor font size (with readable floors) and
  uses field-level colors: muted labels, foreground values, green-ish offsets,
  blue selections/search hits and amber unsaved state.
- **Word wrap (default on)** — toolbar **Wrap** toggle or
  `viewbigfile.wordWrap`; turn it off to switch to the horizontal scrollbar.
  Toggling wrap relayouts immediately and re-anchors on the current top line,
  so Go to Line and scrolling reach any line afterwards. Zoom keeps the
  horizontal scroll position (the content width never collapses to the
  currently visible short rows). Files up to **10,000 lines and 256 KB** render every line at its natural
  height (each long line wraps, short lines stay compact — no blank gaps) and
  ignore `wrapLines`. Anything over either limit stays virtualized: rows get
  per-line wrap heights (`wrapLines` = `0`), or a fixed visual-line height
  when `wrapLines` is set to `1`–`100`. Wrapped row heights come from
  encoding-aware estimates (exact text width for rendered lines; sampled
  bytes/characters for the rest). Rendered rows are measured before paint and
  unmeasured rows keep a one-way guard, so short lines do not leave a spare
  blank visual line and rendered long lines are not clipped by the estimated
  box. While a drag selection is in progress, content-width and
  horizontal-scroll changes are deferred until pointer release; dragging over
  the scrollbar zone clamps the endpoint to the nearest row's visible caret.
- **Line editing, opt-in** — the viewer is read-only until you explicitly
  enable editing (with a confirmation). Editing replaces whole lines; Save
  (Ctrl+S) patches same-length lines in place and rewrites the file when any
  line changed length. If the file changed on disk since it was opened, the
  save is refused. On save, the viewer can back the original file up first
  (`viewbigfile.saveBackup`: ask on every save / always / never).
- **Big-file prompt** — opening a text file larger than
  `viewbigfile.autoOpenThresholdMB` in the built-in editor offers to reopen it
  here instead.
- **English / Chinese UI** — follows the display language.

## Keyboard & zoom

| Action | Shortcut |
| --- | --- |
| Zoom rows in / out | `Ctrl` + mouse wheel (or trackpad pinch), `Ctrl+=` / `Ctrl+-` |
| Reset zoom (follow the editor font size) | `Ctrl+0` |
| Scroll | Wheel, scrollbar, `↑` `↓` `PageUp` `PageDown` — click the text area first |
| First / last line | `Home` / `End` (also with `Ctrl`) |
| Find / next / previous hit | `Ctrl+F`, `F3`, `Shift+F3` |
| Go to line | `Ctrl+G` |
| Save (edit mode) | `Ctrl+S` |

Zoom only changes the row font of this viewer — the workbench zoom level is
untouched. The chosen size is remembered across tabs and restarts, and
`Ctrl+0` returns to the theme's editor font size. In a virtualized view
`Ctrl+A` can only select the rendered rows, so the viewer says so instead of
silently copying a partial selection.

## Extension Settings

- `viewbigfile.autoOpenThresholdMB` (default `100`) — files above this size
  trigger the "open in Big File Viewer?" prompt when opened with the built-in
  editor. `0` disables the prompt.
- `viewbigfile.maxLineDisplayChars` (default `0`) — `0` shows every line in
  full: long lines are rendered on demand in visible slices (the DOM only holds
  the visible part; scrolling, wrapping and selection still work) and Ctrl+C
  copies the complete line(s). An explicit positive value keeps the legacy
  per-line character cap with an ellipsis marker (display only — the file is
  never modified).
- `viewbigfile.encoding` (default `auto`) — text encoding used for line
  decoding and search. `auto` uses a BOM and a 64 KB heuristic; explicit
  values: `utf8`, `utf16le`, `utf16be`, `gbk`, `gb18030`, `big5`,
  `shift_jis`, `euc-kr`, `windows-1252`, `iso-8859-1`, `ascii`.
- `viewbigfile.syntaxHighlight` (default `true`) — per-line syntax coloring
  of the visible rows (see the language list above).
- `viewbigfile.wordWrap` (default `true`) — wrap long lines instead of using
  the horizontal scrollbar. The toolbar **Wrap** button toggles the same mode
  for the current panel; turn it off to get the horizontal scrollbar.
- `viewbigfile.wrapLines` (default `0`) — visual lines per wrapped row for
  files above the full-height limit (10,000 lines or 256 KB): `0` = derive
  per-line heights automatically from each line's wrapped length, `1`–`100` =
  fixed height. Files within **both** limits (≤ 10,000 lines and ≤ 256 KB) use
  natural heights and ignore this setting.
- `viewbigfile.binary.bytesPerRow` (default `16`) — bytes per row in the
  binary (hex) view: `8`, `16` or `32`. Changes apply immediately to open
  binary views (the viewport re-anchors on the same byte).
- `viewbigfile.binary.bytesPerGroup` (default `1`) — bytes per group in the
  binary (hex) view: `1`, `2`, `4` or `8` (a wider gap separates groups in
  the hex column). Changes apply immediately to open binary views.
- `viewbigfile.saveBackup` (default `ask`) — back the original file up before
  a save: `ask` (three-way dialog), `always` (`<file>.bak`, timestamped when
  one exists) or `never`. A declined or failed backup cancels the save.

## Performance (measured)

Environment: Windows 11, AMD Ryzen 7 7840HS, NVMe SSD (`F:`), Node 26.4.0,
VSCode 1.144.0. The 1 GiB text is a synthetic log; the 12.4 GB and 53.3 GB
files are VMware disk images used as large stress files — for a big-file
viewer a "line" is a byte `0x0A`/`0x0D` split, so their line counts describe
the stress input, not log content.

| File | Size | Open | First paint | Full line index | 100 random 60-line windows | Full-file search |
| --- | --- | --- | --- | --- | --- | --- |
| Synthetic log | 1.0 GiB (8,460,120 lines) | 2.4 ms | 0.6 ms | 2.97 s | 86 ms | 0.46 s (120 hits) |
| VM disk image | 12.4 GB (100.5 M lines) | 2.8 ms | 53 ms | 106.2 s | 122 ms | 16.8 s (0 hits) |
| VM disk image | 53.3 GB (425.9 M lines) | 4.0 ms | 155 ms | 427.3 s | 241 ms | 265.0 s (0 hits) |

Search is a cold full scan for a needle that does not occur (0 hits), so the
number is the whole-file throughput; the 1 GiB log search finds the planted
needle 120 times.

### ISO / long-line stress metrics (0.4.4, T12b)

Measured in the real VSCode extension host (`npm run test:integration`) on
the same Windows 11 / Ryzen 7 7840HS / NVMe machine. "Jump 50%" is the host
serve latency plus bytes read for one request from the middle of the file,
measured from the webview's lines request; bytes count reader window loads
(the integration wrapper counts both returned and internal window bytes).

| Case | Measured (target) |
| --- | --- |
| 2 GB ISO, first screen | 1 `reqLines` request, `lines:0:55`; ready 125 ms, full index 940 ms |
| 2 GB ISO, jump to 50% | 9 ms (≤100 ms) / 2.64 MiB (≤16 MB) / 1 request; lands on line 3808 |
| 512 MB UTF-16LE, jump to 50% | 8 ms (≤150 ms) / 2.59 MiB (≤16 MB) / 1 request; lands on line 936‥952 |
| 1 MB / 16 MB single line | first paint 87 / 92 ms (≤300 ms); DOM text 2048 chars, no truncation hint |
| Long-line scroll / drag | render p95 0.1 ms / ≤0.4 ms (≤16 ms), 0 forced layout reads |
| Ctrl+C full long line | 1 MB in 203 ms, 16 MB in 2276 ms, exact head/tail |
| 30-row selection drag | render p95 0.3 ms (≤8 ms), 0 forced layout reads |
| Edge drag per pointer move | 1 `getBoundingClientRect` with 30 DOM rows and with 4 DOM rows (independent of row count) |

Long-line slicing and the UTF-16 follow-up slice hold are documented in
"How it stays fast" below. The synthetic 512 MB UTF-16 fixture contains random
16-bit code units, which is a worst case for browser text shaping; the first
visible slice is kept small and the follow-up expansion is deferred so a jump
issued right after opening is not queued behind a second layout pass.

## How it stays fast

- **Positioned reads**: every fetch is an `fs.read` at an explicit offset
  through a bounded LRU of 64 KB-aligned windows — memory does not grow with
  file size.
- **Background line index**: one streaming pass locates line breaks with
  native buffer/typed-array search (UTF-16 included, preserving CRLF/BOM
  semantics) and records byte-adaptive checkpoints (at least one reference
  point per ~1 MB or per 4096 lines, whichever comes first). The first 65,536
  exact line spans are also kept in compact typed arrays, so jumps in sparse
  long-line files (ISO images) read only the visible prefixes instead of
  re-walking megabytes; dense files fall back to the bounded sample bracket
  (≤1 MB / ≤4096 lines), keeping any jump read within 16 MB.
- **Sliced long-line rendering**: in unlimited display mode a long line lives
  in the DOM only as the visible slice; the rest is fetched on demand in
  chunks, the line cache has a 12M-character budget that evicts the longest
  lines first (never visible ones), and copy requests expand sliced endpoints
  to the complete line on the host. After the first long-line batch a
  one-second hold defers the follow-up slice expansion so the initial paint
  (or a jump issued immediately after opening) is not queued behind a second
  layout pass; wheel/pointer/keyboard input clears the hold immediately.
- **Virtualized rows**: only the visible rows (plus a small overscan) exist in
  the DOM; scrolling maps positions onto a capped spacer instead of a native
  total height.
- **Streaming search**: fixed-size chunks with overlap for boundary matches;
  hit collection is capped and cancellable.
- All file offsets are handled as plain 64-bit-safe numbers — multi-gigabyte
  files never truncate at 2 GB.

## Editing limitations (by design)

- Editing is **line-level**: click a line, type, Enter commits (and moves to
  the next line), Esc cancels. There is no free-form text editing.
- Saving lines whose **byte length changed** rewrites the entire file via a
  same-directory temp file and an atomic rename; unchanged-length lines are
  patched in place.
- No automatic reload on external changes: the save-time size + mtime check
  refuses to overwrite a file that changed on disk.
- Legacy CJK encodings (GBK/Big5/Shift-JIS/EUC-KR) have no encoder in Node:
  lines are editable only while the new text stays ASCII; non-ASCII edits are
  refused rather than written as garbage.
- Display-truncated or sliced long lines (longer than an explicit
  `viewbigfile.maxLineDisplayChars > 0`, or rendered as an on-demand slice in
  unlimited mode) are not editable — committing the visible text would delete
  the rest of the line. Set a cap large enough for the line or use the
  built-in editor.
- Syntax highlighting is per line: block comments and multi-line strings are
  not tracked across lines (a big-file viewer must never scan the file to
  color a viewport row).

## Build & install locally

```bash
cd bigfile
npm install
npm run typecheck
npm run compile
npm test                    # unit + smoke tests (no VSCode needed)
npm run test:integration    # real VSCode host via @vscode/test-electron
npx vsce package --allow-missing-repository
code --install-extension viewbigfile-0.2.4.vsix --force
```

## Support

See [SUPPORT.md](SUPPORT.md).

## License

[MIT](LICENSE)
