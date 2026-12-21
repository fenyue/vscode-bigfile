# Big File Viewer — performance details / 性能细节

This page holds the full measured performance record that used to live in the
README: the ISO / long-line stress metrics, the compressed-wrap limitation and
the implementation notes behind "how it stays fast". Numbers are quoted exactly
as measured; the reproduction rules are part of each section.

本页保存原先写在 README 里的完整性能量测记录（ISO / 超长行压力指标、压缩换行区的已知限制、
"为什么这么快"的实现说明），数字与量测口径原样保留。日常使用说明见 [README](README.md)。

### ISO / long-line stress metrics (0.4.5, T12b)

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

## Known limitation: compressed wrap regions (natural height > 8M px)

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
