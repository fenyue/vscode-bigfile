import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { EditSession, applyPatchesInPlace, applyPatchesRewrite, fileUnchanged, BytePatch } from '../edits.js';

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
