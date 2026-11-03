# Changelog

## 0.1.0 — 2026-11-03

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
