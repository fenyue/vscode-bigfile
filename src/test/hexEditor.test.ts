import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HexEditorState } from '../hexEditor.js';

test('setByte/getByte: pending edit wins over disk value; untouched bytes pass through', () => {
  const ed = new HexEditorState();
  ed.setByte(10, 0x99);
  assert.equal(ed.getByte(10, 0x00), 0x99);
  assert.equal(ed.getByte(11, 0x37), 0x37);
  assert.equal(ed.isModified(10), true);
  assert.equal(ed.isModified(11), false);
  assert.equal(ed.editCount, 1);

  // overwrite an edited byte: latest value wins
  ed.setByte(10, 0xaa);
  assert.equal(ed.getByte(10, 0x00), 0xaa);
  assert.equal(ed.editCount, 1);
});

test('undo stack: restores previous edit value, removes bottom entry to disk', () => {
  const ed = new HexEditorState();
  ed.setByte(10, 0x99);
  ed.setByte(10, 0xaa);
  const u1 = ed.undo();
  assert.deepEqual(u1, { offset: 10, oldByte: 0x99, newByte: 0xaa });
  assert.equal(ed.getByte(10, 0x11), 0x99);

  const u2 = ed.undo(); // bottom entry: oldByte null → edit removed, disk value returns
  assert.deepEqual(u2, { offset: 10, oldByte: null, newByte: 0x99 });
  assert.equal(ed.isModified(10), false);
  assert.equal(ed.getByte(10, 0x11), 0x11);

  assert.equal(ed.undo(), null); // empty stack
});

test('toPatches: consecutive offsets merge into same-length overwrite patches', () => {
  const ed = new HexEditorState();
  ed.setByte(20, 0x01);
  ed.setByte(10, 0xaa);
  ed.setByte(12, 0xcc);
  ed.setByte(11, 0xbb);
  ed.setByte(21, 0x02);
  const patches = ed.toPatches();
  assert.equal(patches.length, 2, 'two runs: 10-12 and 20-21');
  assert.deepEqual(patches[0], { offset: 10, deleteLength: 3, insert: Buffer.from([0xaa, 0xbb, 0xcc]) });
  assert.deepEqual(patches[1], { offset: 20, deleteLength: 2, insert: Buffer.from([0x01, 0x02]) });
  for (const p of patches) {
    assert.equal(p.insert.length, p.deleteLength, 'overwrite mode: insert length === delete length');
  }
  // order is ascending regardless of the setByte order
  assert.ok(patches[0].offset < patches[1].offset);
});

test('clear wipes edits, undo stack and cursor', () => {
  const ed = new HexEditorState();
  ed.setByte(5, 0x42);
  ed.setCursor({ byte: 7, nibble: 1 });
  ed.clear();
  assert.equal(ed.editCount, 0);
  assert.equal(ed.isModified(5), false);
  assert.equal(ed.undo(), null);
  assert.deepEqual(ed.toPatches(), []);
  assert.deepEqual(ed.getCursor(), { byte: 0, nibble: 0 });
});

test('cursor get/set normalizes input', () => {
  const ed = new HexEditorState();
  ed.setCursor({ byte: 33, nibble: 1 });
  assert.deepEqual(ed.getCursor(), { byte: 33, nibble: 1 });
  ed.setCursor({ byte: -5, nibble: 9 }); // invalid → clamped
  assert.deepEqual(ed.getCursor(), { byte: 0, nibble: 0 });
});

test('large offsets (> 2^31) survive the edit chain as plain numbers', () => {
  const ed = new HexEditorState();
  const big = 3 * 1024 * 1024 * 1024 + 12345; // > 2^31
  ed.setByte(big, 0x77);
  assert.equal(ed.getByte(big, 0x00), 0x77);
  const patches = ed.toPatches();
  assert.equal(patches.length, 1);
  assert.equal(patches[0].offset, big);
});
