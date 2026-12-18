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
  never modified); with a positive cap, Ctrl+C on a truncated line copies the
  visible text including that ellipsis marker.
- `viewbigfile.encoding` (default `auto`) — text encoding used for line
  decoding and search. `auto` uses a BOM and a 64 KB heuristic; explicit
  values: `utf8`, `utf16le`, `utf16be`, `gbk`, `gb18030`, `big5`,
  `shift_jis`, `euc-kr`, `windows-1252`, `iso-8859-1`, `ascii`.
- `viewbigfile.syntaxHighlight` (default `true`) — per-line syntax coloring
  of the visible rows (see the language list above).
- `viewbigfile.wordWrap` (default `true`) — wrap long lines instead of using
  the horizontal scrollbar. The toolbar **Wrap** button toggles the same mode
  for the current panel; turn it off to get the horizontal scrollbar. Sliced
  long lines (>32 KB in unlimited mode) keep their full wrapped height even
  when `wrapLines` is set, so their tail stays reachable.
- `viewbigfile.wrapLines` (default `0`) — visual lines per wrapped row for
  ordinary rows in files above the full-height limit (10,000 lines or 256 KB):
  `0` = derive per-line heights automatically from each line's wrapped length,
  `1`–`100` = fixed height. Sliced long lines and small natural-height files
  ignore this cap so the full content stays reachable.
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
Windows 11, AMD Ryzen 7 7840HS, NVMe SSD (`F:`), VS Code 1.151.0 test host.
Every number is **user-visible paint time**: the probe waits for the host
reply and DOM fill, then records a double-`requestAnimationFrame` paint and
`PerformanceObserver('longtask')` entries (async probes, no synchronous
render loops). Fixtures are generated at test runtime under `os.tmpdir()`
(2.14 GB ISO-class file of 7,600 lines, 512 MB UTF-16LE file of 1024 × 262144
wide characters, plus the common-char / random-16-bit UTF-16 variants, 1 MB /
16 MB single lines, 30 × 40 KB sliced lines, etc.) and deleted afterwards.

