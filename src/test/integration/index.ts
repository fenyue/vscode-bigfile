/**
 * Runs inside a real VSCode extension host via @vscode/test-electron
 * (scripts/run-integration.mjs). Exercises the full stack: command → panel →
 * webview roundtrip, line serving, streaming search, both save paths, the
 * on-disk-change guard, the CSP nonce, and dispose cleanup.
 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import assert from 'assert';
import { BigFileViewerPanel } from '../../viewerPanel.js';

interface PanelBridge {
  getReady(): Promise<void>;
  getState(): {
    size: number;
    encoding: string;
    totalLines: number;
    scanDone: boolean;
    dirty: boolean;
    editEnabled: boolean;
    hits: number;
  };
  reqLinesForTest(firstLine: number, count: number): Promise<{ firstLine: number; lines: string[]; totals: number[]; offsets: number[] }>;
  searchForTest(needle: string, caseSensitive: boolean): Promise<{ offset: number; length: number }[]>;
  enableEditForTest(): void;
  editLineForTest(line: number, text: string): Promise<void>;
  saveForTest(): Promise<{ ok: boolean; error?: string }>;
  webviewHtmlHasNonce(): boolean;
  setEncodingForTest(setting: string): void;
  getEncodingSetting(): string;
  getLanguage(): string;
  getTabSize(): number;
  /** Persisted zoom: 0 = follow the theme editor font size. */
  getFontSizeForTest(): number;
  reveal(): void;
  dispose(): void;
}

function makeFile(name: string, content: string | Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewbigfile-it-'));
  const f = path.join(dir, name);
  fs.writeFileSync(f, content);
  return f;
}

