import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  EditSession,
  applyPatchesInPlace,
  applyPatchesRewrite,
  copyBackupFile,
  fileUnchanged,
  patchesForHits,
  backupTargetPath,
  BytePatch,
} from '../edits.js';

function tmpFile(content: string | Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bigfile-ed-'));
  const f = path.join(dir, 'data.txt');
  fs.writeFileSync(f, content);
  return f;
}

function cleanup(f: string): void {
  fs.rmSync(path.dirname(f), { recursive: true, force: true });
}

test('same-length patches apply in place, byte-exact', async () => {
  const f = tmpFile('AAA\nBBB\nCCC\n');
  try {
    await applyPatchesInPlace(f, [{ offset: 4, deleteLength: 4, insert: Buffer.from('XXX\n') }]);
    assert.equal(fs.readFileSync(f, 'utf8'), 'AAA\nXXX\nCCC\n');
  } finally {
    cleanup(f);
  }
});

test('in-place path asserts per-patch same length', async () => {
  const f = tmpFile('AAA\nBBB\nCCC\n');
  try {
    await assert.rejects(
      () => applyPatchesInPlace(f, [{ offset: 0, deleteLength: 3, insert: Buffer.from('LONGER') }]),
      /deleteLength/,
    );
    assert.equal(fs.readFileSync(f, 'utf8'), 'AAA\nBBB\nCCC\n'); // untouched
  } finally {
    cleanup(f);
  }
});

test('variable-length rewrite: whole-file bytes exact after insert + shrink', async () => {
  const f = tmpFile('AAA\nBBB\nCCC\nDDD\n');
  try {
    await applyPatchesRewrite(f, [
      { offset: 4, deleteLength: 4, insert: Buffer.from('LONGER-LINE\n') }, // grow ('BBB\n')
      { offset: 8, deleteLength: 4, insert: Buffer.from('Z\n') }, // shrink ('CCC\n')
    ]);
    assert.equal(fs.readFileSync(f, 'utf8'), 'AAA\nLONGER-LINE\nZ\nDDD\n');
  } finally {
    cleanup(f);
  }
});

test('rewrite with zero-length insert deletes the span', async () => {
  const f = tmpFile('keep\nREMOVE\nkeep\n');
  try {
    await applyPatchesRewrite(f, [{ offset: 5, deleteLength: 7, insert: Buffer.alloc(0) }]);
    assert.equal(fs.readFileSync(f, 'utf8'), 'keep\nkeep\n');
  } finally {
    cleanup(f);
  }
});

test('rewrite appends a patch at EOF', async () => {
  const f = tmpFile('a\nb\n');
  try {
    await applyPatchesRewrite(f, [{ offset: 4, deleteLength: 0, insert: Buffer.from('c\n') }]);
    assert.equal(fs.readFileSync(f, 'utf8'), 'a\nb\nc\n');
  } finally {
    cleanup(f);
  }
});

test('EditSession: ordered inserts, overlap rejected in both directions, dirty flag', () => {
  const s = new EditSession();
  assert.equal(s.dirty, false);
  // insert out of order — stays sorted
  s.applyPatch({ offset: 10, deleteLength: 2, insert: Buffer.from('xx') });
  s.applyPatch({ offset: 0, deleteLength: 2, insert: Buffer.from('yy') });
  assert.deepEqual(s.patches.map((p) => p.offset), [0, 10]);
  assert.equal(s.dirty, true);
  // overlaps the [0,2) patch
  assert.throws(() => s.applyPatch({ offset: 1, deleteLength: 1, insert: Buffer.from('z') }), /overlap/);
  // overlaps the [10,12) patch from below
  assert.throws(() => s.applyPatch({ offset: 9, deleteLength: 2, insert: Buffer.from('z') }), /overlap/);
  // adjacent (touching) patches are legal
  s.applyPatch({ offset: 2, deleteLength: 3, insert: Buffer.from('abc') });
  assert.deepEqual(s.patches.map((p) => p.offset), [0, 2, 10]);
  // removePatch enables the replace-same-span flow
  assert.equal(s.removePatch(2), true);
  s.applyPatch({ offset: 2, deleteLength: 3, insert: Buffer.from('ZZZ') });
  assert.equal(s.patches.length, 3);
  assert.equal(s.removePatch(999), false);
  s.clear();
  assert.equal(s.dirty, false);
  assert.equal(s.patches.length, 0);
});

test('rewrite path also rejects overlapping patches', async () => {
  const f = tmpFile('0123456789');
  try {
    await assert.rejects(
      () =>
        applyPatchesRewrite(f, [
          { offset: 0, deleteLength: 5, insert: Buffer.from('aaaaa') },
          { offset: 3, deleteLength: 2, insert: Buffer.from('bb') },
        ]),
      /overlap/,
    );
    assert.equal(fs.readFileSync(f, 'utf8'), '0123456789');
  } finally {
    cleanup(f);
  }
});

test('fileUnchanged: true initially, false after mtime or size change', async () => {
  const f = tmpFile('hello');
  try {
    const st = fs.statSync(f);
    assert.equal(await fileUnchanged(f, st.size, st.mtimeMs), true);
    // mtime-only change
    const bumped = new Date(st.mtimeMs + 5000);
    fs.utimesSync(f, bumped, bumped);
    assert.equal(await fileUnchanged(f, st.size, st.mtimeMs), false);
    // size change
    const st2 = fs.statSync(f);
    fs.appendFileSync(f, '!');
    assert.equal(await fileUnchanged(f, st2.size, st2.mtimeMs), false);
    // missing file
    assert.equal(await fileUnchanged(path.join(f, 'nope'), 0, 0), false);
  } finally {
    cleanup(f);
  }
});

