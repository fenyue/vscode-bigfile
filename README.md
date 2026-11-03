# Big File Viewer

Open huge text and log files — gigabytes — without loading them into memory.
Built for the files the built-in editor chokes on: multi-gigabyte logs, exports
and data dumps.

## Features

- **Instant open** — the viewer reads only the bytes it renders; nothing is
  loaded wholesale.
- **Virtualized scrolling** — 40-million-line files scroll smoothly. Row
  positions map onto a capped spacer height, so the Chromium scroll clamp
  (~33.5M px) is never a limit.
- **Background line index** — a one-pass streaming scan counts lines and
  samples line offsets; while it runs you already see content and an estimated
  line count.
- **Streaming search (Ctrl+F)** — whole-file search with progress, case
  toggle, next/previous hit navigation (F3 / Shift+F3) and jump-to-hit.
  UTF-8 files support case-insensitive search; UTF-16 files are searched in
  the byte-exact domain (case-sensitive only).
- **Go to line (Ctrl+G)** — 1-based line jump.
- **Encoding support** — UTF-8, UTF-16LE and UTF-16BE (BOM-detected), with
  `\n`, `\r\n` and lone `\r` line endings.
- **Line editing, opt-in** — the viewer is read-only until you explicitly
  enable editing (with a confirmation). Editing replaces whole lines; Save
  (Ctrl+S) patches same-length lines in place and rewrites the file when any
  line changed length. If the file changed on disk since it was opened, the
  save is refused.
- **Big-file prompt** — opening a text file larger than
  `viewbigfile.autoOpenThresholdMB` in the built-in editor offers to reopen it
  here instead.
- **English / Chinese UI** — follows the display language.

## Extension Settings

- `viewbigfile.autoOpenThresholdMB` (default `100`) — files above this size
  trigger the "open in Big File Viewer?" prompt when opened with the built-in
  editor. `0` disables the prompt.
- `viewbigfile.maxLineDisplayChars` (default `2000`) — characters fetched and
  rendered per line; longer lines are truncated with an ellipsis marker
  (display only — the file is never modified).

## How it stays fast

- **Positioned reads**: every fetch is an `fs.read` at an explicit offset
  through a bounded LRU of 64 KB-aligned windows — memory does not grow with
  file size.
- **Background line index**: one streaming pass records every 1024th line
  start in a compact array; line lookups seek to the nearest sample and walk
  forward.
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

## Build & install locally

```bash
cd bigfile
npm install
npm run typecheck
npm run compile
npm test                    # unit + smoke tests (no VSCode needed)
npm run test:integration    # real VSCode host via @vscode/test-electron
npx vsce package --allow-missing-repository
code --install-extension viewbigfile-0.1.0.vsix --force
```

## Support

See [SUPPORT.md](SUPPORT.md).

## License

[MIT](LICENSE)