function rm(f: string): void {
  // Panels hold reader fds on Windows and lock the temp dir — close them first.
  BigFileViewerPanel.disposeAll();
  try {
    fs.rmSync(path.dirname(f), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (e) {
    console.log(`INTEGRATION WARNING: cleanup failed for ${f}: ${String(e)}`);
  }
}

async function openPanel(file: string): Promise<PanelBridge> {
  const panel = (await vscode.commands.executeCommand('viewbigfile.openFile', vscode.Uri.file(file))) as PanelBridge | undefined;
  assert.ok(panel, 'openFile must return the panel instance (test bridge)');
  await panel.getReady();
  return panel;
}

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension('fenyue.viewbigfile');
  assert.ok(ext, 'extension fenyue.viewbigfile not found in test host');
  await ext.activate();

  // The save-time backup prompt (default 'ask') would surface an unclickable
  // dialog in this headless host and abort every save below — pin 'never' for
  // the suite. The ask/always flows are covered manually + by unit tests of
  // the pure backup-name helper.
  await vscode.workspace
    .getConfiguration('viewbigfile')
    .update('saveBackup', 'never', vscode.ConfigurationTarget.Global);

  // 1. open a 2000-line file: lines, exact totals, newline variants, BOM variant
  const lines = Array.from({ length: 2000 }, (_, i) => `row-${i}-payload`).join('\n') + '\n';
  const f1 = makeFile('big-2000.log', lines);
  try {
    const panel = await openPanel(f1);
    const st = panel.getState();
    assert.equal(st.encoding, 'utf8');
    assert.equal(st.totalLines, 2000);
    assert.equal(st.scanDone, true);

    const top = await panel.reqLinesForTest(0, 3);
    assert.deepEqual(top.lines, ['row-0-payload', 'row-1-payload', 'row-2-payload']);
    assert.equal(top.offsets[1], 'row-0-payload\n'.length);
    const bottom = await panel.reqLinesForTest(1999, 1);
    assert.deepEqual(bottom.lines, ['row-1999-payload']);

    // CRLF / lone CR variants
    const fCr = makeFile('cr-mix.log', 'a\r\nb\rc\nd\r\n');
    try {
      const pCr = await openPanel(fCr);
      assert.equal(pCr.getState().totalLines, 4, 'CR/CRLF/LF all count as terminators');
      const cr = await pCr.reqLinesForTest(0, 4);
      assert.deepEqual(cr.lines, ['a', 'b', 'c', 'd']);
      pCr.dispose();
    } finally {
      rm(fCr);
    }
    // UTF-8 BOM variant
    const fBom = makeFile('bom.log', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x\ny\n')]));
    try {
      const pBom = await openPanel(fBom);
      assert.equal(pBom.getState().totalLines, 2);
      const bom = await pBom.reqLinesForTest(0, 2);
      assert.deepEqual(bom.lines, ['x', 'y']);
      pBom.dispose();
    } finally {
      rm(fBom);
    }

    // encoding / language / tab-width surface of the panel
    assert.equal(panel.getEncodingSetting(), 'auto');
    assert.equal(panel.getLanguage(), 'log', '.log files use the log highlighter');
    assert.ok(panel.getTabSize() >= 1, `tab size follows editor.tabSize (got ${panel.getTabSize()})`);

    // BOM-less GBK: auto-detection cannot know the code page (it lands on
    // windows-1252), an explicit switch decodes it; same newline width so the
    // line index is kept and only the decoder is swapped.
    const gbk = Buffer.concat([
      Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('\n', 'latin1'), // 中文
      Buffer.from([0xc4, 0xe3, 0xba, 0xc3]), Buffer.from('\n', 'latin1'), // 你好
    ]);
    const fGbk = makeFile('gbk.txt', gbk);
    try {
      const pGbk = await openPanel(fGbk);
      assert.equal(pGbk.getState().totalLines, 2);
      pGbk.setEncodingForTest('gbk');
      assert.equal(pGbk.getEncodingSetting(), 'gbk');
      assert.equal(pGbk.getState().encoding, 'gbk');
      const dec = await pGbk.reqLinesForTest(0, 2);
      assert.deepEqual(dec.lines, ['中文', '你好'], 'setEncoding must switch line decoding');
      const gbkHit = await pGbk.searchForTest('你好', true);
      assert.equal(gbkHit.length, 1, 'CJK needle must be found in the decoded domain');
      assert.equal(gbkHit[0].offset, 5);
      pGbk.dispose();
    } finally {
      rm(fGbk);
    }

    // 2. search: hit count + first hit offset
    const hits = await panel.searchForTest('row-1999', true);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].offset, lines.indexOf('row-1999'));
    assert.equal(hits[0].length, 8);
    const ci = await panel.searchForTest('ROW-', false);
    assert.equal(ci.length, 2000);
    assert.equal(panel.getState().hits, 2000);

    // 3. same-length edit → in-place save → file re-read matches
    panel.enableEditForTest();
    assert.equal(panel.getState().editEnabled, true);
    await panel.editLineForTest(10, 'X'.repeat(14)); // 'row-10-payload' is 14 chars
    assert.equal(panel.getState().dirty, true);
    const r3 = await panel.saveForTest();
    assert.equal(r3.ok, true, `save (in-place) failed: ${JSON.stringify(r3)}`);
    assert.equal(fs.readFileSync(f1, 'utf8').split('\n')[10], 'X'.repeat(14));

    // 4. variable-length edit → rewrite path → whole file exact
    await panel.editLineForTest(20, 'short');
    const r4 = await panel.saveForTest();
    assert.equal(r4.ok, true, `save (rewrite) failed: ${JSON.stringify(r4)}`);
    const after = fs.readFileSync(f1, 'utf8').split('\n');
    assert.equal(after.length, 2001); // 2000 lines + '' after trailing newline
    assert.equal(after[10], 'X'.repeat(14));
    assert.equal(after[20], 'short');
    assert.equal(after[1999], 'row-1999-payload');

    // 5. external change on disk → save refused
    await panel.editLineForTest(30, 'changed-line');
    const st1 = fs.statSync(f1);
    const bumped = new Date(st1.mtimeMs + 7000);
    fs.utimesSync(f1, bumped, bumped);
    const r5 = await panel.saveForTest();
    assert.equal(r5.ok, false, 'save must be refused after an external mtime change');
    assert.ok(r5.error && r5.error.length > 0, 'refusal carries an error message');
    assert.equal(fs.readFileSync(f1, 'utf8').split('\n')[30], 'row-30-payload', 'refused save must not touch the file');

    // 6. CSP nonce in the webview HTML
    assert.equal(panel.webviewHtmlHasNonce(), true);

    // 7. zoom commands reach the active panel and persist through globalState
    panel.reveal(); // the commands act on the currently active viewer
    await new Promise((r) => setTimeout(r, 100)); // let the view-state change land
    await vscode.commands.executeCommand('viewbigfile.zoomIn');
    let zoomed = 0;
    // one command, then poll the round trip (webview step → host globalState);
    // re-issuing zoomIn in the loop would keep stepping the size, not the wait
    const zoomDeadline = Date.now() + 2000;
    while (Date.now() < zoomDeadline) {
      await new Promise((r) => setTimeout(r, 100));
      zoomed = panel.getFontSizeForTest();
      if (zoomed > 0) break;
    }
    assert.ok(zoomed >= 8 && zoomed <= 40, `zoomIn must persist an explicit 8..40 px size (got ${zoomed})`);
    await vscode.commands.executeCommand('viewbigfile.zoomReset');
    assert.equal(panel.getFontSizeForTest(), 0, 'zoomReset returns to the theme font size');

    // 8. dispose cleanup: reopening the same uri yields a fresh panel
    panel.dispose();
    await new Promise((r) => setTimeout(r, 300));
    const panel2 = await openPanel(f1);
    assert.notEqual(panel2, panel, 'dispose must remove the panel from the singleton map');
    assert.equal(panel2.getState().totalLines, 2000);
    assert.equal(panel2.getState().editEnabled, false, 'fresh panel starts read-only');
    panel2.dispose();
  } finally {
    rm(f1);
  }

  console.log(`INTEGRATION PASS: viewbigfile @${vscode.env.language}`);
}

export async function main(): Promise<void> {
  await run();
}