test('patchesForHits: empty hits, offset sorting, shared insert buffer, patch shape', () => {
  assert.deepEqual(patchesForHits([], Buffer.from('x')), []);
  const insert = Buffer.from('REPL', 'utf8');
  const patches = patchesForHits(
    [
      { offset: 20, length: 3 },
      { offset: 5, length: 2 },
    ],
    insert,
  );
  // sorted ascending, deleteLength = hit length, insert = the encoded replacement
  assert.deepEqual(
    patches.map((p) => [p.offset, p.deleteLength]),
    [
      [5, 2],
      [20, 3],
    ],
  );
  for (const p of patches) {
    assert.equal(p.insert, insert); // one shared buffer — writers only read it
    assert.equal(Buffer.compare(p.insert, insert), 0);
  }
});

test('patchesForHits: adjacent hits form a legal session; multi-byte UTF-8 insert', () => {
  const insert = Buffer.from('日本語', 'utf8'); // 9 bytes / 3 chars — multi-byte replacement
  assert.equal(insert.length, 9);
  const hits = [
    { offset: 0, length: 3 },
    { offset: 3, length: 3 }, // adjacent (touching) — legal, not an overlap
    { offset: 6, length: 2 },
  ];
  const s = new EditSession();
  for (const p of patchesForHits(hits, insert)) s.applyPatch(p);
  assert.deepEqual(s.patches.map((p) => p.offset), [0, 3, 6]);
  assert.equal(s.dirty, true);
  assert.deepEqual(s.patches.map((p) => p.insert.length), [9, 9, 9]);
});

test('backupTargetPath: plain .bak first, zero-padded local-time stamp when taken', () => {
  const f = path.join('dir', 'log.txt');
  assert.equal(backupTargetPath(f, false, new Date(2026, 0, 2, 3, 4, 5)), path.join('dir', 'log.txt.bak'));
  assert.equal(
    backupTargetPath(f, true, new Date(2026, 11, 31, 7, 5, 3)),
    path.join('dir', 'log.txt.bak-20261231-070503'),
  );
  // single-digit fields must stay two digits wide
  assert.equal(
    backupTargetPath(f, true, new Date(2026, 0, 2, 3, 4, 5)),
    path.join('dir', 'log.txt.bak-20260102-030405'),
  );
});

test('copyBackupFile: plain .bak when free, timestamped once it exists', async () => {
  const f = tmpFile('v1\n');
  try {
    await copyBackupFile(f, new Date(2026, 0, 2, 3, 4, 5));
    assert.equal(fs.readFileSync(`${f}.bak`, 'utf8'), 'v1\n', 'plain .bak is the first target');
    // Second save (later second): the taken .bak must not be overwritten.
    fs.writeFileSync(f, 'v2\n');
    await copyBackupFile(f, new Date(2026, 0, 2, 3, 4, 6));
    assert.equal(fs.readFileSync(`${f}.bak`, 'utf8'), 'v1\n', 'plain .bak must never be overwritten');
    assert.ok(fs.existsSync(`${f}.bak-20260102-030406`), 'timestamped sibling holds the second copy');
  } finally {
    cleanup(f);
  }
});

test('copyBackupFile: same-second saves never overwrite each other (COPYFILE_EXCL + ms suffix)', async () => {
  const f = tmpFile('v1\n');
  const same = new Date(2026, 0, 2, 3, 4, 5, 123);
  try {
    await copyBackupFile(f, same); // .bak
    const first = fs.readFileSync(`${f}.bak`, 'utf8');
    fs.writeFileSync(f, 'v2\n');
    // Same second, same process race: existsSync→copyFile without EXCL would
    // silently overwrite .bak; the EXCL retry must land on a fresh name.
    await copyBackupFile(f, new Date(2026, 0, 2, 3, 4, 5, 123));
    assert.equal(fs.readFileSync(`${f}.bak`, 'utf8'), first, 'first backup content untouched');
    const siblings = fs.readdirSync(path.dirname(f)).filter((n) => n.startsWith('data.txt.bak'));
    assert.ok(siblings.length >= 2, `a second backup file must exist (got ${siblings.join(', ')})`);
    const second = siblings.find((n) => n !== 'data.txt.bak');
    assert.ok(second !== undefined);
    assert.equal(fs.readFileSync(path.join(path.dirname(f), second), 'utf8'), 'v2\n', 'second copy holds v2');
    // Even the ms name taken → sequence suffix; exhausts instead of reusing.
    const stamp = `${f}.bak-20260102-030405-123`;
    fs.writeFileSync(`${stamp}-1`, 'x');
    fs.writeFileSync(stamp, 'x');
    for (let i = 2; i <= 9; i++) fs.writeFileSync(`${stamp}-${i}`, 'x');
    fs.writeFileSync(f, 'v3\n');
    await assert.rejects(copyBackupFile(f, new Date(2026, 0, 2, 3, 4, 5, 123)), /no free backup target/);
    assert.equal(fs.readFileSync(`${stamp}-1`, 'utf8'), 'x', 'exhaustion never overwrites an existing backup');
  } finally {
    cleanup(f);
  }
});
