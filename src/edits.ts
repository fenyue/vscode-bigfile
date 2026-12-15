/**
 * Line-edit bookkeeping and the two save strategies.
 *
 * All patches use ORIGINAL file coordinates. EditSession keeps them ordered
 * and rejects overlaps; re-editing a line removes its previous patch first
 * (removePatch), so the session itself can stay strictly overlap-free.
 *
 * Saving first verifies the file is unchanged on disk (size + mtimeMs, red
 * line #4), then picks: same-length patches → positioned in-place writes;
 * any length change → stream rewrite into a sibling temp file + rename.
 *
 * Search-replace uses the same patch vocabulary (T2): every hit becomes one
 * original-coordinate patch (patchesForHits), and saving a file whose backup
 * setting demands one copies it to backupTargetPath() first.
 */
import { constants, existsSync, promises as fsp } from 'fs';
import * as path from 'path';

export interface BytePatch {
  readonly offset: number;
  readonly deleteLength: number;
  readonly insert: Buffer;
}

export class EditSession {
  private readonly list: BytePatch[] = [];

  get patches(): readonly BytePatch[] {
    return this.list;
  }

  get dirty(): boolean {
    return this.list.length > 0;
  }

  clear(): void {
    this.list.length = 0;
  }

  /** Inserts in offset order; throws on any overlap with a neighbor. */
  applyPatch(p: BytePatch): void {
    if (!Number.isFinite(p.offset) || p.offset < 0) throw new RangeError(`bad patch offset: ${p.offset}`);
    if (!Number.isFinite(p.deleteLength) || p.deleteLength < 0) {
      throw new RangeError(`bad patch deleteLength: ${p.deleteLength}`);
    }
    let lo = 0;
    let hi = this.list.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.list[mid].offset < p.offset) lo = mid + 1;
      else hi = mid;
    }
    const prev = lo > 0 ? this.list[lo - 1] : undefined;
    if (prev && prev.offset + prev.deleteLength > p.offset) {
      throw new Error(`patch at ${p.offset} overlaps patch at ${prev.offset}`);
    }
    const next = lo < this.list.length ? this.list[lo] : undefined;
    if (next && p.offset + p.deleteLength > next.offset) {
      throw new Error(`patch at ${p.offset} overlaps patch at ${next.offset}`);
    }
    this.list.splice(lo, 0, p);
  }

  /** Removes the patch starting exactly at `offset` (re-edit same line). */
  removePatch(offset: number): boolean {
    for (let i = 0; i < this.list.length; i++) {
      if (this.list[i].offset === offset) {
        this.list.splice(i, 1);
        return true;
      }
      if (this.list[i].offset > offset) return false;
    }
    return false;
  }
}

/** Fast path: every patch must satisfy deleteLength === insert.length (asserted
 * per patch, red line #4). Positioned writes keep every other byte untouched. */
export async function applyPatchesInPlace(filePath: string, patches: readonly BytePatch[]): Promise<void> {
  const fh = await fsp.open(filePath, 'r+');
  try {
    for (const p of patches) {
      if (p.deleteLength !== p.insert.length) {
        throw new Error(
          `in-place patch at ${p.offset}: deleteLength ${p.deleteLength} != insert length ${p.insert.length}`,
        );
      }
      if (p.insert.length > 0) await fh.write(p.insert, 0, p.insert.length, p.offset);
    }
  } finally {
    await fh.close();
  }
}

/** Rewrite path: stream-copies the file into a same-directory temp file,
 * applying patches along the way, then renames over the original. */