**Range rule (reproducible):** only **clean complete runs on the development
build** count — unminified with the test probes compiled in and launch arg
`--disable-gpu`; the numbers are therefore conservative — logs with
`T12b-FAIL|` count 0 and exactly 2 `INTEGRATION PASS` lines. Each run launches
twice: **launch #1 requests `locale=en` and launch #2 requests `locale=zh-cn`,
but the test profile ships no language pack so both launches actually run the
English UI** (`vscode.env.language` stays `en`); differences between #1 and #2
represent run-to-run variance only. Ranges below are min–max over the **3
final serial runs × 2 launches (#1/#2)** (6 samples) on commit `67cc9f6`,
extracted mechanically by `tmp/2026-12-18/extract-ranges.py` →
`extract-ranges.out`. Every performance number in this section appears in
that output except the documented non-extracted log/check fields (the ISO
first-screen request count, and first-screen coverage/blank-band fields).
Later runs on the same commit (for example a maintainer's local re-check) may
put a few metrics outside these ranges due to run-to-run variance; the
pass-line conclusions are unaffected. The D7 observation "first launch slow,
second launch fast" has an undecided cause (cold/warm process versus the
requested locale affecting font fallback; neither controlled experiment was
run) and is left for a later task. Pass line (user ruling 2026-12-18): no
>50 ms jank frames (`longTasks=0`) AND frame interval p95 ≤16.7 ms (1000/60 =
one 60 Hz frame; named constant `FRAME_INTERVAL_P95_BUDGET_MS`), with frame
work p95 ≤16 ms, 0 forced layout reads and the first-paint/jump/read-volume
targets unchanged. `render p95 ≤8 ms` is an engineering reference budget (one
120 Hz frame), printed honestly as a reference rather than a pass gate:
`iso-select PASS` is uniform and carries `render p95 X ms (reference; 8ms
budget met|unmet)`. The full-line cases additionally keep their earlier hard
`render p95 <=16 ms` gate, which is stricter than the perceptibility line.
Measured frame interval p95 = 8.4 ms is this machine's 120 Hz refresh-period
floor (touching the bottom); the same 16.7 ms hard line is stricter on a 60 Hz
screen (one frame there versus two 120 Hz frames here).

| Case | Measured range (target) |
| --- | --- |
| 2.14 GB ISO-class, first screen | paint 118–149 ms (≤200 ms), 0 long tasks, 1 `reqLines` request `lines:0:55`, 100% viewport coverage / 0 gaps; webview first fill 50.5–76.7 ms, script start delay 68–74 ms, 58.37–98.37 MiB read (includes concurrent index scan) |
| 2.14 GB ISO-class, 12-step scroll (1/6 screen/step) | render p95 0.8–1 ms (reference), frame work p95 0.9–1.1 ms, frame interval p95 8.4–8.6 ms, 0 forced layout reads, 0 long tasks, coverage 100% / gaps 0 |
| 2.14 GB ISO-class, jump to 50% | paint 33–35 ms (≤100 ms), 1 serve event / 1 lines batch, 2.65 MiB read (≤16 MB), lands on line 3800, 0 long tasks; 500 ms scrollTop sample start/min/max/last all 4008297, dropPx 0, frames 61 (no rebound asserted) |
| 2.14 GB ISO-class, jump to end (line 7599) | paint 25–36 ms (≤100 ms), 1 serve event / 1 lines batch, 2.08 MiB read (≤16 MB), last line text painted, 0 long tasks; compressed-regime viewport coverage 2.9% / 1 gap is the known bottom-blank limitation (see below) |
| 512 MB UTF-16LE random wide chars, first screen | paint 351–657 ms (target ≤200 ms, **unmet — known limitation**; launch #1 653–657 ms, launch #2 351–364 ms), 1 long task (212–503 ms) before paint; `utf16-load PARTIAL` line printed |
| 512 MB UTF-16LE random wide chars, jump to 50% | paint 24–484 ms (target ≤150 ms, **unmet in launch #1 samples**; launch #1 476–484 ms, launch #2 24–26 ms), 1 serve event / 1 lines batch, 0.21 MiB read, line 512 visible, 0–1 long tasks (PARTIAL) |
| 512 MB UTF-16LE common-char fixture, first screen | paint 154–188 ms (target ≤200 ms; all 6 samples met it in this run and printed `utf16c PASS`; an unmet run prints `utf16c PARTIAL ... >200ms`), 0 long tasks before paint |
| 512 MB UTF-16LE random 16-bit code units, first screen | paint 699–887 ms, 2 long tasks (479–619 ms); 12-step scroll render p95 295.4–348.5 ms, frame interval p95 400.1–566.3 ms, 10–12 long tasks (report-only) |
| 512 MB UTF-16LE random wide chars, 12-step scroll | render p95 37.6–93.2 ms, frame interval p95 16.6–91.6 ms, 0–6 long tasks (report-only) |
| 1 MB / 16 MB single line, first screen | paint 94–121 / 93–101 ms (≤300 ms), 0 long tasks, DOM holds a 5660-char slice, no truncation hint |
| 1 MB / 16 MB long-line scroll | render p95 0.7–1 / 0.7–1 ms, frame work p95 0.4–0.5 / 0.3–0.5 ms, frame interval p95 8.4 / 8.4–8.8 ms, 0 forced layout reads, 0 long tasks |
| 1 MB / 16 MB long-line sliced drag | render p95 1.6–1.8 / 1.6–1.9 ms, frame work p95 0.9–1.1 / 0.9–1.3 ms, frame interval p95 8.4 ms, 0 layout reads, 0 long tasks, 19300-char selection kept; slice-wait stats max 0 frames / 0 ms for 1 MB and up to 4 frames / 30.7 ms for 16 MB (ceilings 30 frames / 100 ms) |
| 16 MB sliced drag with 40 ms injected slice delay (D2 repro) | active frame interval p95 8.3–8.4 ms while all-rAF p95 including waits is 50–50.1 ms; frame work p95 0.4–0.8 ms; waits max 5 frames / 41.8–42.6 ms, total 50–51 frames / 409.2–423.4 ms, 0 timeouts; 19300-char selection kept |
| Ctrl+C full long line | 1 MB in 105–121 ms, 16 MB in 564–699 ms, exact head/mid/tail |
| 30-row sliced selection drag | render p95 1.1–1.3 ms (reference; 8 ms budget met in all 6 samples), render max 1.3–1.8 ms, frame work p95 1.4–1.5 ms, frame interval p95 8.4 ms, 0 forced layout reads, 0 long tasks, 30 sliced lines selected |
| Edge drag per pointer move | 1 `getBoundingClientRect` with 30 DOM rows and with 1 DOM row (independent of rendered row count) |

Caliber notes (T12b round-4):
- `renderP95` samples `renderCore` only. The post-render
  `measureRenderedSlicesAndCorrect` layout correction and wheel-zoom's
  `refreshViewportMetrics` run outside that sample and are covered by the frame
  work / long-task budgets instead. `0 forced layout reads` counts reads inside
  `renderCore` only (`measureRenderedSlicesAndCorrect` is outside that counter).
- `readMB` is the reader-byte delta recorded around the serve window: on
  first-screen opens it includes concurrent background index-scan reads, while
  jump50 / jump-end run after scan completion and measure only their own line
  reads.
- Frame interval caliber (D2): `frameIntervalP95` counts only consecutive
  active frames — a rAF gap spanning a slice-coverage wait is excluded and
  reported separately as `waitFramesMax` / `waitMsMax` / `waitFramesTotal` /
  `waitMsTotal` / `waitTimeouts`, with hard ceilings `waitFramesMax <= 30` and
  `waitMsMax <= 100` (exceeding fails). Injecting a 40 ms slice-reply delay
  into the 16 MB drag (probe-only) raised all-rAF p95 from 8.3–8.4 ms to
  50–50.1 ms and waits to 5 frames / 41.8–42.6 ms (total 50–51 frames /
  409.2–423.4 ms) while active frame interval p95 stayed 8.3–8.4 ms and frame
  work p95 0.4–0.8 ms — the historical borderline interval outlier was
  sampling a wait frame, not a slow render.
- 30-row sliced drag (D3): the `slice` stage (slice positioning /
  `ensureSliceForLine`) is 0.8–1 ms at p95 and 0.39–0.441 ms average;
  unchanged rows dominate (averages 15.5 `fillUnchanged` vs 0.5 `fillChanged`,
  14 `rowsRetained`, 16 `rowsSliced`). Memoizing `entrySliceStats`' textColumns
  scan per slice removed repeated per-render codepoint scans without changing
  behavior. A second same-process drag (uptime 2889.6–2929.8 ms) measured
  render p95 1.1–1.3 ms with 30 row elements / 30 cached lines and heap
  80–85 MiB — no accumulation across uptime or open panels; both launches
  actually run the English UI and their per-launch ranges overlap (launch #1
  1.1–1.3 ms, launch #2 1.2–1.3 ms), so differences between launches are
  run-to-run variance, not degradation.
- Explicit `maxLineDisplayChars=2000` (D6-c): inline visible content is 2000
  chars with 1 truncation marker; the host returns totals=-1 for a capped fetch
  (protocol contract locked by a unit test), so the marker is the existing
  documented ellipsis `…` rather than a character count. With an explicit cap,
  Ctrl+C on a truncated row copies the visible text including that ellipsis
  marker. Restoring 0 returns to the 5660-char slice with no marker
  (`line-limit PASS`). Real `ClipboardEvent` copy paths (sliced-row selection
  gives host full content, 20-char spot check; cross-slice multi-line
  selections 1657 / 1672 chars; plain-row selection is not hijacked) and
  latest-toast-only reads are asserted.

For the 512 MB UTF-16LE fixtures (D4): the random wide-code-point fixture still
exceeds the 200 ms target (351–657 ms; 1 long task 212–503 ms) and prints
`utf16-load PARTIAL: ...`. The common-char fixture (same scale, high-frequency
CJK + ASCII) measured 154–188 ms with 0 long tasks before paint — all six
samples met 200 ms here and printed `utf16c PASS`; an unmet run prints
`utf16c PARTIAL: ... >200ms`, so both outcomes are reported. Font fallback for
rare glyphs is one of the main suspected directions for the >50 ms long-task
stall, but it has not been isolated/proven with a CPU profile; the two
fixtures also change the number of distinct code points at the same time
(261 versus about 5660), so the comparison is not single-variable. Attribution
therefore stays only where measured: the remaining cost tracks host/webview
startup plus first-screen slice/fill (webview first fill 91.5–117 ms vs paint
154–188 ms for common chars; 280.9–586.4 ms vs paint 351–657 ms for random
wide chars). Host-side detection (no VSCode): both the synthetic 2.14 GB
ISO-class head and a minimal ISO 9660 image (32 KB zero system area + volume
descriptor + directory record + file data) resolve to `windows-1252`
single-byte (0x0A newline grid, `Buffer.indexOf` scan), confirming the real
ISO text-mode decode path. A 512 MB UTF-16LE index scan (64 chunks) measured
max 8.99 ms per chunk and 348.54 ms total (report-only; targets ≤16 ms /
≤500 ms).

### Known limitation: compressed wrap regions (natural height > 8M px)

When a file's natural wrap height exceeds the 8M px spacer cap, the scroll
mapping compresses proportionally onto that cap. Scrolling to the very bottom
of such a compressed region can leave the last screen blank (the rows nearest
the bottom cannot all be materialized inside the capped spacer). This is the
deliberate trade-off that keeps 40M-line files scrollable at all; integration
assertions for full-viewport bottom-of-file coverage run only on
non-compressed fixtures (natural height under the cap, hard-asserted). The
2.14 GB ISO jump-to-end check asserts the last line's painted text, paint
latency and read volume only, and logs coverage 2.9% / 1 gap as evidence of
this limitation.

A related nowrap cap: in unlimited mode a single line above roughly 83.9M
characters (~671M px at the default 8 px ASCII width and 66 px gutter:
33554432 px content cap minus gutter and 12 px pad, divided by the 0.05
compression floor) needs a compression factor below the 0.05 floor, clamps
there, and its tail becomes unreachable — no test fixture approaches this
size.

Long-line slicing and the per-line layout are documented in "How it stays fast"
below.

Exception bounds for the sliced path: files within **both** 10,000 lines and
256 KB use the natural-height full-wrap DOM; lines up to 32 KB in unlimited
mode stay single text nodes in the DOM (the whole line is present); the
compare/overlay rows send the full line to the webview.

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
- **Sliced long-line rendering**: in unlimited display mode a line longer than
  32 KB lives in the DOM only as the visible slice. The first slice is sized
  from viewport need (no fixed 2048-character batch and no one-second hold);
  scrolling, wrapping, selection and search hits union the needed character
  window and fetch missing ranges on demand in bounded chunks (64–262,144
  chars). Multibyte/UTF-16 lines are read through a byte window and decoded
  without splitting characters or keeping a decoded whole line in memory;
  sparse char↔byte checkpoints give exact totals when they cover the window
  and a corrected ratio estimate otherwise. Sliced rows keep syntax
  highlighting (`tokensFor` on the slice text). Selection/hit windows are
  unions; overlapping slice replies merge locally before replacing text, and a
  selection endpoint is restored only when its recorded node actually left the
  DOM or its row was rebuilt. Copy expands sliced endpoints on the host
  (`copyRangeText`, 64M-character cap; truncation or clipboard failure shows a
  toast, host errors are caught) and only includes the hidden line prefix when
  the selection genuinely starts at the line start. Wrap layout gives sliced
  rows their full virtual wrapped height even with `wrapLines > 0`; nowrap mode
  sizes the horizontal scroll range from the whole-line estimate on the first
  render. Slice replies carry a mode/encoding generation guard, and host
  failures reply with an error so the webview clears its in-flight record and
  retries instead of leaving a blank row. The line cache has a 12M-character
  budget that evicts the longest non-visible lines first.
  Exception bounds: files within 10,000 lines and 256 KB use the natural-height
  full-wrap DOM; lines up to 32 KB in unlimited mode are single text nodes
  (the whole line is in the DOM); overlay/compare rows send the full line to
  the webview.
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
code --install-extension viewbigfile-<版本号>.vsix --force
```

## Support

See [SUPPORT.md](SUPPORT.md).

## License

[MIT](LICENSE)
