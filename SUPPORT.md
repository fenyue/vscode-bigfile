# Support

## Reporting issues

Bugs and feature requests belong in the issue tracker of the source
repository. Please include:

- the extension version (VS Code → Extensions → Big File Viewer),
- the file size, encoding and a sample of the line endings if possible,
- what you did, what you expected and what happened,
- output from **Help → Toggle Developer Tools → Console** if the viewer
  misbehaves.

## Known limitations

- UTF-16 files support case-sensitive search only (byte-exact matching).
- Editing is line-level; there is no free-form editing or undo across saves.
- External file changes are detected only at save time (size + mtime guard);
  the view does not auto-reload.
- Binary files are not detected; the viewer assumes the detected encoding and
  renders what it decodes.

## Troubleshooting

- **The file opens but looks empty** — the extension bundle may be missing;
  run `npm run compile` in the extension directory (dev trees) or reinstall
  the vsix.
- **Save was refused** — the file changed on disk after it was opened. Close
  the viewer tab and reopen the file, then retry the edit.
- **Search feels slow on a network drive** — search streams the whole file
  once; latency is dominated by the disk.