export async function applyPatchesRewrite(filePath: string, patches: readonly BytePatch[]): Promise<void> {
  const sorted = [...patches].sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i - 1].offset + sorted[i - 1].deleteLength > sorted[i].offset) {
      throw new Error(`overlapping patches at ${sorted[i - 1].offset} and ${sorted[i].offset}`);
    }
  }
  const st = await fsp.stat(filePath);
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.viewbigfile-${process.pid}-${Date.now()}.tmp`,
  );
  const src = await fsp.open(filePath, 'r');
  let dst: Awaited<ReturnType<typeof fsp.open>> | undefined;
  try {
    dst = await fsp.open(tmpPath, 'w');
    const buf = Buffer.alloc(1024 * 1024);
    let pos = 0;
    let pi = 0;
    while (pi < sorted.length || pos < st.size) {
      const p = pi < sorted.length ? sorted[pi] : undefined;
      if (p && p.offset === pos) {
        if (p.insert.length > 0) await dst.write(p.insert);
        pos += p.deleteLength;
        pi++;
        continue;
      }
      const copyEnd = p ? Math.min(p.offset, st.size) : st.size;
      if (pos < copyEnd) {
        const { bytesRead } = await src.read(buf, 0, Math.min(buf.length, copyEnd - pos), pos);
        if (bytesRead <= 0) throw new Error(`unexpected EOF at ${pos} (expected ${copyEnd})`);
        await dst.write(buf, 0, bytesRead);
        pos += bytesRead;
      } else if (p && p.offset > st.size) {
        throw new Error(`patch offset ${p.offset} beyond EOF ${st.size}`);
      } else {
        break;
      }
    }
  } catch (e) {
    await src.close().catch(() => undefined);
    await dst?.close().catch(() => undefined);
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    throw e;
  }
  await src.close();
  await dst!.close();
  try {
    await fsp.rename(tmpPath, filePath);
  } catch (e) {
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    throw e;
  }
}

/** Red line #4: save is refused when size or mtimeMs drifted since open. */
export async function fileUnchanged(filePath: string, size: number, mtimeMs: number): Promise<boolean> {
  try {
    const st = await fsp.stat(filePath);
    return st.size === size && st.mtimeMs === mtimeMs;
  } catch {
    return false;
  }
}

/** Maps search hits to original-coordinate patches that all insert the same
 * encoded replacement (one shared buffer — writers only read it). Callers
 * must pass non-overlapping hits; EditSession re-checks as a backstop. */
export function patchesForHits(
  hits: ReadonlyArray<{ offset: number; length: number }>,
  insert: Buffer,
): BytePatch[] {
  return [...hits]
    .sort((a, b) => a.offset - b.offset)
    .map((h) => ({ offset: h.offset, deleteLength: h.length, insert }));
}

/** Backup copy target for a save: `<name>.bak`, or `<name>.bak-YYYYMMDD-HHmmss`
 * (local timezone) when the plain name already exists — never overwrite. */
export function backupTargetPath(filePath: string, backupExists: boolean, now: Date): string {
  const base = `${filePath}.bak`;
  if (!backupExists) return base;
  const p2 = (n: number): string => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}` +
    `-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
  return `${base}-${stamp}`;
}

/**
 * Backup copy with the TOCTOU-safe final check: the timestamped target is
 * derived as before, but the actual copy uses COPYFILE_EXCL — between the
 * existsSync probe and the copy another save (same second, or a racing panel)
 * may have claimed the name, and copyFile would overwrite that backup. When
 * even the millisecond-precision name is taken, -1/-2 sequence suffixes are
 * tried; non-EEXIST errors rethrow to the caller's backup gate.
 */
export async function copyBackupFile(filePath: string, now: Date): Promise<void> {
  const base = backupTargetPath(filePath, existsSync(`${filePath}.bak`), now);
  const ms = `${base}-${String(now.getMilliseconds()).padStart(3, '0')}`;
  const candidates = [base, ms];
  for (let i = 1; i <= 9; i++) candidates.push(`${ms}-${i}`);
  for (const target of candidates) {
    try {
      await fsp.copyFile(filePath, target, constants.COPYFILE_EXCL);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new Error(`no free backup target for ${filePath}`);
}
