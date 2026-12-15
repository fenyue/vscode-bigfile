/**
 * Overwrite-mode edit state: pending byte edits, undo stack, cursor.
 * Pure in-memory — disk writes happen only in HexViewerPanel.save().
 * Offsets are plain numbers (no Int32 assumptions).
 */

/** A write to perform at save time; consecutive offsets are merged into one patch. */
export interface HexEditPatch {
  readonly offset: number;
  readonly deleteLength: number;
  readonly insert: Buffer;
}

export interface HexUndoEntry {
  readonly offset: number;
  /** null = the byte had no prior edit (undo removes the entry, restoring the disk value). */
  readonly oldByte: number | null;
  readonly newByte: number;
}

export interface HexCursor {
  byte: number;
  /** 0 = high nibble, 1 = low nibble */
  nibble: number;
}

export class HexEditorState {
  private readonly edits = new Map<number, number>();
  private readonly undoStack: HexUndoEntry[] = [];
  private cursor: HexCursor = { byte: 0, nibble: 0 };

  get editCount(): number {
    return this.edits.size;
  }

  getCursor(): HexCursor {
    return { ...this.cursor };
  }

  setCursor(cursor: HexCursor): void {
    this.cursor = { byte: Math.max(0, Math.floor(cursor.byte)), nibble: cursor.nibble === 1 ? 1 : 0 };
  }

  setByte(offset: number, value: number): void {
    if (!Number.isInteger(offset) || offset < 0) {
      throw new Error(`setByte: invalid offset ${offset}`);
    }
    const v = value & 0xff;
    const prev = this.edits.get(offset);
    this.undoStack.push({ offset, oldByte: prev === undefined ? null : prev, newByte: v });
    this.edits.set(offset, v);
  }

  /** Effective byte value: pending edit wins over the on-disk value. */
  getByte(offset: number, diskValue: number): number {
    const v = this.edits.get(offset);
    return v === undefined ? diskValue & 0xff : v;
  }

  isModified(offset: number): boolean {
    return this.edits.has(offset);
  }

  undo(): HexUndoEntry | null {
    const entry = this.undoStack.pop();
    if (entry === undefined) return null;
    if (entry.oldByte === null) this.edits.delete(entry.offset);
    else this.edits.set(entry.offset, entry.oldByte);
    return entry;
  }

  clear(): void {
    this.edits.clear();
    this.undoStack.length = 0;
    this.cursor = { byte: 0, nibble: 0 };
  }

  /**
   * Sorted patches covering all edits; runs of consecutive offsets merge into
   * a single patch (fewer fs.write calls at save time). Every patch is
   * same-length overwrite (deleteLength === insert.length).
   */
  toPatches(): HexEditPatch[] {
    const offsets = [...this.edits.keys()].sort((a, b) => a - b);
    const patches: HexEditPatch[] = [];
    let i = 0;
    while (i < offsets.length) {
      let j = i;
      while (j + 1 < offsets.length && offsets[j + 1] === offsets[j] + 1) j++;
      const count = j - i + 1;
      const insert = Buffer.alloc(count);
      for (let k = 0; k < count; k++) {
        const v = this.edits.get(offsets[i + k]);
        insert[k] = v === undefined ? 0 : v;
      }
      patches.push({ offset: offsets[i], deleteLength: count, insert });
      i = j + 1;
    }
    return patches;
  }
}
