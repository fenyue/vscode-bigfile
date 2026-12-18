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
import type { TextProbeRequest, TextProbeSnapshot, TextProbeRow } from '../../viewerPanel.js';
import { lineToScroll } from '../../webview/scrollMath.js';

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
  searchForTest(needle: string, caseSensitive: boolean, hexMode?: boolean): Promise<{ offset: number; length: number }[]>;
  enableEditForTest(): void;
  editLineForTest(line: number, text: string): Promise<void>;
  saveForTest(): Promise<{ ok: boolean; error?: string }>;
  webviewHtmlHasNonce(): boolean;
  webviewHtmlForTest(): string;
  panelTitleForTest(): string;
  setEncodingForTest(setting: string): void;
  getEncodingSetting(): string;
  getLanguage(): string;
  getTabSize(): number;
  /** Persisted zoom: 0 = follow the theme editor font size. */
  getFontSizeForTest(): number;
  // binary (hex) mode surface (T5b)
  isBinaryMode(): boolean;
  bytesPerRowForTest(): number;
  bytesPerGroupForTest(): number;
  /** Scroll the binary grid to a byte offset through the real goto path. */
  gotoOffsetForTest(offset: number): void;
  /** Toolbar word-wrap toggle (session-only). */
  setWordWrap(enabled: boolean): void;
  /** 0-based line jump via the live webview. */
  gotoLine(line: number): void;
  /** Zoom surface: 1 = in, -1 = out, 0 = reset to the theme baseline. */
  zoomBy(dir: 1 | -1 | 0): void;
  /** T11a: drive the test-only text probe (wrap-blank / sel-order / fill-skip). */
  probeTextForTest(req: TextProbeRequest, timeoutMs?: number): Promise<TextProbeSnapshot>;
  /** Re-post the reload message (reload-path probe). */
  reloadForTest(): void;
  probeWebviewForTest(timeoutMs?: number, setScrollLeft?: number): Promise<{
    bodyClass: string;
    statusText: string;
    binary: boolean;
    topByte: number;
    firstRowGapCount: number;
    rowContentWidth: number;
    scrollWidth: number;
    clientWidth: number;
    clientHeight: number;
    scrollTop: number;
    scrollLeft: number;
    firstLine: number;
    firstRowTop: number;
    scrollerTop: number;
    rowHeight: number;
    toolbarText: string;
    statusDisplay: string;
    visibleLo: number;
    visibleHi: number;
    visibleMissingRows: number;
    reloadCount: number;
    lastReqRowsFirstRow: number;
    lastReqRowsCount: number;
    reqRowsSent: number;
  }>;
  getRowsForTest(firstRow: number, count: number): Promise<{
    firstRow: number;
    rows: { offset: number; bytes: number[]; edited: number[]; text: string[] }[];
    totalRows: number;
    size: number;
  }>;
  setSelectionForTest(anchor: number, focus: number): void;
  copyHexForTest(): Promise<string>;
  copyTextForTest(): Promise<string>;
  editByteForTest(offset: number, value: number): void;
  undoForTest(): void;
  editPromptForTest(): { title: string; detail: string };
  /** T12a mode-switch bridge: dispose state + guarded test hooks. */
  readonly disposed: boolean;
  setModeSwitchPromptForTest(
    fn:
      | ((
          title: string,
          detail: string,
          options: string[],
          items?: readonly { title: string; isCloseAffordance?: boolean }[]
        ) => string | undefined | Promise<string | undefined>)
      | undefined,
  ): void;
  viewColumnForTest(): number;
  resourceStatsForTest(): {
    panels: number;
    disposed: boolean;
    readerClosed: boolean;
    disposables: number;
    active: boolean;
  };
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

type WebviewProbeResult = Awaited<ReturnType<PanelBridge['probeWebviewForTest']>>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** T11c binary probe timing/poll constants (viewport-independent settle waits). */
const BINARY_PROBE_SETTLE_MS = 120;
const BINARY_PROBE_POLL_MS = 50;
const BINARY_PROBE_POLL_ATTEMPTS = 40;
const BINARY_PROBE_PANEL_SETTLE_MS = 200;
const BINARY_PROBE_CLEANUP_MS = 150;

/** Poll the live webview probe until `ok` holds (one command is issued by the
 * caller; this loop only re-queries the probe, never re-sends the action). */
async function waitProbe(
  panel: PanelBridge,
  ok: (p: WebviewProbeResult) => boolean,
  what: string,
  timeoutMs = 4000,
): Promise<WebviewProbeResult> {
  const deadline = Date.now() + timeoutMs;
  let p = await panel.probeWebviewForTest();
  while (!ok(p) && Date.now() < deadline) {
    await sleep(50);
    p = await panel.probeWebviewForTest();
  }
  assert.ok(
    ok(p),
    `${what} — probe bodyClass="${p.bodyClass}" scrollTop=${p.scrollTop} scrollLeft=${p.scrollLeft} ` +
      `firstLine=${p.firstLine} firstRowTop=${p.firstRowTop} scrollerTop=${p.scrollerTop} ` +
      `rowHeight=${p.rowHeight} scrollWidth=${p.scrollWidth} clientWidth=${p.clientWidth} ` +
      `reloadCount=${p.reloadCount} toolbar="${p.toolbarText}"`,
  );
  return p;
}

/** Wait for the background line scan to settle at a known line count. */
async function waitScanDone(panel: PanelBridge, totalLines: number, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = panel.getState();
    if (st.scanDone && st.totalLines === totalLines) return;
    await sleep(50);
  }
  const st = panel.getState();
  assert.fail(`line scan must finish at ${totalLines} lines (scanDone=${st.scanDone}, totalLines=${st.totalLines})`);
}

// ---- T11c binary-selection probe channel (test-only) ----
// The integration suite talks directly to the live webview's binary probe
// actions (pointer dispatch + DOM/layout counters), matching the scout probe.

type ProbeData = Record<string, any>;

interface RawWebviewLike {
  postMessage(msg: unknown): Thenable<boolean>;
  onDidReceiveMessage(listener: (msg: unknown) => void): { dispose(): void };
}

interface BinaryProbeHost {
  selMessages: number;
  lastSelectionChanged?: { anchor: number; focus: number };
  send(action: string, params?: Record<string, unknown>): Promise<ProbeData>;
  dispose(): void;
}

function attachBinaryProbe(panel: PanelBridge): BinaryProbeHost {
  const raw = panel as unknown as { panel?: { webview?: RawWebviewLike } };
  const webview = raw.panel?.webview;
  assert.ok(webview, 'raw webview channel must be reachable for the T11c binary probe');
  const pending = new Map<number, { resolve: (v: ProbeData) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let rid = 0;
  const host: BinaryProbeHost = {
    selMessages: 0,
    send(action, params) {
      return new Promise<ProbeData>((resolve, reject) => {
        const id = ++rid;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`binary probe timeout action=${action} id=${id}`));
        }, 30000);
        pending.set(id, { resolve, reject, timer });
        void webview.postMessage({ type: 'binaryTestAction', id, action, params: params ?? {} }).then(undefined, (err: unknown) => {
          const p = pending.get(id);
          if (!p) return;
          pending.delete(id);
          clearTimeout(p.timer);
          p.reject(err instanceof Error ? err : new Error(String(err)));
        });
      });
    },
    dispose() {
      for (const p of pending.values()) clearTimeout(p.timer);
      pending.clear();
      sub.dispose();
    },
  };
  const sub = webview.onDidReceiveMessage((msg: unknown) => {
    if (!msg || typeof msg !== 'object') return;
    const m = msg as { type?: string; id?: number; ok?: boolean; data?: ProbeData; error?: string; anchor?: number; focus?: number };
    if (m.type === 'selectionChanged') {
      host.selMessages++;
      const anchor = Number(m.anchor);
      const focus = Number(m.focus);
      if (Number.isFinite(anchor) && Number.isFinite(focus)) host.lastSelectionChanged = { anchor, focus };
      return;
    }
    if (m.type === 'binaryTestResult' && typeof m.id === 'number') {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.data ?? {});
      else p.reject(new Error(`binary probe action failed: ${m.error ?? 'unknown'}`));
    }
  });
  return host;
}

function binaryProbeLayoutReads(counts: ProbeData): number {
  return (
    Number(counts.readClientHeight ?? 0) +
    Number(counts.readClientWidth ?? 0) +
    Number(counts.readOffsetWidth ?? 0) +
    Number(counts.readOffsetHeight ?? 0) +
    Number(counts.readScrollWidth ?? 0) +
    Number(counts.readScrollHeight ?? 0) +
    Number(counts.readGbr ?? 0)
  );
}

async function openPanel(file: string): Promise<PanelBridge> {
  const panel = (await vscode.commands.executeCommand('viewbigfile.openFile', vscode.Uri.file(file))) as PanelBridge | undefined;
  assert.ok(panel, 'openFile must return the panel instance (test bridge)');
  await panel.getReady();
  return panel;
}

/** Horizontal-scroll regression probe: when the fixed-column grid is wider
 * than the viewport, the scroller must expose the wider scroll range. */
function assertGridScroll(
  p: { rowContentWidth: number; scrollWidth: number; clientWidth: number },
  label: string,
): void {
  if (p.rowContentWidth > p.clientWidth) {
    assert.ok(
      p.scrollWidth > p.clientWidth,
      `${label}: grid wider than viewport must expose horizontal scroll (row=${p.rowContentWidth}, client=${p.clientWidth}, scroll=${p.scrollWidth})`,
    );
  } else {
    assert.ok(p.scrollWidth >= p.clientWidth, `${label}: scroller scrollWidth must cover clientWidth`);
  }
}

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension('fenyue.viewbigfile');
  assert.ok(ext, 'extension fenyue.viewbigfile not found in test host');
  await ext.activate();
  if (process.env.VIEWBIGFILE_IT_ONLY === 't12b') {
    await runT12bChecks();
    console.log(`INTEGRATION PASS (t12b only): viewbigfile @${vscode.env.language}`);
    return;
  }

  // The save-time backup prompt (default 'ask') would surface an unclickable
  // dialog in this headless host and abort every save below — pin 'never' for
  // the suite. The ask/always flows are covered manually + by unit tests of
  // the pure backup-name helper. Pinned in a try/finally: the user's Global
  // setting is restored even when an assert fails mid-suite.
  const cfg = vscode.workspace.getConfiguration('viewbigfile');
  const prevSaveBackup = cfg.inspect<string>('saveBackup')?.globalValue;
  const prevBpr = cfg.inspect<number>('binary.bytesPerRow')?.globalValue;
  const prevBpg = cfg.inspect<number>('binary.bytesPerGroup')?.globalValue;
  await cfg.update('saveBackup', 'never', vscode.ConfigurationTarget.Global);
  // Body keeps its indentation: the whole suite runs inside this guard.
  try {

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

  // 8b. T10a nowrap wrap-toggle + compressed grid + horizontal zoom preservation
  // (a) small fullwrap file: unchecking wrap rewrites the spacer so gotoLine works.
  const smallNowrapLines =
    Array.from({ length: 400 }, (_, i) => `small-${i}-${'x'.repeat(30)}`).join('\n') + '\n';
  const fSmallNowrap = makeFile('nowrap-small.log', smallNowrapLines);
  try {
    const p = await openPanel(fSmallNowrap);
    await waitScanDone(p, 400);
    p.setWordWrap(true);
    await waitProbe(
      p,
      (q) => q.bodyClass.split(/\s+/).includes('fullwrap') && q.rowHeight > 0,
      'nowrap-small: small file enters fullwrap',
    );
    p.gotoLine(300);
    await waitProbe(p, (q) => Math.abs(q.firstLine - 300) <= 1, 'nowrap-small: gotoLine(300) under wrap');
    p.setWordWrap(false);
    await waitProbe(
      p,
      (q) =>
        !q.bodyClass.split(/\s+/).includes('fullwrap') &&
        !q.bodyClass.split(/\s+/).includes('wrap') &&
        q.rowHeight > 0,
      'nowrap-small: unchecking wrap leaves fullwrap',
    );
    p.gotoLine(200);
    const hit = await waitProbe(
      p,
      (q) => Math.abs(q.firstLine - 200) <= 1 && q.scrollTop > 100 * q.rowHeight,
      'nowrap-small: gotoLine(200) reachable after wrap=false',
    );
    const topGap = Math.abs(hit.firstRowTop - hit.scrollerTop);
    assert.ok(
      topGap <= hit.rowHeight + 1,
      `nowrap-small: first visible row must sit at the viewport top (gap=${topGap}, rowH=${hit.rowHeight})`,
    );
    assert.ok(
      hit.scrollTop >= 150 * hit.rowHeight,
      `nowrap-small: gotoLine(200) must scroll past one screen (scrollTop=${hit.scrollTop}, rowH=${hit.rowHeight})`,
    );
    assert.doesNotMatch(hit.toolbarText, /Read-only|只读/, 'nowrap-small: non-edit toolbar must not show Read-only');
    p.dispose();
    await sleep(200);
  } finally {
    rm(fSmallNowrap);
  }

  // (b) 100k-line file, wrap=false: compressed virtual grid keeps the top row
  // at the viewport top (render block translateY matches the scroll mapping).
  const bigNowrapLines =
    Array.from({ length: 100000 }, (_, i) => `${String(i).padStart(5, '0')} abcdefghij`).join('\n') + '\n';
  const fBigNowrap = makeFile('nowrap-large-100k.log', bigNowrapLines);
  try {
    const p = await openPanel(fBigNowrap);
    await waitScanDone(p, 100000);
    p.setWordWrap(false);
    await waitProbe(
      p,
      (q) => !q.bodyClass.split(/\s+/).includes('wrap') && !q.bodyClass.split(/\s+/).includes('fullwrap'),
      'nowrap-large: 100k file leaves wrap',
    );
    for (const target of [50000, 90000, 99999]) {
      p.gotoLine(target);
      const q = await waitProbe(
        p,
        (r) => r.firstLine === target || r.firstLine === target - 1,
        `nowrap-large: gotoLine(${target})`,
      );
      const gap = Math.abs(q.firstRowTop - q.scrollerTop);
      assert.ok(
        gap <= q.rowHeight + 1,
        `nowrap-large: line ${target} top row must stay at viewport top (gap=${gap}, rowH=${q.rowHeight}, scrollTop=${q.scrollTop})`,
      );
      assert.ok(q.scrollTop > 0, `nowrap-large: line ${target} must scroll (scrollTop=${q.scrollTop})`);
    }
    console.log(
      'nowrap-large PASS: 100k nowrap first-row top within one row height at 50%/90%/100%, wrap toggle + scrollLeft preserved',
    );
    p.dispose();
    await sleep(200);
  } finally {
    rm(fBigNowrap);
  }

  // (c) long-line file: scrollLeft=300 survives zoomIn without collapsing width.
  const longNowrapLines =
    ['A'.repeat(1200), ...Array.from({ length: 199 }, (_, i) => `row-${i}-${'z'.repeat(20)}`)].join('\n') + '\n';
  const fLongNowrap = makeFile('nowrap-long.log', longNowrapLines);
  try {
    const p = await openPanel(fLongNowrap);
    await waitScanDone(p, 200);
    p.setWordWrap(false);
    await waitProbe(
      p,
      (q) =>
        !q.bodyClass.split(/\s+/).includes('wrap') &&
        !q.bodyClass.split(/\s+/).includes('fullwrap') &&
        q.scrollWidth > q.clientWidth + 100,
      'nowrap-hscroll: long-line file nowrap overflows horizontally',
    );
    p.gotoLine(120);
    await waitProbe(p, (q) => Math.abs(q.firstLine - 120) <= 1, 'nowrap-hscroll: gotoLine(120) on long-line file');
    const beforeZoom = await p.probeWebviewForTest(3000, 300);
    assert.ok(
      beforeZoom.scrollLeft >= 290 && beforeZoom.scrollLeft <= 301,
      `nowrap-hscroll: probe must set scrollLeft≈300 (got ${beforeZoom.scrollLeft})`,
    );
    p.zoomBy(1);
    const afterZoom = await waitProbe(
      p,
      (q) => q.rowHeight > beforeZoom.rowHeight,
      `nowrap-hscroll: zoomIn applies a larger row height (before=${beforeZoom.rowHeight})`,
    );
    const newMaxLeft = Math.max(0, afterZoom.scrollWidth - afterZoom.clientWidth);
    const expectedLeft = Math.min(300, newMaxLeft);
    assert.ok(
      afterZoom.scrollLeft >= expectedLeft - 1,
      `nowrap-hscroll: zoomIn must preserve scrollLeft (want >=${expectedLeft - 1}, got=${afterZoom.scrollLeft}, max=${newMaxLeft})`,
    );
    assert.ok(
      afterZoom.scrollLeft <= expectedLeft + 1,
      `nowrap-hscroll: zoomIn must not overshoot saved scrollLeft (want <=${expectedLeft + 1}, got=${afterZoom.scrollLeft})`,
    );
    assert.ok(
      afterZoom.scrollWidth > afterZoom.clientWidth + 100,
      `nowrap-hscroll: content width must not collapse on zoom (scroll=${afterZoom.scrollWidth}, client=${afterZoom.clientWidth})`,
    );
    // Wait for the webview's persisted size round trip before resetting so the
    // zoomIn message cannot land after zoomReset and re-apply a stale size.
    const fontDeadline = Date.now() + 2000;
    while (Date.now() < fontDeadline && p.getFontSizeForTest() === 0) await sleep(50);
    assert.ok(p.getFontSizeForTest() > 0, 'nowrap-hscroll: zoomIn must persist the host font size');
    p.zoomBy(0);
    await waitProbe(
      p,
      (q) => Math.abs(q.rowHeight - beforeZoom.rowHeight) <= 1,
      `nowrap-hscroll: zoomReset restores the row height (before=${beforeZoom.rowHeight})`,
    );
    p.dispose();
    await sleep(200);
  } finally {
    rm(fLongNowrap);
  }

  // (d) reload path: cleared historical width (truncated file) + preserved
  // horizontal position while the first reload frame has empty rows.
  const reloadLines =
    ['A'.repeat(1600), 'b-short-1', 'b-short-2', 'b-short-3', 'b-short-4'].join('\n') + '\n';
  const fReload = makeFile('nowrap-reload.log', reloadLines);
  try {
    const p = await openPanel(fReload);
    await waitScanDone(p, 5);
    p.setWordWrap(false);
    await waitProbe(
      p,
      (q) => q.scrollWidth > q.clientWidth + 500 && q.rowHeight > 0,
      'nowrap-reload: wide line overflows horizontally',
    );
    p.gotoLine(0);
    const beforeReload = await p.probeWebviewForTest(3000, 300);
    assert.ok(
      beforeReload.scrollLeft >= 290 && beforeReload.scrollLeft <= 301,
      `nowrap-reload: probe must set scrollLeft≈300 (got ${beforeReload.scrollLeft})`,
    );
    p.reloadForTest();
    const afterReload = await waitProbe(
      p,
      (q) =>
        q.reloadCount > beforeReload.reloadCount &&
        q.scrollLeft >= 290 &&
        q.scrollLeft <= 301 &&
        q.scrollWidth > q.clientWidth + 500,
      'nowrap-reload: reload remeasures width and restores scrollLeft (not consumed by empty frame)',
    );
    assert.ok(afterReload.reloadCount > beforeReload.reloadCount, 'nowrap-reload: reload message handled');
    // Truncate the long line through a real rewrite save -> reload: the old
    // historical max width must be dropped so no blank tail remains.
    p.enableEditForTest();
    await p.editLineForTest(0, 'A');
    const reloadSave = await p.saveForTest();
    assert.equal(reloadSave.ok, true, `nowrap-reload: rewrite save failed: ${JSON.stringify(reloadSave)}`);
    await waitScanDone(p, 5);
    const afterTruncate = await waitProbe(
      p,
      (q) =>
        q.reloadCount > afterReload.reloadCount &&
        q.scrollWidth <= q.clientWidth + 1 &&
        q.scrollLeft === 0,
      'nowrap-reload: truncated reload clears old width and clamps scrollLeft',
    );
    assert.ok(
      afterTruncate.scrollWidth <= afterTruncate.clientWidth + 1,
      `nowrap-reload: old max width must be cleared (scroll=${afterTruncate.scrollWidth}, client=${afterTruncate.clientWidth})`,
    );
    assert.equal(afterTruncate.scrollLeft, 0, 'nowrap-reload: scrollLeft clamps to 0 after truncation');
    p.dispose();
    await sleep(200);
  } finally {
    rm(fReload);
  }

  // 9. binary (hex) mode (T5b): openAsBinary → rows → copyHex/copyText →
  //    bytesPerRow config → hex search → byte edit → in-place save
  const binBytes = Buffer.concat([
    Buffer.from([0xde, 0xad, 0xbe, 0xef]),
    Buffer.from('hello binary world\n', 'latin1'),
    // trailing zeros keep the grid scrollable (T8c scroll-anchor probe)
    Buffer.alloc(64 * 1024, 0x00),
  ]);
  const fBin = makeFile('bin-fix.dat', binBytes);
  try {
    // one command, then bridge calls (no command loop — reveal not needed: the
    // bridge acts on the returned instance, not on the active panel)
    const bp = (await vscode.commands.executeCommand(
      'viewbigfile.openAsBinary',
      vscode.Uri.file(fBin),
    )) as PanelBridge | undefined;
    assert.ok(bp, 'openAsBinary must return the panel instance (test bridge)');
    await bp.getReady();
    assert.equal(bp.isBinaryMode(), true, 'openAsBinary panel must be in binary mode');
    assert.equal(bp.bytesPerRowForTest(), 16, 'default bytesPerRow is 16');
    assert.equal(bp.bytesPerGroupForTest(), 1, 'default bytesPerGroup is 1 (hexfile default)');
    assert.equal(bp.panelTitleForTest(), 'HEX — bin-fix.dat', 'binary panel title carries the HEX prefix');
    const bHtml = bp.webviewHtmlForTest();
    assert.ok(bHtml.includes('<div id="status"></div>'), 'binary HTML carries the #status bottom bar');
    assert.ok(bHtml.includes('body.binary #status'), 'status visibility is scoped to body.binary');
    assert.ok(bHtml.includes('body.binary #ctxmenu'), 'context menu CSS is scoped to body.binary (T8b)');
    const binPrompt = bp.editPromptForTest();
    assert.match(binPrompt.title, /overwrite|覆盖/i, `binary edit prompt title must mention overwrite (got "${binPrompt.title}")`);
    assert.match(binPrompt.detail, /overwrite|覆盖/i, `binary edit prompt must describe overwrite editing (got "${binPrompt.detail}")`);
    assert.doesNotMatch(binPrompt.detail, /whole lines|整行/i, 'binary prompt must not reuse text whole-line warning');
    const st9 = bp.getState();
    assert.equal(st9.size, binBytes.length);
    assert.equal(st9.totalLines, Math.ceil(binBytes.length / 16), 'binary totalLines = hex row count');
    assert.equal(st9.scanDone, true, 'binary mode has no line scan to wait for');

    // real webview DOM: body carries .binary (fixing the dead CSS) and the
    // bottom status bar renders Size/Encoding/Offset (T8a)
    const probe = await bp.probeWebviewForTest();
    assert.equal(probe.binary, true, 'webview reports binary mode');
    assert.ok(probe.bodyClass.split(/\s+/).includes('binary'), `body class must include binary (got "${probe.bodyClass}")`);
    assert.match(probe.statusText, /Offset|偏移/, `status bar must carry Offset (got "${probe.statusText}")`);
    assert.match(probe.statusText, /0x0/, `empty selection offset shows cursor 0x0 (got "${probe.statusText}")`);
    assert.match(probe.statusText, /Size|大小/);
    assert.match(probe.statusText, /Encoding|编码/);
    assert.match(probe.statusText, /Row|行/, `status bar must carry Row r/n (got "${probe.statusText}")`);
    assert.match(probe.statusText, /0x0 \(0\)/, `offset must include decimal bytes (got "${probe.statusText}")`);
    assert.doesNotMatch(probe.toolbarText, /Read-only|只读/, 'binary non-edit toolbar must not show Read-only');
    let initialProbe = probe;
    const initialWidthDeadline = Date.now() + 2000;
    while (initialWidthDeadline > Date.now() && initialProbe.rowContentWidth <= 0) {
      await new Promise((r) => setTimeout(r, 50));
      initialProbe = await bp.probeWebviewForTest();
    }
    assert.ok(initialProbe.rowContentWidth > 0, 'binary grid must measure a positive row content width');
    assertGridScroll(initialProbe, 'initial binary grid');

    // T9c (+0.4.9 K5 prefetch): reqRows is the missing run widened by at most
    // one screen of rows each side (prefetch), never a whole-window refetch.
    // The initial fill covers the visible window plus its prefetch margins, so
    // a one-row scroll often needs no new request at all; when the shifted
    // window does expose a gap, the request stays inside the prefetched bounds.
    assert.ok(initialProbe.reqRowsSent >= 1, 'initial binary render must emit a reqRows');
    assert.equal(initialProbe.lastReqRowsFirstRow, 0, 'initial fill starts at row 0');
    assert.ok(
      initialProbe.lastReqRowsCount > 2,
      `initial visible window request should cover several rows (got ${initialProbe.lastReqRowsCount})`,
    );
    const initReqFirst = initialProbe.lastReqRowsFirstRow;
    const initReqCount = initialProbe.lastReqRowsCount;
    const initSent = initialProbe.reqRowsSent;
    bp.gotoOffsetForTest(16); // row 1 at bytesPerRow 16
    let stepProbe = await bp.probeWebviewForTest();
    const stepDeadline = Date.now() + 4000;
    while (Date.now() < stepDeadline && (stepProbe.topByte !== 16 || stepProbe.visibleMissingRows > 0)) {
      await sleep(50);
      stepProbe = await bp.probeWebviewForTest();
    }
    const prefetchRows = Math.max(
      1,
      Math.ceil(stepProbe.clientHeight / Math.max(1, stepProbe.rowHeight || 1)),
    );
    const stepDiag =
      `initSent=${initSent}, initFirst=${initReqFirst}, initCount=${initReqCount}, initReqEnd=${initReqFirst + initReqCount}, ` +
      `prefetchRows=${prefetchRows}, ` +
      `got=${stepProbe.reqRowsSent}, topByte=${stepProbe.topByte}, lastFirst=${stepProbe.lastReqRowsFirstRow}, ` +
      `lastCount=${stepProbe.lastReqRowsCount}, clientHeight=${stepProbe.clientHeight}, scrollWidth=${stepProbe.scrollWidth}, ` +
      `clientWidth=${stepProbe.clientWidth}, scrollTop=${stepProbe.scrollTop}, rowContentWidth=${stepProbe.rowContentWidth}, ` +
      `firstLine=${stepProbe.firstLine}, rowHeight=${stepProbe.rowHeight}, visibleLo=${stepProbe.visibleLo}, ` +
      `visibleHi=${stepProbe.visibleHi}, visibleMissingRows=${stepProbe.visibleMissingRows}`;
    assert.equal(stepProbe.topByte, 16, `one-row scroll lands on row 1 (${stepDiag})`);
    assert.equal(stepProbe.visibleMissingRows, 0, `one-row scroll leaves every visible row cached (${stepDiag})`);
    assert.ok(
      stepProbe.reqRowsSent === initSent || stepProbe.reqRowsSent === initSent + 1,
      `one-row scroll emits 0 or 1 new reqRows (${stepDiag})`,
    );
    if (stepProbe.reqRowsSent === initSent + 1) {
      // The gap is the shifted window's missing run; the request may extend up
      // to one screen of prefetch rows before and after that run.
      assert.ok(
        stepProbe.lastReqRowsFirstRow >= initReqFirst + initReqCount - 1 - prefetchRows,
        `reqRows stays within one screen of prefetch before the missing run (${stepDiag})`,
      );
      // Real upper bound = the missing run (one row here) + one prefetch
      // screen each side; the old prefetchRows*4 slack let a whole-window
      // refetch pass.
      assert.ok(
        stepProbe.lastReqRowsCount <= prefetchRows * 2 + 4,
        `reqRows is a bounded missing run + prefetch, not the whole window (${stepDiag})`,
      );
    }

    const rows = await bp.getRowsForTest(0, 2);
    assert.equal(rows.rows.length, 2, 'two rows served');
    assert.equal(rows.rows[0].offset, 0);
    assert.deepEqual(rows.rows[0].bytes.slice(0, 4), [0xde, 0xad, 0xbe, 0xef], 'row bytes read from disk');
    assert.equal(rows.rows[0].text.length, 16, 'exactly one text cell per byte');
    assert.equal(rows.totalRows, Math.ceil(binBytes.length / 16));

    // copy the first 4 bytes as the "DE AD BE EF" byte string
    bp.setSelectionForTest(0, 3);
    const hex = await bp.copyHexForTest();
    assert.equal(hex, 'DE AD BE EF', `copyHex must round-trip the bytes (got ${hex})`);
    // copy the ascii run as decoded text
    bp.setSelectionForTest(4, 21);
    const txt = await bp.copyTextForTest();
    assert.equal(txt, 'hello binary world', `copyText must decode the selection (got ${JSON.stringify(txt)})`);

    // copyHex / copyText commands hit the active binary panel (T8a). Write a
    // sentinel first so an already-matching clipboard cannot fake a pass (T8c).
    bp.setSelectionForTest(0, 3);
    bp.reveal();
    await new Promise((r) => setTimeout(r, 200)); // let the active-panel view state land
    const sentinelHex = `sentinel-hex-${Date.now()}`;
    await vscode.env.clipboard.writeText(sentinelHex);
    assert.equal(await vscode.env.clipboard.readText(), sentinelHex, 'clipboard sentinel before copyHex');
    await vscode.commands.executeCommand('viewbigfile.copyHex');
    let clipHex = '';
    const clipDeadline = Date.now() + 2000;
    while (Date.now() < clipDeadline) {
      clipHex = await vscode.env.clipboard.readText();
      if (clipHex === 'DE AD BE EF') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(clipHex, 'DE AD BE EF', 'viewbigfile.copyHex writes the hex byte string to the clipboard');
    bp.setSelectionForTest(4, 21);
    const sentinelText = `sentinel-text-${Date.now()}`;
    await vscode.env.clipboard.writeText(sentinelText);
    assert.equal(await vscode.env.clipboard.readText(), sentinelText, 'clipboard sentinel before copyText');
    await vscode.commands.executeCommand('viewbigfile.copyText');
    let clipText = '';
    const clipTextDeadline = Date.now() + 2000;
    while (Date.now() < clipTextDeadline) {
      clipText = await vscode.env.clipboard.readText();
      if (clipText === 'hello binary world') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(clipText, 'hello binary world', 'viewbigfile.copyText writes decoded text to the clipboard');

    // bytesPerGroup hot-config (T8a/T8c): 4 then back to default 1. Scroll to
    // a known byte first and probe the live webview: the group gap count must
    // change while the top byte (scroll anchor) stays put.
    const bpgAnchorByte = 16 * 200;
    bp.gotoOffsetForTest(bpgAnchorByte);
    let beforeBpg = await bp.probeWebviewForTest();
    const anchorDeadline = Date.now() + 2000;
    while (
      anchorDeadline > Date.now() &&
      (beforeBpg.topByte !== bpgAnchorByte || beforeBpg.firstRowGapCount !== 15 || beforeBpg.rowContentWidth <= 0)
    ) {
      await new Promise((r) => setTimeout(r, 50));
      beforeBpg = await bp.probeWebviewForTest();
    }
    assert.equal(beforeBpg.topByte, bpgAnchorByte, 'binary view scrolled to row 200 (byte anchor)');
    assert.equal(beforeBpg.firstRowGapCount, 15, 'group 1: gap after every byte except the row last column');
    const group1Width = beforeBpg.rowContentWidth;
    assert.ok(group1Width > 0, 'group-1 row content width is positive');
    await cfg.update('binary.bytesPerGroup', 4, vscode.ConfigurationTarget.Global);
    const bpgDeadline = Date.now() + 2000;
    while (bpgDeadline > Date.now() && bp.bytesPerGroupForTest() !== 4) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(bp.bytesPerGroupForTest(), 4, 'binary.bytesPerGroup hot-config must reach the panel');
    let afterBpg = await bp.probeWebviewForTest();
    const gapDeadline = Date.now() + 2000;
    while (gapDeadline > Date.now() && afterBpg.firstRowGapCount !== 3) {
      await new Promise((r) => setTimeout(r, 50));
      afterBpg = await bp.probeWebviewForTest();
    }
    assert.equal(afterBpg.firstRowGapCount, 3, 'group 4: 16-byte row shows 3 group gaps');
    assert.equal(afterBpg.topByte, bpgAnchorByte, 'bytesPerGroup hot-switch keeps the byte anchor');
    assert.ok(
      afterBpg.rowContentWidth > 0 && afterBpg.rowContentWidth < group1Width,
      `group 4 grid must be narrower than group 1 (got ${afterBpg.rowContentWidth} vs ${group1Width})`,
    );
    assertGridScroll(afterBpg, 'group 4');
    await cfg.update('binary.bytesPerGroup', 1, vscode.ConfigurationTarget.Global);
    const bpgBack = Date.now() + 2000;
    while (bpgBack > Date.now() && bp.bytesPerGroupForTest() !== 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(bp.bytesPerGroupForTest(), 1, 'bytesPerGroup restores to 1');
    let backBpg = await bp.probeWebviewForTest();
    const gapBackDeadline = Date.now() + 2000;
    while (gapBackDeadline > Date.now() && backBpg.firstRowGapCount !== 15) {
      await new Promise((r) => setTimeout(r, 50));
      backBpg = await bp.probeWebviewForTest();
    }
    assert.equal(backBpg.firstRowGapCount, 15, 'group 1 restores 15 gaps per row');
    assert.equal(backBpg.topByte, bpgAnchorByte, 'bytesPerGroup restore keeps the byte anchor');
    assert.ok(
      Math.abs(backBpg.rowContentWidth - group1Width) <= 1,
      `group 1 row width must restore (got ${backBpg.rowContentWidth} vs ${group1Width})`,
    );

    // bytesPerRow setting reaches the open panel and re-grids the live webview:
    // 16→32 keeps the same byte anchor, doubles the columns and widens the grid.
    await vscode.workspace
      .getConfiguration('viewbigfile')
      .update('binary.bytesPerRow', 32, vscode.ConfigurationTarget.Global);
    const bprDeadline = Date.now() + 2000;
    while (Date.now() < bprDeadline && bp.bytesPerRowForTest() !== 32) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(bp.bytesPerRowForTest(), 32, 'binary.bytesPerRow hot-config must reach the panel');
    let afterBpr = await bp.probeWebviewForTest();
    const bprProbeDeadline = Date.now() + 2000;
    while (
      bprProbeDeadline > Date.now() &&
      (afterBpr.topByte !== bpgAnchorByte || afterBpr.firstRowGapCount !== 31 || afterBpr.rowContentWidth <= group1Width)
    ) {
      await new Promise((r) => setTimeout(r, 50));
      afterBpr = await bp.probeWebviewForTest();
    }
    assert.equal(afterBpr.topByte, bpgAnchorByte, 'bytesPerRow 16→32 re-anchors on the same byte');
    assert.equal(afterBpr.firstRowGapCount, 31, '32-byte row shows 31 group gaps');
    assert.ok(
      afterBpr.rowContentWidth > group1Width * 1.5,
      `32-byte grid must be wider than 16-byte grid (got ${afterBpr.rowContentWidth} vs ${group1Width})`,
    );
    assertGridScroll(afterBpr, 'bpr 32');

    // T9c: horizontal scrollLeft survives bytesPerGroup hot-switches on an
    // overflowing grid (measurement must not clamp it to 0), and narrowing the
    // grid shrinks the scroller's horizontal range instead of keeping an old
    // wider width.
    assert.ok(
      afterBpr.rowContentWidth > afterBpr.clientWidth,
      `32-byte grid must overflow the test viewport for scroll checks (row=${afterBpr.rowContentWidth}, client=${afterBpr.clientWidth})`,
    );
    const wideMaxLeft = afterBpr.scrollWidth - afterBpr.clientWidth;
    assert.ok(
      wideMaxLeft > 0,
      `overflowing grid must expose a horizontal scroll range (scroll=${afterBpr.scrollWidth}, client=${afterBpr.clientWidth})`,
    );
    await vscode.workspace
      .getConfiguration('viewbigfile')
      .update('binary.bytesPerGroup', 2, vscode.ConfigurationTarget.Global);
    const bpg2Deadline = Date.now() + 2000;
    while (Date.now() < bpg2Deadline && bp.bytesPerGroupForTest() !== 2) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(bp.bytesPerGroupForTest(), 2, 'bytesPerGroup hot-config to 2 reaches the panel');
    let group2Probe = await bp.probeWebviewForTest();
    const group2Deadline = Date.now() + 2000;
    while (
      group2Deadline > Date.now() &&
      (group2Probe.firstRowGapCount !== 15 || group2Probe.rowContentWidth >= afterBpr.rowContentWidth)
    ) {
      await new Promise((r) => setTimeout(r, 50));
      group2Probe = await bp.probeWebviewForTest();
    }
    assert.equal(group2Probe.firstRowGapCount, 15, 'group 2 on 32-byte grid shows 15 gaps');
    assert.ok(
      group2Probe.rowContentWidth < afterBpr.rowContentWidth,
      `group 2 grid must be narrower than group 1 (got ${group2Probe.rowContentWidth} vs ${afterBpr.rowContentWidth})`,
    );
    assert.ok(
      group2Probe.scrollWidth <= afterBpr.scrollWidth,
      `narrowed grid scrollWidth must not exceed the wide range (got ${group2Probe.scrollWidth} vs ${afterBpr.scrollWidth})`,
    );
    const group2MaxLeft = Math.max(0, group2Probe.scrollWidth - group2Probe.clientWidth);
    assert.ok(
      group2MaxLeft > 0,
      `group 2 grid must still overflow the viewport (scroll=${group2Probe.scrollWidth}, client=${group2Probe.clientWidth})`,
    );
    const savedLeftTarget = Math.max(1, Math.min(40, Math.floor(group2MaxLeft / 2)));
    const leftSetProbe = await bp.probeWebviewForTest(3000, savedLeftTarget);
    assert.ok(
      leftSetProbe.scrollLeft > 0 && Math.abs(leftSetProbe.scrollLeft - savedLeftTarget) <= 1,
      `probe must be able to position horizontal scroll (want ${savedLeftTarget}, got ${leftSetProbe.scrollLeft})`,
    );
    // Narrow further: group 2→4 must keep the horizontal position.
    await vscode.workspace
      .getConfiguration('viewbigfile')
      .update('binary.bytesPerGroup', 4, vscode.ConfigurationTarget.Global);
    const bpg4Deadline = Date.now() + 2000;
    while (Date.now() < bpg4Deadline && bp.bytesPerGroupForTest() !== 4) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(bp.bytesPerGroupForTest(), 4, 'bytesPerGroup hot-config to 4 reaches the panel');
    let group4Probe = await bp.probeWebviewForTest();
    const group4Deadline = Date.now() + 2000;
    while (
      group4Deadline > Date.now() &&
      (group4Probe.firstRowGapCount !== 7 || group4Probe.rowContentWidth >= group2Probe.rowContentWidth)
    ) {
      await new Promise((r) => setTimeout(r, 50));
      group4Probe = await bp.probeWebviewForTest();
    }
    assert.equal(group4Probe.firstRowGapCount, 7, 'group 4 on 32-byte grid shows 7 gaps');
    assert.ok(
      group4Probe.rowContentWidth < group2Probe.rowContentWidth,
      `group 4 grid must be narrower than group 2 (got ${group4Probe.rowContentWidth} vs ${group2Probe.rowContentWidth})`,
    );
    assert.ok(
      group4Probe.scrollWidth <= group2Probe.scrollWidth,
      `group 4 scrollWidth must shrink (got ${group4Probe.scrollWidth} vs ${group2Probe.scrollWidth})`,
    );
    const group4MaxLeft = Math.max(0, group4Probe.scrollWidth - group4Probe.clientWidth);
    const expectedGroup4Left = Math.min(savedLeftTarget, group4MaxLeft);
    assert.ok(
      expectedGroup4Left > 0 && Math.abs(group4Probe.scrollLeft - expectedGroup4Left) <= 1,
      `bytesPerGroup hot-switch must preserve scrollLeft (want ${expectedGroup4Left}, got ${group4Probe.scrollLeft})`,
    );
    // Restore group 1 for the next assertions.
    await vscode.workspace
      .getConfiguration('viewbigfile')
      .update('binary.bytesPerGroup', 1, vscode.ConfigurationTarget.Global);
    const bpgRestoreDeadline = Date.now() + 2000;
    while (Date.now() < bpgRestoreDeadline && bp.bytesPerGroupForTest() !== 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(bp.bytesPerGroupForTest(), 1, 'bytesPerGroup restores to 1 after wide-grid scroll checks');
    let restoredGroupProbe = await bp.probeWebviewForTest();
    const bpgRestoreProbeDeadline = Date.now() + 2000;
    while (
      bpgRestoreProbeDeadline > Date.now() &&
      (restoredGroupProbe.firstRowGapCount !== 31 ||
        Math.abs(restoredGroupProbe.rowContentWidth - afterBpr.rowContentWidth) > 1)
    ) {
      await new Promise((r) => setTimeout(r, 50));
      restoredGroupProbe = await bp.probeWebviewForTest();
    }
    assert.equal(restoredGroupProbe.firstRowGapCount, 31, 'group 1 restores 31 gaps on 32-byte grid');
    await vscode.workspace
      .getConfiguration('viewbigfile')
      .update('binary.bytesPerRow', 16, vscode.ConfigurationTarget.Global);
    const bprBackDeadline = Date.now() + 2000;
    while (Date.now() < bprBackDeadline && bp.bytesPerRowForTest() !== 16) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(bp.bytesPerRowForTest(), 16, 'binary.bytesPerRow restores to 16');
    let backBpr = await bp.probeWebviewForTest();
    const bprBackProbeDeadline = Date.now() + 2000;
    while (
      bprBackProbeDeadline > Date.now() &&
      (backBpr.topByte !== bpgAnchorByte ||
        backBpr.firstRowGapCount !== 15 ||
        Math.abs(backBpr.rowContentWidth - group1Width) > 1)
    ) {
      await new Promise((r) => setTimeout(r, 50));
      backBpr = await bp.probeWebviewForTest();
    }
    assert.equal(backBpr.topByte, bpgAnchorByte, 'bytesPerRow 32→16 re-anchors on the same byte');
    assert.equal(backBpr.firstRowGapCount, 15, '16-byte row restores 15 group gaps');
    assert.ok(
      Math.abs(backBpr.rowContentWidth - group1Width) <= 1,
      `16-byte grid width must restore after bpr round-trip (got ${backBpr.rowContentWidth} vs ${group1Width})`,
    );
    // T9c: 32→16 halves the grid; the horizontal range must shrink back (or
    // vanish entirely when the 16-byte grid fits the viewport).
    assert.ok(
      backBpr.scrollWidth < afterBpr.scrollWidth || backBpr.rowContentWidth <= backBpr.clientWidth,
      `16-byte grid must shrink the horizontal range (32=${afterBpr.scrollWidth}, 16=${backBpr.scrollWidth})`,
    );
    if (backBpr.rowContentWidth <= backBpr.clientWidth) {
      assert.equal(
        backBpr.scrollWidth,
        backBpr.clientWidth,
        `grid that fits the viewport must not keep horizontal overflow (scroll=${backBpr.scrollWidth}, client=${backBpr.clientWidth})`,
      );
    }

    // Zoom recomputes the one-shot grid width: the active binary panel's row
    // width grows on zoomIn and returns to the theme baseline on zoomReset.
    let zoomProbe = await bp.probeWebviewForTest();
    const preZoomDeadline = Date.now() + 2000;
    while (preZoomDeadline > Date.now() && Math.abs(zoomProbe.rowContentWidth - group1Width) > 1) {
      await new Promise((r) => setTimeout(r, 50));
      zoomProbe = await bp.probeWebviewForTest();
    }
    await vscode.commands.executeCommand('viewbigfile.zoomIn');
    let zoomedProbe = await bp.probeWebviewForTest();
    const zoomDeadline = Date.now() + 2000;
    while (zoomDeadline > Date.now() && zoomedProbe.rowContentWidth <= zoomProbe.rowContentWidth) {
      await new Promise((r) => setTimeout(r, 50));
      zoomedProbe = await bp.probeWebviewForTest();
    }
    assert.ok(
      zoomedProbe.rowContentWidth > zoomProbe.rowContentWidth,
      `zoomIn must widen the binary grid (got ${zoomedProbe.rowContentWidth} vs ${zoomProbe.rowContentWidth})`,
    );
    assertGridScroll(zoomedProbe, 'zoomIn');
    await vscode.commands.executeCommand('viewbigfile.zoomReset');
    let resetProbe = await bp.probeWebviewForTest();
    const zoomResetDeadline = Date.now() + 2000;
    while (zoomResetDeadline > Date.now() && Math.abs(resetProbe.rowContentWidth - zoomProbe.rowContentWidth) > 1) {
      await new Promise((r) => setTimeout(r, 50));
      resetProbe = await bp.probeWebviewForTest();
    }
    assert.ok(
      Math.abs(resetProbe.rowContentWidth - zoomProbe.rowContentWidth) <= 1,
      `zoomReset must restore the grid width (got ${resetProbe.rowContentWidth} vs ${zoomProbe.rowContentWidth})`,
    );

    // hex-string search over readDirect (explicit hexMode=true), plus text-mode
    // (hexMode=false) and strict invalid-hex handling (T8a)
    bp.setSelectionForTest(0, 0);
    const bhits = await bp.searchForTest('BE EF', true, true);
    assert.equal(bhits.length, 1, 'hex needle search must find exactly one hit');
    assert.equal(bhits[0].offset, 2, 'hit offset must be the exact byte position');
    const thits = await bp.searchForTest('hello', true, false);
    assert.equal(thits.length, 1, 'unchecked hexMode searches text bytes');
    assert.equal(thits[0].offset, 4, 'text needle lands at the ascii run');
    const badHex = await bp.searchForTest('ZZ', true, true);
    assert.equal(badHex.length, 0, 'hexMode=true must reject invalid hex instead of falling back to text');

    // byte edit → dirty → in-place save → disk patched, neighbours untouched
    bp.enableEditForTest();
    assert.equal(bp.getState().editEnabled, true);
    bp.editByteForTest(0, 0xaa);
    assert.equal(bp.getState().dirty, true, 'a binary byte edit must mark the session dirty');
    const dirtyProbe = await waitProbe(
      bp,
      (q) => /Editing|编辑中/.test(q.toolbarText) && /Unsaved|未保存/.test(q.toolbarText),
      'binary non-readonly toolbar still shows Editing + Unsaved while dirty',
    );
    assert.match(dirtyProbe.toolbarText, /Editing|编辑中/, 'edit mode keeps the Editing badge');
    assert.match(dirtyProbe.toolbarText, /Unsaved|未保存/, 'dirty edit mode keeps the Unsaved badge');

    // Ctrl+Z undo chain (T8b): LIFO revert, dirty drops to false on the last
    // undo, empty stack is a silent no-op, rows refetch restores disk bytes.
    bp.editByteForTest(1, 0xbb);
    bp.undoForTest();
    assert.equal(bp.getState().dirty, true, 'one pending edit remains after one undo');
    let rowUndo = await bp.getRowsForTest(0, 1);
    assert.equal(rowUndo.rows[0].bytes[1], 0xad, 'undo restores byte 1 to its disk value');
    assert.equal(rowUndo.rows[0].bytes[0], 0xaa, 'undo leaves byte 0 edited');
    bp.undoForTest();
    assert.equal(bp.getState().dirty, false, 'undo of the last edit clears dirty');
    bp.undoForTest(); // empty stack: silent no-op
    assert.equal(bp.getState().dirty, false, 'empty undo stack must not set dirty');
    rowUndo = await bp.getRowsForTest(0, 1);
    assert.equal(rowUndo.rows[0].bytes[0], 0xde, 'byte 0 restored to disk value after undo');
    bp.editByteForTest(0, 0xaa); // re-apply for the save assertions below

    const r9 = await bp.saveForTest();
    assert.equal(r9.ok, true, `binary save failed: ${JSON.stringify(r9)}`);
    const after9 = fs.readFileSync(fBin);
    assert.equal(after9[0], 0xaa, 'binary save must patch the byte in place');
    assert.equal(after9[1], 0xad, 'neighbouring byte 1 must stay untouched');
    assert.equal(after9[2], 0xbe, 'neighbouring byte 2 must stay untouched');
    assert.equal(after9[3], 0xef, 'neighbouring byte 3 must stay untouched');

    // 10. binary selection probe (T11c): coordinate hit-testing, coalesced
    //     selection updates and pointer lifecycle on the live webview.
    const bprobe = attachBinaryProbe(bp);
    try {
      await bprobe.send('reset');
      const click1 = await bprobe.send('click', { byte: 8, zone: 'hex' });
      const click2 = await bprobe.send('click', { byte: 18, zone: 'hex', shiftKey: true });
      const gaps = (await bprobe.send('gapClicks')) as ProbeData[];
      const loading = await bprobe.send('loadingClick', { targetRow: 3000 });
      const stuck = await bprobe.send('stuckDrag', { byteA: 0 });
      const bounds = await bprobe.send('boundsDrag', { targetRow: 10 });
      const selBeforeBatch = bprobe.selMessages;
      const batch = await bprobe.send('dragBatch', { steps: 120 });
      await sleep(BINARY_PROBE_SETTLE_MS);
      const batchSelDelta = bprobe.selMessages - selBeforeBatch;
      const batchLastSel = bprobe.lastSelectionChanged ? { ...bprobe.lastSelectionChanged } : undefined;
      const selBeforeLarge = bprobe.selMessages;
      const large = await bprobe.send('dragLarge', { steps: 120, sweepSteps: 20, intervalMs: 8, rowsPerScroll: 1 });
      await sleep(BINARY_PROBE_SETTLE_MS);
      const largeSelDelta = bprobe.selMessages - selBeforeLarge;
      const largeLastSel = bprobe.lastSelectionChanged ? { ...bprobe.lastSelectionChanged } : undefined;

      // edit-mode cursor frame + contextmenu cursor sync (single .cur on the clicked cell)
      bp.enableEditForTest();
      let editReady = false;
      for (let attempt = 0; attempt < BINARY_PROBE_POLL_ATTEMPTS; attempt++) {
        const st = await bprobe.send('state');
        if (st.editMode === true) {
          editReady = true;
          break;
        }
        await sleep(BINARY_PROBE_POLL_MS);
      }
      assert.ok(editReady, 'binary edit mode must be enabled before the cursor probe');
      await bprobe.send('reset');
      const editClick = await bprobe.send('click', { byte: 8, zone: 'hex' });
      // Right-click on the same byte inside the selection: selection is kept
      // but the active zone flips to ascii, so the single .cur frame must follow.
      const cmInside = await bprobe.send('contextmenu', { target: 'byte', byte: 8, zone: 'ascii' });
      const cmCell = await bprobe.send('contextmenu', { target: 'byte', byte: 3, zone: 'hex' });

      // sticky gutter after horizontal scroll: click in the pinned gutter must
      // map to the row's first hex column, not to the occluded column beneath.
      await cfg.update('binary.bytesPerRow', 32, vscode.ConfigurationTarget.Global);
      for (
        let attempt = 0;
        attempt < BINARY_PROBE_POLL_ATTEMPTS && bp.bytesPerRowForTest() !== 32;
        attempt++
      ) {
        await sleep(BINARY_PROBE_POLL_MS);
      }
      assert.equal(bp.bytesPerRowForTest(), 32, 'bytesPerRow config must hot-apply to 32 for sticky gutter probe');
      await sleep(BINARY_PROBE_SETTLE_MS);
      const sticky = await bprobe.send('stickyGutter', { scrollLeft: 300 });
      await cfg.update('binary.bytesPerRow', 16, vscode.ConfigurationTarget.Global);
      for (
        let attempt = 0;
        attempt < BINARY_PROBE_POLL_ATTEMPTS && bp.bytesPerRowForTest() !== 16;
        attempt++
      ) {
        await sleep(BINARY_PROBE_POLL_MS);
      }
      assert.equal(bp.bytesPerRowForTest(), 16, 'bytesPerRow config must hot-apply back to 16');
      await sleep(BINARY_PROBE_SETTLE_MS);

      // small binary panel (64 bytes fits the viewport): blank-area contextmenu
      // / below-content blank clicks must not clamp into bytes or steal focus.
      const fSmall = makeFile('bin-small.dat', Buffer.alloc(64, 0x2e));
      let smallPanel: PanelBridge | undefined;
      let bprobeSmall: BinaryProbeHost | undefined;
      let small: Record<string, unknown> = {};
      try {
        smallPanel = (await vscode.commands.executeCommand(
          'viewbigfile.openAsBinary',
          vscode.Uri.file(fSmall),
        )) as PanelBridge | undefined;
        assert.ok(smallPanel, 'openAsBinary must return the small fixture panel');
        await smallPanel.getReady();
        await sleep(BINARY_PROBE_PANEL_SETTLE_MS);
        bprobeSmall = attachBinaryProbe(smallPanel);
        await bprobeSmall.send('reset');
        const cmGutterEmpty = await bprobeSmall.send('contextmenu', { target: 'gutter' });
        const cmRightEmpty = await bprobeSmall.send('contextmenu', { target: 'rightBlank' });
        const cmBelowEmpty = await bprobeSmall.send('contextmenu', { target: 'belowContent' });
        await bprobeSmall.send('reset');
        await bprobeSmall.send('click', { byte: 4, zone: 'hex' });
        await bprobeSmall.send('click', { byte: 10, zone: 'hex', shiftKey: true });
        const cmGutterSel = await bprobeSmall.send('contextmenu', { target: 'gutter' });
        const cmRightSel = await bprobeSmall.send('contextmenu', { target: 'rightBlank' });
        const cmBelowSel = await bprobeSmall.send('contextmenu', { target: 'belowContent' });
        await bprobeSmall.send('reset');
        const blankClick = await bprobeSmall.send('blankClick');
        small = { cmGutterEmpty, cmRightEmpty, cmBelowEmpty, cmGutterSel, cmRightSel, cmBelowSel, blankClick };
      } finally {
        bprobeSmall?.dispose();
        smallPanel?.dispose();
        await sleep(BINARY_PROBE_CLEANUP_MS);
        try {
          fs.rmSync(path.dirname(fSmall), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch (e) {
          console.log(`INTEGRATION WARNING: small fixture cleanup failed: ${String(e)}`);
        }
      }

      const snapBrief = (s: ProbeData): Record<string, unknown> => ({
        anchor: s.anchorByte,
        focus: s.focusByte,
        sel: s.selCount,
        dragging: s.dragging,
        filled: s.filledCellCount,
      });
      console.log(
        `HEXSEL-BIGFILE PROBE clickShift ${JSON.stringify({
          click1: { down: snapBrief(click1.afterDown), up: snapBrief(click1.afterUp) },
          click2: { down: snapBrief(click2.afterDown), up: snapBrief(click2.afterUp) },
        })}`,
      );
      console.log(
        `HEXSEL-BIGFILE PROBE gaps ${JSON.stringify(
          gaps.map((g) => ({
            name: g.name,
            expectedByte: g.expectedByte,
            point: g.point,
            hitTarget: g.hitTarget,
            hitByte: g.hitByte,
            downPrevented: g.downPrevented,
            down: snapBrief(g.afterDown),
            up: snapBrief(g.afterUp),
          })),
        )}`,
      );
      console.log(
        `HEXSEL-BIGFILE PROBE loadingClick ${JSON.stringify({
          point: loading.point,
          targetRow: loading.targetRow,
          expectedRow: loading.expectedRow,
          hitTarget: loading.hitTarget,
          hitByte: loading.hitByte,
          downPrevented: loading.downPrevented,
          before: snapBrief(loading.before),
          down: snapBrief(loading.afterDown),
          afterLoad: snapBrief(loading.afterLoad),
          painted: loading.painted,
        })}`,
      );
      console.log(
        `HEXSEL-BIGFILE PROBE stuckDrag ${JSON.stringify({
          afterDown: snapBrief(stuck.afterDown),
          afterMoveBtn1: snapBrief(stuck.afterMoveBtn1),
          afterMoveBtn0_noUp: snapBrief(stuck.afterMoveBtn0_noUp),
          afterUpThenMoveBtn0: snapBrief(stuck.afterUpThenMoveBtn0),
        })}`,
      );
      console.log(
        `HEXSEL-BIGFILE PROBE boundsDrag ${JSON.stringify({
          targetRow: bounds.targetRow,
          expected: bounds.expected,
          downPrevented: bounds.downPrevented,
          afterDown: snapBrief(bounds.afterDown),
          afterAbove: snapBrief(bounds.afterAbove),
          afterBelowLeft: snapBrief(bounds.afterBelowLeft),
          afterBelowRight: snapBrief(bounds.afterBelowRight),
          post: snapBrief(bounds.post),
        })}`,
      );
      console.log(
        `HEXSEL-BIGFILE PROBE dragBatch ${JSON.stringify({
          stepStats: batch.stepStats,
          combinedStats: batch.combinedStats,
          flushStats: batch.flushStats,
          frameIntervalStats: batch.frameIntervalStats,
          asyncFlushCount: batch.asyncFlushCount,
          selBytes: batch.selBytes,
          selMessages: batchSelDelta,
          lastSelectionChanged: batchLastSel,
          post: snapBrief(batch.post),
          counts: {
            created: batch.totalCounts.created,
            rowTextWrites: batch.totalCounts.rowTextWrites,
            rowAppends: batch.totalCounts.rowAppends,
            layoutReads: binaryProbeLayoutReads(batch.totalCounts),
          },
        })}`,
      );
      console.log(
        `HEXSEL-BIGFILE PROBE dragLarge ${JSON.stringify({
          stepStats: large.stepStats,
          combinedStats: large.combinedStats,
          flushStats: large.flushStats,
          frameIntervalStats: large.frameIntervalStats,
          asyncFlushCount: large.asyncFlushCount,
          selBytes: large.selBytes,
          selMessages: largeSelDelta,
          rowsScrolled: large.rowsScrolled,
          fromByte: large.fromByte,
          toByte: large.toByte,
          lastSelectionChanged: largeLastSel,
          post: snapBrief(large.post),
          counts: {
            created: large.totalCounts.created,
            rowTextWrites: large.totalCounts.rowTextWrites,
            rowAppends: large.totalCounts.rowAppends,
            layoutReads: binaryProbeLayoutReads(large.totalCounts),
          },
        })}`,
      );
      console.log(
        `HEXSEL-BIGFILE PROBE editCursor ${JSON.stringify({
          editClick: {
            point: editClick.point,
            hitTarget: editClick.hitTarget,
            downPrevented: editClick.downPrevented,
            down: snapBrief(editClick.afterDown),
            up: snapBrief(editClick.afterUp),
            curCount: editClick.afterDown.curCount,
            curBytes: editClick.afterDown.curBytes,
            curZones: editClick.afterDown.curZones,
            curUpCount: editClick.afterUp.curCount,
            editMode: editClick.afterDown.editMode,
          },
          cmInside: {
            point: cmInside.point,
            hitTarget: cmInside.hitTarget,
            prevented: cmInside.prevented,
            menuVisible: cmInside.menuVisible,
            before: snapBrief(cmInside.before),
            after: snapBrief(cmInside.after),
            curCount: cmInside.after.curCount,
            curBytes: cmInside.after.curBytes,
            curZones: cmInside.after.curZones,
          },
          cmCell: {
            point: cmCell.point,
            hitTarget: cmCell.hitTarget,
            prevented: cmCell.prevented,
            menuVisible: cmCell.menuVisible,
            before: snapBrief(cmCell.before),
            after: snapBrief(cmCell.after),
            curCount: cmCell.after.curCount,
            curBytes: cmCell.after.curBytes,
            curZones: cmCell.after.curZones,
          },
        })}`,
      );
      console.log(
        `HEXSEL-BIGFILE PROBE stickyGutter ${JSON.stringify({
          requestedScrollLeft: sticky.requestedScrollLeft,
          scrollLeft: sticky.scrollLeft,
          maxLeft: sticky.maxLeft,
          expectedByte: sticky.expectedByte,
          point: sticky.point,
          hitTarget: sticky.hitTarget,
          downPrevented: sticky.downPrevented,
          afterDown: snapBrief(sticky.afterDown),
          afterUp: snapBrief(sticky.afterUp),
          curCount: sticky.afterDown.curCount,
        })}`,
      );
      console.log(`HEXSEL-BIGFILE PROBE smallPanel ${JSON.stringify(small)}`);
      console.log(
        `HEXSEL-BIGFILE PROBE checks ${JSON.stringify({
          editCurOk:
            editClick.afterDown.curCount === 1 &&
            Array.isArray(editClick.afterDown.curBytes) &&
            editClick.afterDown.curBytes[0] === 8,
          cmInsideCurOk:
            cmInside.after.curCount === 1 &&
            Array.isArray(cmInside.after.curBytes) &&
            cmInside.after.curBytes[0] === 8 &&
            Array.isArray(cmInside.after.curZones) &&
            cmInside.after.curZones[0] === 'ascii',
          asyncFlushOk: Number(large.asyncFlushCount) > 0,
          cmCellCurOk:
            cmCell.after.curCount === 1 &&
            Array.isArray(cmCell.after.curBytes) &&
            cmCell.after.curBytes[0] === 3,
          stickyOk: sticky.downPrevented === true && sticky.afterDown.anchorByte === sticky.expectedByte,
          combinedP95Ok: Number(large.combinedStats?.p95) < 2 && Number(batch.combinedStats?.p95) < 2,
          lastSelBatchOk:
            batchLastSel?.anchor === batch.post.anchorByte && batchLastSel?.focus === batch.post.focusByte,
          lastSelLargeOk:
            largeLastSel?.anchor === large.post.anchorByte && largeLastSel?.focus === large.post.focusByte,
        })}`,
      );

      // single click + shift extend
      assert.equal(click1.downPrevented, true, 'binary pointerdown inside content must preventDefault');
      assert.equal(click1.afterDown.anchorByte, 8, 'single click must set anchor to the clicked byte');
      assert.equal(click1.afterDown.focusByte, 8, 'single click must set focus = anchor');
      assert.equal(click1.afterDown.selCount, 2, 'single click must paint hex + ascii cells of the byte');
      assert.equal(click1.afterUp.dragging, false, 'single click pointerup must end dragging');
      assert.equal(click2.downPrevented, true, 'shift-click pointerdown inside content must preventDefault');
      assert.equal(click2.afterDown.anchorByte, 8, 'shift-click must keep the existing anchor');
      assert.equal(click2.afterDown.focusByte, 18, 'shift-click must extend focus to the clicked byte');
      assert.equal(click2.afterDown.selCount, 22, 'shift-click must paint both zones across the range');
      assert.equal(click2.afterDown.dragging, true, 'shift-click pointerdown starts dragging');
      assert.equal(click2.afterUp.dragging, false, 'shift-click pointerup ends dragging');

      // four gap classes select the nearest cell on pointerdown
      for (const g of gaps) {
        assert.equal(g.downPrevented, true, `gap ${g.name} pointerdown must preventDefault`);
        assert.equal(g.afterDown.anchorByte, g.expectedByte, `gap ${g.name} must press-select the nearest byte`);
        assert.equal(g.afterDown.focusByte, g.expectedByte, `gap ${g.name} must set focus=anchor`);
        assert.ok(Number(g.afterDown.selCount) >= 2, `gap ${g.name} must paint the selected cells (got ${g.afterDown.selCount})`);
        assert.equal(g.afterUp.dragging, false, `gap ${g.name} pointerup must end dragging`);
      }

      // loading row: coordinate mapping lands anchor before data arrives, then paints
      assert.equal(loading.before.filledCellCount, 0, 'loading click fixture must start with unfilled rows');
      assert.equal(loading.downPrevented, true, 'loading-row pointerdown must preventDefault');
      assert.ok(Number(loading.afterDown.anchorByte) >= 0, 'click on an unloaded row must still set the anchor');
      assert.equal(loading.afterDown.focusByte, loading.afterDown.anchorByte, 'loading click must collapse anchor=focus');
      assert.equal(loading.painted, true, 'selection must be painted once the loading row data arrives');
      assert.ok(Number(loading.afterLoad.selCount) >= 2, 'loaded selection must paint both zones');
      const loadingBpr = Number(loading.before.bytesPerRow);
      assert.ok(loadingBpr > 0, 'loading probe snapshot must expose bytesPerRow');
      assert.equal(
        Math.floor(Number(loading.afterDown.anchorByte) / loadingBpr),
        loading.expectedRow,
        `loading click row must come from coordinate math (expected row ${loading.expectedRow}, got byte ${loading.afterDown.anchorByte})`,
      );

      // lost pointerup / buttons=0 guard
      assert.equal(stuck.afterDown.anchorByte, 0, 'stuck-drag down anchors byte 0');
      assert.equal(stuck.afterMoveBtn1.focusByte, 16, 'buttons=1 move extends focus to byte 16');
      assert.equal(stuck.afterMoveBtn1.dragging, true, 'buttons=1 move keeps dragging active');
      assert.equal(stuck.afterMoveBtn0_noUp.focusByte, 16, 'buttons=0 move must not change the selection');
      assert.equal(stuck.afterMoveBtn0_noUp.dragging, false, 'buttons=0 move must reset dragging');
      assert.equal(stuck.afterUpThenMoveBtn0.focusByte, 16, 'moves after the reset must stay ignored');

      // dragging outside the content clamps to the first/last visible byte
      assert.equal(bounds.downPrevented, true, 'bounds-drag pointerdown must preventDefault');
      assert.equal(bounds.afterDown.anchorByte, bounds.expected.topFirst, 'bounds drag anchors the top visible byte');
      assert.equal(bounds.afterAbove.focusByte, bounds.expected.topFirst, 'dragging above must clamp to the first visible byte');
      assert.equal(bounds.afterBelowLeft.focusByte, bounds.expected.bottomFirst, 'dragging below-left must clamp to the first byte of the last visible row');
      assert.equal(bounds.afterBelowRight.focusByte, bounds.expected.bottomLast, 'dragging below-right must clamp to the last visible byte');
      assert.equal(bounds.post.dragging, false, 'bounds drag pointerup ends dragging');

      // same-frame batch drag: coalesced selection posts + zero row rebuild/layout reads
      assert.ok(batchSelDelta >= 1, 'batch drag must still notify selectionChanged on flush');
      assert.ok(
        batchSelDelta <= 2,
        `synchronous 120-step drag must coalesce selectionChanged to <=2 posts (got ${batchSelDelta})`,
      );
      assert.equal(batch.totalCounts.rowTextWrites, 0, 'batch drag must not rewrite row text');
      assert.equal(batch.totalCounts.rowAppends, 0, 'batch drag must not rebuild row DOM');
      assert.ok(Number(batch.totalCounts.created) <= 8, `batch drag must not create row elements (got ${batch.totalCounts.created})`);
      assert.equal(binaryProbeLayoutReads(batch.totalCounts), 0, 'batch drag pointer path must do zero layout reads');
      assert.equal(batch.post.anchorByte, batch.fromByte, 'batch drag anchor is the first clicked byte');
      assert.equal(batch.post.focusByte, batch.toByte, 'batch drag focus lands on the last target byte');
      assert.equal(batch.post.dragging, false, 'batch drag pointerup ends dragging');
      assert.equal(batch.selBytes, Number(batch.post.focusByte) - Number(batch.post.anchorByte) + 1, 'batch selBytes matches anchor..focus');
      assert.ok(
        Number(batch.combinedStats.p95) < 2,
        `batch drag combined per-step+frame P95 must stay under 2ms (got ${batch.combinedStats.p95})`,
      );

      // ~120 steps/sec drag across ~2000 bytes with scrolling
      assert.equal(large.intervalMs, 8, 'large drag uses an ~8ms (120Hz) step cadence');
      const largeBpr = Number(large.post.bytesPerRow);
      assert.ok(largeBpr > 0, 'large drag snapshot must expose bytesPerRow');
      const expectedLargeFocus = Number(large.toByte) + Number(large.rowsScrolled) * largeBpr;
      const expectedLargeSelBytes = expectedLargeFocus - Number(large.fromByte) + 1;
      assert.equal(large.post.anchorByte, large.fromByte, 'large drag anchor is the first clicked byte');
      assert.equal(
        large.post.focusByte,
        expectedLargeFocus,
        `large drag focus must land on toByte + rowsScrolled * bytesPerRow (got ${large.post.focusByte})`,
      );
      assert.equal(large.selBytes, expectedLargeSelBytes, 'large drag selBytes matches the derived span');
      assert.equal(large.selBytes, Number(large.post.focusByte) - Number(large.post.anchorByte) + 1, 'large selBytes matches anchor..focus');
      assert.ok(Number(large.stepStats.p95) < 2, `large drag per-step dispatch P95 must stay under 2ms (got ${large.stepStats.p95})`);
      assert.ok(
        Number(large.combinedStats.p95) < 2,
        `large drag combined per-step+frame P95 must stay under 2ms (got ${large.combinedStats.p95})`,
      );
      assert.ok(
        Number(large.asyncFlushCount) > 0,
        `large drag must run async rAF flushes (got ${large.asyncFlushCount})`,
      );
      assert.equal(large.totalCounts.rowTextWrites, 0, 'large drag pointer path must not rewrite row text');
      assert.equal(large.totalCounts.rowAppends, 0, 'large drag pointer path must not rebuild row DOM');
      assert.ok(Number(large.totalCounts.created) <= 8, `large drag must not create row elements (got ${large.totalCounts.created})`);
      assert.equal(binaryProbeLayoutReads(large.totalCounts), 0, 'large drag pointer path must do zero layout reads');
      assert.equal(large.post.dragging, false, 'large drag pointerup ends dragging');
      assert.ok(largeSelDelta >= 1 && largeSelDelta <= Number(large.steps) + 2, `large drag selection posts stay bounded (got ${largeSelDelta})`);

      // last selectionChanged payload equals the webview state after settling
      assert.ok(batchLastSel, 'batch drag must post a selectionChanged message');
      assert.equal(batchLastSel.anchor, batch.post.anchorByte, 'last batch selectionChanged anchor must match the webview state');
      assert.equal(batchLastSel.focus, batch.post.focusByte, 'last batch selectionChanged focus must match the webview state');
      assert.ok(largeLastSel, 'large drag must post a selectionChanged message');
      assert.equal(largeLastSel.anchor, large.post.anchorByte, 'last large selectionChanged anchor must match the webview state');
      assert.equal(largeLastSel.focus, large.post.focusByte, 'last large selectionChanged focus must match the webview state');

      // edit mode: pointerdown click and contextmenu move the single .cur frame
      assert.equal(editClick.afterDown.curCount, 1, 'edit-mode click must leave exactly one .cur cell');
      assert.deepEqual(editClick.afterDown.curBytes, [8], 'edit-mode click must move .cur to the clicked byte');
      assert.deepEqual(editClick.afterDown.curZones, ['hex'], 'edit-mode click must put .cur on the clicked hex cell only');
      assert.equal(editClick.afterUp.curCount, 1, 'edit-mode click release must keep a single .cur cell');
      assert.equal(cmInside.menuVisible, true, 'edit-mode contextmenu inside the selection must open the menu');
      assert.equal(cmInside.after.anchorByte, 8, 'contextmenu inside the selection must preserve anchor');
      assert.equal(cmInside.after.focusByte, 8, 'contextmenu inside the selection must preserve focus');
      assert.equal(cmInside.after.curCount, 1, 'contextmenu inside the selection must leave exactly one .cur cell');
      assert.deepEqual(cmInside.after.curBytes, [8], 'contextmenu inside the selection must keep .cur on the cursor byte');
      assert.deepEqual(cmInside.after.curZones, ['ascii'], 'contextmenu inside the selection must move .cur to the active zone');
      assert.equal(cmCell.after.curCount, 1, 'edit-mode contextmenu collapse must leave exactly one .cur cell');
      assert.deepEqual(cmCell.after.curBytes, [3], 'edit-mode contextmenu must move .cur to the clicked byte');
      assert.deepEqual(cmCell.after.curZones, ['hex'], 'edit-mode contextmenu must put .cur on the clicked hex cell only');
      assert.equal(cmCell.after.anchorByte, 3, 'edit-mode contextmenu outside selection collapses anchor');
      assert.equal(cmCell.after.focusByte, 3, 'edit-mode contextmenu outside selection collapses focus');
      assert.equal(cmCell.menuVisible, true, 'edit-mode contextmenu on a cell must open the menu');

      // sticky gutter after horizontal scroll maps to the row's first column
      assert.ok(Number(sticky.scrollLeft) > 0, 'sticky gutter probe needs horizontal scroll');
      assert.equal(sticky.downPrevented, true, 'sticky gutter pointerdown must preventDefault');
      assert.equal(sticky.afterDown.anchorByte, sticky.expectedByte, 'sticky gutter click must select the row first byte');
      assert.equal(sticky.afterDown.focusByte, sticky.expectedByte, 'sticky gutter click must set focus to the row first byte');

      // small panel: blank contextmenu / below-content clicks do not clamp to bytes
      const sm = small as Record<string, ProbeData>;
      for (const name of ['cmGutterEmpty', 'cmRightEmpty', 'cmBelowEmpty']) {
        const cm = sm[name];
        assert.equal(cm.menuVisible, false, `contextmenu on empty ${name} must not open the menu`);
        assert.equal(cm.after.anchorByte, -1, `contextmenu on empty ${name} must keep anchor empty`);
        assert.equal(cm.after.focusByte, -1, `contextmenu on empty ${name} must keep focus empty`);
        assert.equal(cm.after.selCount, 0, `contextmenu on empty ${name} must not paint a selection`);
      }
      const expectedPreservedSel = (10 - 4 + 1) * 2; // two zones (hex + ascii) paint both cells of each byte
      for (const name of ['cmGutterSel', 'cmRightSel', 'cmBelowSel']) {
        const cm = sm[name];
        assert.equal(cm.menuVisible, true, `contextmenu on ${name} with a selection must open the menu`);
        assert.equal(cm.before.anchorByte, 4, `${name} fixture must start anchored at byte 4`);
        assert.equal(cm.after.anchorByte, 4, `contextmenu on ${name} must preserve the selection anchor`);
        assert.equal(cm.after.focusByte, 10, `contextmenu on ${name} must preserve the selection focus`);
        assert.equal(cm.after.selCount, expectedPreservedSel, `contextmenu on ${name} must preserve painted cells`);
      }
      const blankClick = sm.blankClick;
      assert.equal(blankClick.downPrevented, false, 'pointerdown below content must not preventDefault');
      assert.equal(blankClick.afterDown.anchorByte, -1, 'blank click below content must not set an anchor');
      assert.equal(blankClick.afterDown.focusByte, -1, 'blank click below content must not set a focus');
      assert.equal(blankClick.afterDown.selCount, 0, 'blank click below content must not paint a selection');
      assert.notEqual(blankClick.activeAfterId, 'scroller', 'blank click below content must not steal focus to the scroller');
      assert.equal(blankClick.afterUp.dragging, false, 'blank click below content must not leave dragging active');

      console.log('hexsel-bigfile PASS');
    } finally {
      bprobe.dispose();
    }

    bp.dispose();
  } finally {
    rm(fBin);
  }

  // 11. (0.4.9 K1 arrow-step) text mode: one ArrowUp/ArrowDown press scrolls
  //     exactly one display line — no more native ~40px jumps.
  {
    const f = makeFile(
      'arrow-step.txt',
      Array.from({ length: 400 }, (_, i) => `line-${i}-payload`).join('\n') + '\n',
    );
    let p: PanelBridge | undefined;
    try {
      p = await openPanel(f);
      p.reveal();
      await waitScanDone(p, 400);
      // The persisted test profile may carry wordWrap from earlier sections:
      // force nowrap so the fixture exercises the virtualized fine-scroll path.
      p.setWordWrap(false);
      let snap = await p.probeTextForTest({ op: 'setScroll', scrollTop: 0, render: true });
      const wrapDeadline = Date.now() + 4000;
      while (Date.now() < wrapDeadline && (snap.wordWrap === true || snap.fullWrap === true)) {
        await sleep(50);
        snap = await p.probeTextForTest({ op: 'snapshot' });
      }
      assert.equal(snap.wordWrap, false, 'arrow-step fixture must run with wrap off');
      const settleDeadline = Date.now() + 3000;
      while (
        Date.now() < settleDeadline &&
        ((snap.rows ?? []).length === 0 || !(snap.rows as { text?: string }[])[0]?.text)
      ) {
        await sleep(50);
        snap = await p.probeTextForTest({ op: 'snapshot' });
      }
      assert.ok((snap.rows ?? []).length > 0, 'arrow-step: rows must be rendered before keying');
      const rowH0 = snap.rowH;
      assert.ok(rowH0 > 0, 'arrow-step: row height must be measured');
      assert.equal(snap.fullWrap, false, 'arrow-step fixture runs in virtualized nowrap mode');

      snap = await p.probeTextForTest({ op: 'keyPress', key: 'ArrowDown' });
      assert.ok(
        Math.abs(snap.scrollTop - rowH0) <= 2,
        `arrow-step: one ArrowDown moves exactly one row (scrollTop=${snap.scrollTop}, rowH=${rowH0})`,
      );
      assert.equal(snap.errors.length, 0, `arrow-step: probe errors ${JSON.stringify(snap.errors)}`);
      snap = await p.probeTextForTest({ op: 'keyPress', key: 'ArrowDown' });
      assert.ok(
        Math.abs(snap.scrollTop - 2 * rowH0) <= 2,
        `arrow-step: second ArrowDown moves exactly one row again (scrollTop=${snap.scrollTop}, 2*rowH=${2 * rowH0})`,
      );
      snap = await p.probeTextForTest({ op: 'keyPress', key: 'ArrowUp' });
      assert.ok(
        Math.abs(snap.scrollTop - rowH0) <= 2,
        `arrow-step: ArrowUp moves exactly one row back up (scrollTop=${snap.scrollTop}, rowH=${rowH0})`,
      );
      console.log(
        `arrow-step PASS: ArrowUp/Down step one display row per press (rowH=${rowH0.toFixed(1)}, scrollTop 0→${(2 * rowH0).toFixed(1)}→${rowH0.toFixed(1)})`,
      );
    } finally {
      if (p) {
        p.dispose();
        await sleep(BINARY_PROBE_CLEANUP_MS);
      }
      rm(f);
    }
  }

  // 12. (0.4.9 K6 binary-cursor / K3 binary-sig / K7 status-top) binary panel
  {
    const fBin49 = makeFile(
      'bin-049.dat',
      Buffer.concat([
        Buffer.from([0xde, 0xad, 0xbe, 0xef]),
        Buffer.from('hello binary world\n', 'latin1'),
        Buffer.alloc(64 * 1024, 0x00), // scrollable tail
      ]),
    );
    let bp: PanelBridge | undefined;
    let probe: BinaryProbeHost | undefined;
    try {
      bp = (await vscode.commands.executeCommand(
        'viewbigfile.openAsBinary',
        vscode.Uri.file(fBin49),
      )) as PanelBridge | undefined;
      assert.ok(bp, 'binary-cursor: openAsBinary must return the panel');
      await bp.getReady();
      bp.reveal();
      await sleep(BINARY_PROBE_PANEL_SETTLE_MS);
      probe = attachBinaryProbe(bp);

      // ---- binary-cursor (K6): read-only click + arrows + scroll-into-view ----
      await probe.send('reset');
      let st = (await probe.send('state')) as ProbeData;
      assert.equal(st.editMode, false, 'binary-cursor: fixture starts read-only');
      const curClick = (await probe.send('click', { byte: 5, zone: 'hex' })) as ProbeData;
      assert.equal(curClick.afterDown.editMode, false, 'binary-cursor: click must not enter edit mode');
      assert.equal(curClick.afterDown.curCount, 1, 'binary-cursor: read-only click paints exactly one cursor cell');
      assert.deepEqual(curClick.afterDown.curBytes, [5], 'binary-cursor: read-only click places the cursor on the clicked byte');
      assert.ok(String(curClick.afterDown.curClass).includes('ro'), 'binary-cursor: read-only cursor frame carries the ro class');
      st = (await probe.send('key', { key: 'ArrowRight' })) as ProbeData;
      assert.equal(st.cursorNibble, 1, 'binary-cursor: ArrowRight steps to the low nibble');
      assert.deepEqual(st.curBytes, [5], 'binary-cursor: nibble step keeps the byte');
      st = (await probe.send('key', { key: 'ArrowRight' })) as ProbeData;
      assert.equal(st.cursorNibble, 0, 'binary-cursor: nibble carry moves to the next byte');
      assert.deepEqual(st.curBytes, [6], 'binary-cursor: carry lands on byte+1');
      st = (await probe.send('key', { key: 'ArrowLeft' })) as ProbeData;
      assert.deepEqual(st.curBytes, [5], 'binary-cursor: ArrowLeft carries back');
      assert.equal(st.cursorNibble, 1, 'binary-cursor: ArrowLeft lands on the high nibble');
      st = (await probe.send('key', { key: 'ArrowLeft' })) as ProbeData;
      assert.deepEqual(st.curBytes, [5], 'binary-cursor: second ArrowLeft keeps the byte');
      assert.equal(st.cursorNibble, 0, 'binary-cursor: second ArrowLeft lands on the low nibble');
      st = (await probe.send('key', { key: 'ArrowUp' })) as ProbeData;
      assert.deepEqual(st.curBytes, [0], 'binary-cursor: ArrowUp moves one bytesPerRow up (clamped at 0)');
      st = (await probe.send('key', { key: 'ArrowDown' })) as ProbeData;
      assert.deepEqual(st.curBytes, [16], 'binary-cursor: ArrowDown moves one bytesPerRow down');
      for (let i = 0; i < 40; i++) {
        st = (await probe.send('key', { key: 'ArrowDown' })) as ProbeData;
      }
      assert.ok(
        Number(st.scrollTop) > 0,
        `binary-cursor: cursor below the fold must scroll the row into view (scrollTop=${st.scrollTop})`,
      );
      assert.ok(String(st.curClass).includes('ro'), 'binary-cursor: moved cursor keeps the read-only frame');
      assert.equal(st.curCount, 1, 'binary-cursor: exactly one cursor cell after arrow moves');
      assert.equal(bp.getState().dirty, false, 'binary-cursor: read-only cursor moves must not mark dirty');
      const bytes49 = await bp.getRowsForTest(0, 1);
      assert.deepEqual(
        bytes49.rows[0].bytes.slice(0, 4),
        [0xde, 0xad, 0xbe, 0xef],
        'binary-cursor: read-only cursor moves must not change data',
      );
      // read-only arrows move the cursor without collapsing a live selection
      await probe.send('reset');
      await probe.send('click', { byte: 8, zone: 'hex' });
      await probe.send('click', { byte: 18, zone: 'hex', shiftKey: true });
      st = (await probe.send('key', { key: 'ArrowRight' })) as ProbeData;
      assert.equal(st.anchorByte, 8, 'binary-cursor: read-only arrows must not collapse the selection anchor');
      assert.equal(st.focusByte, 18, 'binary-cursor: read-only arrows must not collapse the selection focus');
      assert.equal(st.editMode, false, 'binary-cursor: arrows must not enter edit mode');
      console.log(
        `binary-cursor PASS: read-only click+arrows move a ro cursor with nibble carry, scroll-into-view at scrollTop=${st.scrollTop}, data/dirty untouched`,
      );

      // ---- binary-sig (K3): unchanged rows are not rebuilt while scrolling ----
      await probe.send('fillStats', { reset: true });
      await probe.send('reset');
      const s1 = (await probe.send('fillStats', {})) as ProbeData;
      await probe.send('reset'); // identical re-render: zero state change
      const s2 = (await probe.send('fillStats', {})) as ProbeData;
      const noChangeRebuilds = Number(s2.rebuilds) - Number(s1.rebuilds);
      assert.equal(noChangeRebuilds, 0, `binary-sig: an unchanged re-render must rebuild no rows (got ${noChangeRebuilds})`);
      bp.gotoOffsetForTest(16); // one-row scroll
      await sleep(BINARY_PROBE_SETTLE_MS);
      const s3 = (await probe.send('fillStats', {})) as ProbeData;
      const calls = Number(s3.calls) - Number(s2.calls);
      const rebuilds = Number(s3.rebuilds) - Number(s2.rebuilds);
      assert.ok(calls > 0, 'binary-sig: the scrolled render must visit rows');
      assert.ok(
        rebuilds <= 4,
        `binary-sig: a one-row scroll rebuilds only the entering rows (rebuilds=${rebuilds}, calls=${calls})`,
      );
      assert.ok(
        rebuilds * 10 <= calls,
        `binary-sig: rebuild count an order of magnitude below fills (rebuilds=${rebuilds}, calls=${calls})`,
      );
      console.log(`binary-sig PASS: one-row scroll rebuilt ${rebuilds}/${calls} visited rows (unchanged rows skipped)`);

      // ---- binary-sig-cursor (review 0.4.9): cursor steps rebuild only the
      // rows the cursor touches, never the whole window ----
      await probe.send('fillStats', { reset: true });
      await probe.send('reset');
      const cs0 = (await probe.send('fillStats', {})) as ProbeData;
      const sigCursorSteps = 20;
      for (let i = 0; i < sigCursorSteps; i++) {
        st = (await probe.send('key', { key: 'ArrowRight' })) as ProbeData;
      }
      await sleep(BINARY_PROBE_SETTLE_MS);
      const cs1 = (await probe.send('fillStats', {})) as ProbeData;
      const cursorRebuilds = Number(cs1.rebuilds) - Number(cs0.rebuilds);
      const windowRows = Number(cs1.rowCount);
      assert.equal(st.curCount, 1, 'binary-sig-cursor: exactly one cursor cell stays painted');
      assert.ok(
        windowRows > 0,
        'binary-sig-cursor: a full window of rows must be rendered to compare against',
      );
      // Each step busts only the cursor row's signature (plus one boundary
      // row on a row crossing), so rebuilds stay ~1 per step; the old global
      // cursor/selection signature rebuilt every visible row per step.
      assert.ok(
        cursorRebuilds <= 2 * sigCursorSteps + 8,
        `binary-sig-cursor: ${sigCursorSteps} cursor steps must not rebuild the whole window (rebuilds=${cursorRebuilds}, bound=${2 * sigCursorSteps + 8}, windowRows=${windowRows})`,
      );
      assert.ok(
        cursorRebuilds * 8 <= windowRows * sigCursorSteps,
        `binary-sig-cursor: rebuilds must stay an order below the full-window-per-step baseline (rebuilds=${cursorRebuilds}, windowRows=${windowRows}, steps=${sigCursorSteps})`,
      );
      console.log(
        `binary-sig-cursor PASS: ${sigCursorSteps} ArrowRight steps rebuilt ${cursorRebuilds} row(s) vs a ${windowRows}-row window`,
      );

      // ---- status-top (K7): segmented info in the toolbar, bottom bar hidden ----
      const wpTop = await bp.probeWebviewForTest();
      assert.equal(wpTop.binary, true, 'status-top: fixture must be binary');
      assert.equal(wpTop.statusDisplay, 'none', 'status-top: the bottom status bar must be display:none in binary mode');
      assert.match(wpTop.toolbarText, /Size|大小/, `status-top: top bar carries Size (got "${wpTop.toolbarText}")`);
      assert.match(wpTop.toolbarText, /Encoding|编码/, `status-top: top bar carries Encoding (got "${wpTop.toolbarText}")`);
      assert.match(wpTop.toolbarText, /Row|行/, `status-top: top bar carries Row (got "${wpTop.toolbarText}")`);
      assert.match(wpTop.toolbarText, /Offset|偏移/, `status-top: top bar carries Offset (got "${wpTop.toolbarText}")`);
      assert.match(wpTop.toolbarText, /0x/, `status-top: top bar carries the hex offset (got "${wpTop.toolbarText}")`);
      await probe.send('dragBatch', { steps: 5 }); // make a real range selection
      await sleep(BINARY_PROBE_SETTLE_MS);
      const wpSel = await bp.probeWebviewForTest();
      assert.match(
        wpSel.toolbarText,
        /Sel|选区/,
        `status-top: top bar carries the selection range after a drag (got "${wpSel.toolbarText}")`,
      );
      console.log('status-top PASS: size/encoding/row/offset live in the top toolbar, bottom bar hidden, selection segment updates live');
    } finally {
      if (probe) probe.dispose();
      if (bp) {
        bp.dispose();
        await sleep(BINARY_PROBE_CLEANUP_MS);
      }
      rm(fBin49);
    }
  }
  } finally {
    // Restore the user's own value (undefined = drop the override entirely).
    await vscode.workspace
      .getConfiguration('viewbigfile')
      .update('saveBackup', prevSaveBackup, vscode.ConfigurationTarget.Global);
    await vscode.workspace
      .getConfiguration('viewbigfile')
      .update('binary.bytesPerRow', prevBpr, vscode.ConfigurationTarget.Global);
    await vscode.workspace
      .getConfiguration('viewbigfile')
      .update('binary.bytesPerGroup', prevBpg, vscode.ConfigurationTarget.Global);
  }

  await runT11aTextChecks();
  await runModeSwitchChecks();
  await runModeSwitchFixChecks();
  await runT12bChecks();

  console.log(`INTEGRATION PASS: viewbigfile @${vscode.env.language}`);
}

// ---- T11a: wrap blank / DOM row order / selection / fill-skip probes ----

function lcgBytes(n: number, seed: number): number[] {
  let s = seed >>> 0;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const b = (s >>> 24) & 0xff;
    out.push(b === 0x0a || b === 0x0d ? 0x20 : b);
  }
  return out;
}

function makeCp1252Fixture(): string {
  const lens = [50, 120, 256, 500, 800, 1300, 1800, 2000, 2048, 3000];
  const chunks: Buffer[] = [];
  // > FULLWRAP_MAX_BYTES (256 KB) so the per-line virtual wrap path renders
  // instead of the natural-flow fullWrap path.
  for (let cycle = 0; cycle < 30; cycle++) {
    for (let j = 0; j < lens.length; j++) {
      const bytes = lcgBytes(lens[j], 0x9e3779b1 + cycle * 131 + j * 17);
      if (cycle === 0 && j === 0) {
        bytes[0] = 0xe9; // invalid UTF-8 lead byte -> auto detects windows-1252
        bytes[1] = 0x20;
      }
      chunks.push(Buffer.from(bytes), Buffer.from([0x0a]));
    }
  }
  return makeFile('t11a-cp1252.js', Buffer.concat(chunks));
}

function makeUtf8ChineseFixture(): string {
  const phrase = '中文测试数据换行适配样本留白';
  const lens = [10, 30, 80, 200, 500, 1000, 1800, 2000, 2200];
  const lines: string[] = [];
  for (let cycle = 0; cycle < 16; cycle++) {
    for (let j = 0; j < lens.length; j++) {
      let line = '';
      for (let k = 0; k < lens[j]; k++) line += phrase[(k + cycle + j) % phrase.length];
      lines.push(line);
    }
  }
  return makeFile('t11a-utf8-zh.txt', lines.join('\n') + '\n');
}

function makeUtf16Fixture(): string {
  const phrase = '中文测试数据换行适配样本留白';
  const lens = [20, 60, 150, 400, 800, 1200, 1800, 2000, 2200];
  const lines: string[] = [];
  for (let cycle = 0; cycle < 25; cycle++) {
    for (let j = 0; j < lens.length; j++) {
      let line = '';
      if ((cycle + j) % 2 === 0) {
        for (let k = 0; k < lens[j]; k++) line += phrase[(k + cycle + j) % phrase.length];
      } else {
        line = 'A'.repeat(lens[j]);
      }
      lines.push(line);
    }
  }
  const body = Buffer.from(lines.join('\n') + '\n', 'utf16le');
  const bom = Buffer.from([0xff, 0xfe]);
  return makeFile('t11a-utf16.txt', Buffer.concat([bom, body]));
}

function t11aVisibleRows(snap: TextProbeSnapshot): TextProbeRow[] {
  return snap.rows.filter(
    (r) => r.bottom > snap.scrollerTop - 1 && r.top < snap.scrollerTop + snap.scrollerClientHeight + 1,
  );
}

function t11aRowsSorted(order: number[]): boolean {
  for (let i = 1; i < order.length; i++) if (order[i] < order[i - 1]) return false;
  return true;
}

async function t11aReadStable(panel: PanelBridge, timeoutMs = 4000): Promise<TextProbeSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let snap = await panel.probeTextForTest({ op: 'snapshot' });
  let prev = '';
  let stable = 0;
  while (Date.now() < deadline) {
    const visible = t11aVisibleRows(snap);
    const key = visible
      .map((r) => `${r.line}:${r.textLen}:${r.visAt}:${r.boxH}:${r.contentLines}:${r.height}`)
      .join('|');
    if (visible.length > 0 && visible.every((r) => r.textLen > 0) && key === prev) {
      stable++;
      if (stable >= 2) return snap;
    } else {
      stable = 0;
    }
    prev = key;
    await sleep(80);
    snap = await panel.probeTextForTest({ op: 'snapshot' });
  }
  return snap;
}

async function t11aWrapFixture(
  label: string,
  file: string,
  expectedEncoding: string,
  sampleLines: number[],
): Promise<{ failures: string[]; measured: number; baseShort: number; overrides: number }> {
  const failures: string[] = [];
  let measured = 0;
  let baseShort = 0;
  let overrides = 0;
  const p = await openPanel(file);
  try {
    p.reveal();
    p.setWordWrap(true);
    const scanDeadline = Date.now() + 8000;
    while (Date.now() < scanDeadline) {
      const st = p.getState();
      if (st.scanDone && st.totalLines > 0) break;
      await sleep(50);
    }
    const st = p.getState();
    if (st.encoding !== expectedEncoding) {
      failures.push(`${label}: encoding expected ${expectedEncoding}, got ${st.encoding}`);
    }
    for (const sampleLine of sampleLines) {
      p.gotoLine(sampleLine);
      const snap = await t11aReadStable(p);
      const unit = snap.unitRowH > 0 ? snap.unitRowH : 1;
      const visible = t11aVisibleRows(snap);
      for (const r of visible) {
        if (r.textLen <= 0) continue;
        measured++;
        const alloc = Math.max(1, Math.round(r.height / unit));
        const actual = r.contentLines;
        const blankPx = Math.round((r.height - actual * unit) * 10) / 10;
        const clipped = r.contentLines > alloc;
        if (r.baseVis > 0 && r.baseVis < actual) baseShort++;
        if (r.overrideVis > 0) overrides++;
        console.log(
          `T11a-MEASURE|wrap|${label}|sample=${sampleLine}|line=${r.line}|alloc=${alloc}|actual=${actual}|blankPx=${blankPx}|clipped=${clipped}|textLen=${r.textLen}|visAt=${r.visAt}|baseVis=${r.baseVis}|overrideVis=${r.overrideVis}|boxH=${r.boxH}|eff=${snap.effectiveChars}|entryCols=${r.entryCols}|ctWidth=${r.ctWidth}|rectLines=${r.rectLines}|rectCols=${r.rectCols}|renderedLines=${r.renderedLines}`,
        );
        if (clipped) failures.push(`${label} line ${r.line} clipped (alloc=${alloc}, actual=${actual})`);
        if (actual > 0 && alloc - actual > 1) {
          failures.push(`${label} line ${r.line} blank ${alloc - actual} > 1 (alloc=${alloc}, actual=${actual})`);
        }
      }
    }
  } finally {
    p.dispose();
    await sleep(150);
  }
  console.log(
    `T11a-MEASURE|wrap-summary|${label}|measured=${measured}|baseShort=${baseShort}|overrides=${overrides}`,
  );
  return { failures, measured, baseShort, overrides };
}

async function runT11aRebuildCheck(): Promise<string[]> {
  const failures: string[] = [];
  const lines: string[] = [];
  for (let i = 0; i < 100000; i++) lines.push(`${String(i).padStart(6, '0')}:` + 'abcdefghij'.repeat(6));
  const file = makeFile('t11a-rebuild-100k.log', lines.join('\n') + '\n');
  const p = await openPanel(file);
  try {
    p.reveal();
    p.setWordWrap(true);
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const st = p.getState();
      if (st.scanDone && st.totalLines === 100000) break;
      await sleep(40);
    }
    await sleep(220);
    await p.probeTextForTest({ op: 'setScroll', scrollTop: 0, scrollLeft: 0, render: true });
    await sleep(260);
    const before = await p.probeTextForTest({ op: 'snapshot' });
    const frames = 60;
    const spacers: number[] = [];
    for (let i = 0; i < frames; i++) {
      const s = await p.probeTextForTest({ op: 'setScroll', scrollTop: (i + 1) * 120, scrollLeft: 0, render: true });
      spacers.push(s.spacerH);
      await sleep(16);
    }
    await sleep(260);
    const after = await p.probeTextForTest({ op: 'snapshot' });
    const rebuilds = after.statsRebuilds - before.statsRebuilds;
    const spacerMin = Math.min(...spacers);
    const spacerMax = Math.max(...spacers);
    console.log(
      `T11a-MEASURE|rebuild|frames=${frames}|rebuilds=${rebuilds}|spacerBefore=${before.spacerH}|spacerMin=${spacerMin}|spacerMax=${spacerMax}|spacerAfter=${after.spacerH}|lineCache=${after.lineCacheSize}`,
    );
    if (rebuilds > 3) {
      failures.push(`full rowTops rebuilds during ${frames} scroll frames = ${rebuilds} (limit 3)`);
    }
  } finally {
    p.dispose();
    await sleep(150);
    rm(file);
  }
  return failures;
}

async function runT11aKeyNavCheck(): Promise<string[]> {
  const failures: string[] = [];
  const lines: string[] = [];
  for (let i = 0; i < 7000; i++) lines.push(`${i}:` + 'k'.repeat(60));
  const file = makeFile('t11a-keynav.txt', lines.join('\n') + '\n');
  const p = await openPanel(file);
  try {
    p.reveal();
    p.setWordWrap(true);
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      const st = p.getState();
      if (st.scanDone && st.totalLines === 7000) break;
      await sleep(30);
    }
    await t11aReadStable(p);
    const before = await p.probeTextForTest({ op: 'snapshot' });
    p.gotoLine(5000);
    // Queued after gotoLine and handled before the async lines reply lands.
    const atKey = await p.probeTextForTest({ op: 'bodyKeyScroll', key: 'PageDown', scrollDelta: 600 });
    const wanted = atKey.scrollTop;
    await sleep(480);
    const settled = await p.probeTextForTest({ op: 'snapshot' });
    console.log(
      `T11a-MEASURE|keynav|before=${before.scrollTop}|afterKey=${atKey.scrollTop}|settled=${settled.scrollTop}|diff=${Math.round((settled.scrollTop - wanted) * 10) / 10}`,
    );
    if (!(wanted > before.scrollTop + 100)) {
      failures.push(`body PageDown did not move scroll (before=${before.scrollTop}, wanted=${wanted})`);
    }
    if (Math.abs(settled.scrollTop - wanted) > 2) {
      failures.push(`goto pending jump pulled scroll back after body PageDown: wanted=${wanted}, settled=${settled.scrollTop}`);
    }
  } finally {
    p.dispose();
    await sleep(150);
    rm(file);
  }
  return failures;
}

async function runT11aExtraDragChecks(cpFile: string): Promise<string[]> {
  const failures: string[] = [];
  let effectiveChars = 99;
  // Long line after horizontal scroll: dragging into the scrollbar zone must
  // clamp to the visible content edge (same caret as dragging inside content).
  const ph = await openPanel(cpFile);
  try {
    ph.reveal();
    ph.setWordWrap(false);
    await t11aReadStable(ph);
    ph.gotoLine(5);
    await sleep(240);
    await ph.probeTextForTest({ op: 'setScroll', scrollTop: 0, scrollLeft: 0, render: true });
    await ph.probeTextForTest({ op: 'setScroll', scrollTop: 0, scrollLeft: 320, render: true });
    await sleep(160);
    const before = await ph.probeTextForTest({ op: 'snapshot' });
    effectiveChars = before.effectiveChars > 0 ? before.effectiveChars : 99;
    const row5 = before.rows.find((r) => r.line === 5);
    if (!row5 || row5.textLen <= 0) {
      failures.push('hscroll drag: line 5 is not rendered');
    }
    const control = await ph.probeTextForTest({
      op: 'dragSelect',
      fromLine: 5,
      fromChar: 10,
      targetX: 'contentEdge',
      rightInset: 1,
    });
    const edge = await ph.probeTextForTest({
      op: 'dragSelect',
      fromLine: 5,
      fromChar: 10,
      targetX: 'scrollbar',
      rightInset: 4,
    });
    console.log(
      `T11a-MEASURE|drag-hscroll|scrollLeft=${before.scrollLeft}|control|textLen=${control.selection.textLen}|focus=${JSON.stringify(control.selection.focus)}|rects=${control.selection.rectCount}|errors=${JSON.stringify(control.errors)}`,
    );
    console.log(
      `T11a-MEASURE|drag-hscroll|scrollLeft=${before.scrollLeft}|edge|textLen=${edge.selection.textLen}|focus=${JSON.stringify(edge.selection.focus)}|rects=${edge.selection.rectCount}|errors=${JSON.stringify(edge.errors)}`,
    );
    if (control.selection.textLen <= 0) failures.push('hscroll control selection empty');
    if (edge.selection.textLen !== control.selection.textLen) {
      failures.push(`hscroll textLen edge=${edge.selection.textLen} != control=${control.selection.textLen}`);
    }
    if (
      edge.selection.focus.line !== control.selection.focus.line ||
      edge.selection.focus.char !== control.selection.focus.char
    ) {
      failures.push(
        `hscroll focus edge=${edge.selection.focus.line}:${edge.selection.focus.char} != control=${control.selection.focus.line}:${control.selection.focus.char}`,
      );
    }
  } finally {
    ph.dispose();
    await sleep(150);
  }

  // Pointer below all rendered rows (blank area under content): must clamp to
  // the last line's end. Small file takes the natural fullWrap path.
  const lastLineLen = Math.max(220, Math.floor(effectiveChars * 4 + effectiveChars * 0.9));
  const lastLine = 'z'.repeat(lastLineLen);
  const belowFile = makeFile('t11a-drag-below.txt', `start-line-for-selection\n${lastLine}\n`);
  try {
    const p = await openPanel(belowFile);
    try {
      p.reveal();
      p.setWordWrap(true);
      let snap = await p.probeTextForTest({ op: 'snapshot' });
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (snap.fullWrap && snap.rows.some((r) => r.line === 1 && r.textLen === lastLineLen)) break;
        await sleep(60);
        snap = await p.probeTextForTest({ op: 'snapshot' });
      }
      console.log(
        `T11a-MEASURE|drag-below|fullWrap=${snap.fullWrap}|rows=${snap.rows.length}|lastLen=${lastLineLen}`,
      );
      const control = await p.probeTextForTest({
        op: 'dragSelect',
        fromLine: 0,
        fromChar: 2,
        targetY: 'belowRows',
        rightInset: 164,
      });
      const edge = await p.probeTextForTest({
        op: 'dragSelect',
        fromLine: 0,
        fromChar: 2,
        targetY: 'belowRows',
        rightInset: 4,
      });
      console.log(
        `T11a-MEASURE|drag-below|control|textLen=${control.selection.textLen}|focus=${JSON.stringify(control.selection.focus)}|rects=${control.selection.rectCount}|errors=${JSON.stringify(control.errors)}`,
      );
      console.log(
        `T11a-MEASURE|drag-below|edge|textLen=${edge.selection.textLen}|focus=${JSON.stringify(edge.selection.focus)}|rects=${edge.selection.rectCount}|errors=${JSON.stringify(edge.errors)}`,
      );
      for (const [name, s] of [
        ['control', control],
        ['edge', edge],
      ] as const) {
        if (s.selection.focus.line !== 1 || s.selection.focus.char !== lastLineLen) {
          failures.push(
            `belowRows ${name} focus=${s.selection.focus.line}:${s.selection.focus.char} expected=1:${lastLineLen}`,
          );
        }
      }
      if (edge.selection.textLen !== control.selection.textLen) {
        failures.push(`belowRows textLen edge=${edge.selection.textLen} != control=${control.selection.textLen}`);
      }
    } finally {
      p.dispose();
      await sleep(150);
    }
  } finally {
    rm(belowFile);
  }
  return failures;
}

async function runT11aDisposeProbeCheck(file: string): Promise<string[]> {
  const failures: string[] = [];
  const p = await openPanel(file);
  try {
    p.reveal();
    await sleep(120);
    let rejected = false;
    let message = '';
    void p.probeTextForTest({ op: 'hold' }, 5000).catch((e) => {
      rejected = true;
      message = String(e);
      return null;
    });
    await sleep(40);
    p.dispose();
    await sleep(220);
    console.log(`T11a-MEASURE|dispose-probe|rejected=${rejected}|message=${message}`);
    if (!rejected) failures.push('pending text probe promise did not reject on panel dispose');
    else if (!message.includes('disposed')) failures.push(`unexpected dispose error: ${message}`);
  } finally {
    try {
      p.dispose();
    } catch {
      /* already disposed */
    }
    await sleep(100);
  }
  return failures;
}

async function runT11aTextChecks(): Promise<void> {
  const failures: string[] = [];
  const cpFile = makeCp1252Fixture();
  const utf8File = makeUtf8ChineseFixture();
  const utf16File = makeUtf16Fixture();
  try {
    // 1. wrap-blank: allocated visual lines vs actual rendered content lines
    let totalBaseShort = 0;
    let totalOverrides = 0;
    for (const spec of [
      { label: 'cp1252', file: cpFile, enc: 'windows-1252', samples: [0, 30, 90, 180, 270] },
      { label: 'utf8-zh', file: utf8File, enc: 'utf8', samples: [0, 9, 36, 72, 108] },
      { label: 'utf16', file: utf16File, enc: 'utf16le', samples: [0, 9, 45, 90, 135] },
    ]) {
      const res = await t11aWrapFixture(spec.label, spec.file, spec.enc, spec.samples);
      failures.push(...res.failures);
      totalBaseShort += res.baseShort;
      totalOverrides += res.overrides;
      if (res.measured === 0) failures.push(`wrap-blank ${spec.label}: no rows measured`);
    }
    if (totalBaseShort > 0) {
      failures.push(`wrap-blank: baseVis underestimated actual on ${totalBaseShort} rows (overrides=${totalOverrides})`);
    }
    if (totalOverrides > 0) {
      failures.push(`wrap-blank: ${totalOverrides} rendered rows still rely on height overrides`);
    }
    if (failures.length === 0) {
      console.log(
        `wrap-blank PASS: allocated visual lines within 1 of actual for cp1252/utf8-zh/utf16, clipped=0; baseShort=0 overrides=${totalOverrides}`,
      );
    } else {
      console.log(`T11a-FAIL|wrap-blank|${failures.slice(0, 12).join(' ; ')}`);
    }

    // 2. sel-order: DOM order + selection survival
    const selFailures: string[] = [];
    const ps = await openPanel(cpFile);
    try {
      ps.reveal();
      ps.setWordWrap(false);
      await sleep(200);
      const first = await t11aReadStable(ps);
      const rowH = first.rowH > 0 ? first.rowH : first.unitRowH;
      const captureProbe = await ps.probeTextForTest({ op: 'pointerCaptureProbe', fromLine: 0 });
      console.log(`T11a-MEASURE|sel-order|capture-probe|${JSON.stringify(captureProbe.pointerCaptureProbe)}`);
      if (
        !captureProbe.pointerCaptureProbe ||
        captureProbe.pointerCaptureProbe.captureCalls !== 0 ||
        !captureProbe.pointerCaptureProbe.dragActiveDuringDown ||
        captureProbe.pointerCaptureProbe.dragActiveAfterUp
      ) {
        selFailures.push(
          `text pointerdown must not call setPointerCapture: ${JSON.stringify(captureProbe.pointerCaptureProbe)}`,
        );
      }
      await ps.probeTextForTest({ op: 'setScroll', scrollTop: 40 * rowH, scrollLeft: 0, render: true });
      await sleep(180);
      const after40 = await ps.probeTextForTest({ op: 'snapshot' });
      await ps.probeTextForTest({ op: 'setScroll', scrollTop: 20 * rowH, render: true });
      await sleep(180);
      const after20 = await ps.probeTextForTest({ op: 'snapshot' });
      console.log(
        `T11a-MEASURE|sel-order|after40|domOrder=${JSON.stringify(after40.domOrder)}|scrambled=${after40.domOrderScrambled}`,
      );
      console.log(
        `T11a-MEASURE|sel-order|after20|domOrder=${JSON.stringify(after20.domOrder)}|scrambled=${after20.domOrderScrambled}`,
      );
      if (!t11aRowsSorted(after20.domOrder) || after20.domOrderScrambled) {
        selFailures.push(`dom row order scrambled after scroll 40->20: ${JSON.stringify(after20.domOrder)}`);
      }
      if (!after20.domOrder.includes(20)) selFailures.push('dom order after scroll 20 misses line 20');

      await ps.probeTextForTest({ op: 'setScroll', scrollTop: 4 * rowH, render: true });
      await sleep(160);
      await ps.probeTextForTest({ op: 'selectRange', fromLine: 4, fromChar: 10, toLine: 8, toChar: 80 });
      const selBefore = await ps.probeTextForTest({ op: 'snapshot' });
      console.log(
        `T11a-MEASURE|sel-order|multi-before|textLen=${selBefore.selection.textLen}|contained=${JSON.stringify(selBefore.selection.contained)}`,
      );
      if (selBefore.selection.textLen <= 0) selFailures.push('multi-line selection setup failed (textLen=0)');
      await ps.probeTextForTest({ op: 'setScroll', scrollTop: 40 * rowH, render: true });
      await sleep(220);
      const selAfter = await ps.probeTextForTest({ op: 'snapshot' });
      console.log(
        `T11a-MEASURE|sel-order|multi-after-scroll|textLen=${selAfter.selection.textLen}|contained=${JSON.stringify(selAfter.selection.contained)}|domOrder=${JSON.stringify(selAfter.domOrder)}`,
      );
      if (selAfter.selection.textLen !== selBefore.selection.textLen) {
        selFailures.push(
          `multi-line selection textLen changed on scroll: ${selBefore.selection.textLen}->${selAfter.selection.textLen}`,
        );
      }
      if (JSON.stringify(selAfter.selection.contained) !== JSON.stringify(selBefore.selection.contained)) {
        selFailures.push(
          `multi-line selection contained changed: ${JSON.stringify(selBefore.selection.contained)}->${JSON.stringify(selAfter.selection.contained)}`,
        );
      }

      await ps.probeTextForTest({ op: 'clearSelection' });
      await ps.probeTextForTest({ op: 'setScroll', scrollTop: 6 * rowH, scrollLeft: 0, render: true });
      await sleep(160);
      await ps.probeTextForTest({ op: 'selectRange', fromLine: 6, fromChar: 20, toLine: 6, toChar: 120 });
      const longBefore = await ps.probeTextForTest({ op: 'snapshot' });
      console.log(
        `T11a-MEASURE|sel-order|long-before|textLen=${longBefore.selection.textLen}|anchor=${JSON.stringify(longBefore.selection.anchor)}|focus=${JSON.stringify(longBefore.selection.focus)}`,
      );
      await ps.probeTextForTest({ op: 'setScroll', scrollLeft: 300, render: true });
      await sleep(220);
      const longAfter = await ps.probeTextForTest({ op: 'snapshot' });
      console.log(
        `T11a-MEASURE|sel-order|long-after-hscroll|scrollLeft=${longAfter.scrollLeft}|textLen=${longAfter.selection.textLen}|anchor=${JSON.stringify(longAfter.selection.anchor)}|focus=${JSON.stringify(longAfter.selection.focus)}`,
      );
      if (longBefore.selection.textLen <= 0) selFailures.push('long-line selection setup failed (textLen=0)');
      if (longAfter.selection.textLen !== longBefore.selection.textLen) {
        selFailures.push(
          `long-line selection collapsed after scrollLeft: ${longBefore.selection.textLen}->${longAfter.selection.textLen}`,
        );
      }
      if (!longAfter.selection.anchor.connected || !longAfter.selection.focus.connected) {
        selFailures.push('long-line selection endpoints disconnected after scrollLeft');
      }
    } finally {
      ps.dispose();
      await sleep(150);
    }
    if (selFailures.length === 0) {
      console.log('sel-order PASS: DOM rows sorted after scroll 40->20; multi-line and long-line selections survive scrolling');
    } else {
      failures.push(...selFailures);
      console.log(`T11a-FAIL|sel-order|${selFailures.slice(0, 12).join(' ; ')}`);
    }

    // 3. fill-skip: unchanged rendered rows keep their text nodes across a scroll frame
    const skipFailures: string[] = [];
    const pf = await openPanel(cpFile);
    try {
      pf.reveal();
      pf.setWordWrap(false);
      await sleep(200);
      const base = await t11aReadStable(pf);
      const rowH = base.rowH > 0 ? base.rowH : base.unitRowH;
      await pf.probeTextForTest({ op: 'markTextNodes' });
      const marked = await pf.probeTextForTest({ op: 'snapshot' });
      await pf.probeTextForTest({ op: 'setScroll', scrollTop: 2 * rowH, render: true });
      await sleep(180);
      const after = await pf.probeTextForTest({ op: 'snapshot' });
      console.log(
        `T11a-MEASURE|fill-skip|marked=${marked.nodeStability.marked}|same=${after.nodeStability.same}|changed=${after.nodeStability.changed}|missing=${after.nodeStability.missing}|changedLines=${JSON.stringify(after.nodeStability.changedLines)}`,
      );
      if (after.nodeStability.marked === 0) skipFailures.push('fill-skip: no text nodes marked');
      if (after.nodeStability.changed !== 0) {
        skipFailures.push(
          `unchanged rows rebuilt text nodes: changed=${after.nodeStability.changed}, lines=${JSON.stringify(after.nodeStability.changedLines)}`,
        );
      }
      if (after.nodeStability.same === 0) skipFailures.push('fill-skip: no marked text node stayed stable');
    } finally {
      pf.dispose();
      await sleep(150);
    }
    if (skipFailures.length === 0) {
      console.log('fill-skip PASS: unchanged rows keep their text nodes across scroll frames');
    } else {
      failures.push(...skipFailures);
      console.log(`T11a-FAIL|fill-skip|${skipFailures.slice(0, 12).join(' ; ')}`);
    }

    // 4. cache bound: every rendered/loaded line cache entry must be evictable;
    // the column cache must not outlive lineCache (e4073b9 leak check).
    const cacheFailures = await runT11aCacheCheck();
    if (cacheFailures.length > 0) {
      failures.push(...cacheFailures);
      console.log(`T11a-FAIL|cache-bound|${cacheFailures.slice(0, 12).join(' ; ')}`);
    } else {
      console.log('cache-bound PASS: column cache stays bounded with lineCache');
    }

    // 5. drag endpoint on the scrollbar zone + pointermove buttons=0 reset
    for (const wrap of [false, true]) {
      const dragFailures = await runT11aDragCheck(wrap ? 'wrap' : 'nowrap', cpFile, wrap);
      if (dragFailures.length > 0) {
        failures.push(...dragFailures.map((f) => `drag-${wrap ? 'wrap' : 'nowrap'}: ${f}`));
        console.log(`T11a-FAIL|drag-${wrap ? 'wrap' : 'nowrap'}|${dragFailures.slice(0, 12).join(' ; ')}`);
      } else {
        console.log(`drag-${wrap ? 'wrap' : 'nowrap'} PASS: scrollbar-zone drag clamps to visible content edge; buttons=0 resets drag`);
      }
    }

    // 6. scrollbar-zone coverage: horizontal-scroll long line + blank area below rows
    const extraDragFailures = await runT11aExtraDragChecks(cpFile);
    if (extraDragFailures.length > 0) {
      failures.push(...extraDragFailures);
      console.log(`T11a-FAIL|drag-extra|${extraDragFailures.slice(0, 12).join(' ; ')}`);
    } else {
      console.log('drag-extra PASS: hscroll text edge and below-rows clamp to line end');
    }

    // 7. sample rebuild budget: 100k lines, 60 continuous scroll frames
    const rebuildFailures = await runT11aRebuildCheck();
    if (rebuildFailures.length > 0) {
      failures.push(...rebuildFailures);
      console.log(`T11a-FAIL|rebuild|${rebuildFailures.slice(0, 12).join(' ; ')}`);
    } else {
      console.log('rebuild PASS: continuous scroll does not trigger per-batch full table rebuilds');
    }

    // 8. body-focused PageDown invalidates pending goto re-anchor
    const keyNavFailures = await runT11aKeyNavCheck();
    if (keyNavFailures.length > 0) {
      failures.push(...keyNavFailures);
      console.log(`T11a-FAIL|keynav|${keyNavFailures.slice(0, 12).join(' ; ')}`);
    } else {
      console.log('keynav PASS: body PageDown invalidates pending goto re-anchor');
    }

    // 9. disposing a panel rejects an in-flight text probe promise
    const disposeProbeFailures = await runT11aDisposeProbeCheck(cpFile);
    if (disposeProbeFailures.length > 0) {
      failures.push(...disposeProbeFailures);
      console.log(`T11a-FAIL|dispose-probe|${disposeProbeFailures.slice(0, 12).join(' ; ')}`);
    } else {
      console.log('dispose-probe PASS: panel dispose rejects pending text probe');
    }
  } finally {
    rm(cpFile);
    rm(utf8File);
    rm(utf16File);
  }
  if (failures.length > 0) {
    throw new Error(`T11a text checks failed: ${failures.slice(0, 20).join(' ; ')}`);
  }
}

async function runT11aCacheCheck(): Promise<string[]> {
  const failures: string[] = [];
  const totalLines = 5000; // below eviction threshold: repeated pass must hit cache
  const lines: string[] = [];
  for (let i = 0; i < totalLines; i++) lines.push(`${i}:${'y'.repeat(57)}`);
  const file = makeFile('t11a-cache.txt', lines.join('\n') + '\n');
  const p = await openPanel(file);
  try {
    p.reveal();
    p.setWordWrap(true);
    const scanDeadline = Date.now() + 9000;
    while (Date.now() < scanDeadline) {
      const st = p.getState();
      if (st.scanDone && st.totalLines === totalLines) break;
      await sleep(25);
    }
    await sleep(220);
    const jumps = (delayMs: number) => {
      let chain: Promise<void> = Promise.resolve();
      for (let k = 0; k < 110; k++) {
        chain = chain.then(async () => {
          p.gotoLine(Math.min(totalLines - 10, k * 45));
          await sleep(delayMs);
        });
      }
      return chain;
    };
    await jumps(30);
    await sleep(400);
    const snap1 = await p.probeTextForTest({ op: 'snapshot' });
    // Re-run the same 110 jumps after the window is warm: cache total entries
    // and the merged cols metadata must not grow on repeated scrolling.
    await jumps(20);
    await sleep(400);
    const snap2 = await p.probeTextForTest({ op: 'snapshot' });
    console.log(
      `T11a-MEASURE|cache|phase=110|lineCache=${snap1.lineCacheSize}|colCache=${snap1.lineColumnsCacheSize}|totalLines=${snap1.totalLines}`,
    );
    console.log(
      `T11a-MEASURE|cache|phase=220|lineCache=${snap2.lineCacheSize}|colCache=${snap2.lineColumnsCacheSize}|growth=${snap2.lineCacheSize - snap1.lineCacheSize}`,
    );
    if (snap1.lineCacheSize === 0) failures.push('lineCache is empty after scroll');
    if (snap1.lineCacheSize >= totalLines) {
      failures.push(`lineCache=${snap1.lineCacheSize} unexpectedly loaded all ${totalLines} lines`);
    }
    if (snap1.lineColumnsCacheSize > snap1.lineCacheSize) {
      failures.push(`lineColumnsCache=${snap1.lineColumnsCacheSize} exceeds lineCache=${snap1.lineCacheSize}`);
    }
    if (snap1.lineColumnsCacheSize === 0) {
      failures.push('rendered rows did not cache any cols metadata (real-col probe check)');
    }
    if (snap2.lineColumnsCacheSize > snap2.lineCacheSize) {
      failures.push(`lineColumnsCache=${snap2.lineColumnsCacheSize} exceeds lineCache=${snap2.lineCacheSize}`);
    }
    if (snap2.lineCacheSize > snap1.lineCacheSize) {
      failures.push(
        `lineCache grew after repeated 110 jumps: ${snap1.lineCacheSize} -> ${snap2.lineCacheSize}`,
      );
    }
  } finally {
    p.dispose();
    await sleep(150);
    rm(file);
  }
  return failures;
}

async function runT11aDragCheck(label: string, file: string, wrap: boolean): Promise<string[]> {
  const failures: string[] = [];
  const p = await openPanel(file);
  try {
    p.reveal();
    p.setWordWrap(wrap);
    await t11aReadStable(p);
    await p.probeTextForTest({ op: 'setScroll', scrollTop: 0, scrollLeft: 0, render: true });
    await sleep(140);
    const control = await p.probeTextForTest({ op: 'dragSelect', fromLine: 0, fromChar: 5, rightInset: 60 });
    const edge = await p.probeTextForTest({ op: 'dragSelect', fromLine: 0, fromChar: 5, rightInset: 4 });
    console.log(
      `T11a-MEASURE|drag|${label}|control|textLen=${control.selection.textLen}|contained=${JSON.stringify(control.selection.contained)}|rects=${control.selection.rectCount}|errors=${JSON.stringify(control.errors)}`,
    );
    console.log(
      `T11a-MEASURE|drag|${label}|edge|textLen=${edge.selection.textLen}|contained=${JSON.stringify(edge.selection.contained)}|rects=${edge.selection.rectCount}|errors=${JSON.stringify(edge.errors)}`,
    );
    if (control.selection.textLen <= 0) {
      failures.push(`control selection empty (${JSON.stringify(control.selection)})`);
    }
    if (edge.selection.textLen !== control.selection.textLen) {
      failures.push(`textLen edge=${edge.selection.textLen} != control=${control.selection.textLen}`);
    }
    if (edge.selection.rectCount !== control.selection.rectCount) {
      failures.push(`rectCount edge=${edge.selection.rectCount} != control=${control.selection.rectCount}`);
    }
    if (JSON.stringify(edge.selection.contained) !== JSON.stringify(control.selection.contained)) {
      failures.push(
        `contained edge=${JSON.stringify(edge.selection.contained)} != control=${JSON.stringify(control.selection.contained)}`,
      );
    }
    await p.probeTextForTest({ op: 'dragAbort', fromLine: 0 });
    const abort = await p.probeTextForTest({ op: 'snapshot' });
    console.log(`T11a-MEASURE|drag|${label}|abort|dragActive=${abort.dragActive}`);
    if (abort.dragActive) failures.push('textDragActive stayed true after pointermove with buttons=0');
  } finally {
    p.dispose();
    await sleep(150);
  }
  return failures;
}

// ---- T12a: text <-> hex mode switch, position preservation, dirty confirm ----

async function waitUntil(
  cond: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 6000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await sleep(intervalMs);
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function runModeSwitchChecks(): Promise<void> {
  const LINE_BYTES = 64; // 63 content chars + LF: every line starts on a 64-byte boundary
  const lineCount = 5000; // 5000 × 64 = 320 KB > fullWrap budget -> virtual wrap path
  const lines: string[] = [];
  for (let i = 0; i < lineCount; i++) lines.push(`${String(i).padStart(5, '0')}:${'x'.repeat(57)}`);
  const fMode = makeFile('mode-switch-fixture.log', lines.join('\n') + '\n');
  const fTextDirty = makeFile(
    'mode-switch-dirty-text.log',
    Array.from({ length: 200 }, (_, i) => `dirty-text-${i}-payload`).join('\n') + '\n',
  );
  const binDirtyOriginal = Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 37) & 0xff));
  const fBinDirty = makeFile('mode-switch-dirty-bin.dat', binDirtyOriginal);
  const probes: BinaryProbeHost[] = [];
  const created: PanelBridge[] = [];
  try {
    // A. Text -> binary via the toolbar button: SAME panel, same viewColumn,
    //    HEX title, byte offset preserved within one hex row.
    const p0 = await openPanel(fMode);
    created.push(p0);
    p0.reveal();
    const column0 = p0.viewColumnForTest();
    await sleep(200);
    await waitScanDone(p0, lineCount);
    await sleep(220);
    p0.gotoLine(1000);
    const beforeText = await waitProbe(
      p0,
      (q) =>
        !q.binary &&
        Math.abs(q.firstLine - 1000) <= 1 &&
        q.topByte >= 0 &&
        q.topByte === q.firstLine * LINE_BYTES,
      'T12a text fixture at line 1000',
      8000,
    );
    const beforeTop = beforeText.topByte;
    assert.ok(beforeTop > 0, `T12a fixture must scroll past byte 0 (got ${beforeTop})`);
    const probe0 = attachBinaryProbe(p0);
    probes.push(probe0);
    const click0 = await probe0.send('clickModeToggle');
    assert.equal(click0.binary, false, 'first click runs in text mode');
    assert.equal(click0.toolbarFirst, true, 'mode toggle button sits before Search in the toolbar');
    assert.match(String(click0.label), /hex|十六进制/i, `text-mode toggle label must offer hex (got "${click0.label}")`);
    assert.match(
      String(click0.title),
      /switch to hex|切换到十六进制/i,
      `text-mode toggle must carry a tooltip title (got "${String(click0.title)}")`,
    );
    const initialListeners = rawModePanel(p0).disposables.length;
    const oldReader0 = rawModePanel(p0).reader;
    const oldIndexer0 = rawModePanel(p0).indexer;
    await waitSamePanelMode(p0, true, 'T12a text->binary same panel');
    assert.equal(p0.disposed, false, 'same panel stays open after switching to binary');
    assert.equal(p0.isBinaryMode(), true, 'same panel renders binary rows');
    assert.equal(p0.viewColumnForTest(), column0, 'switch keeps the same viewColumn');
    assert.equal(p0.resourceStatsForTest().panels, 1, 'registry keeps exactly one panel');
    assert.match(p0.panelTitleForTest(), /HEX/, `binary title must carry HEX (got "${p0.panelTitleForTest()}")`);
    assert.equal(rawModePanel(p0).disposables.length, initialListeners, 'host listener count stays constant');
    assert.equal(oldReader0?.isClosed, true, 'old reader released after teardown');
    assert.equal((oldIndexer0 as { cancelled?: boolean } | undefined)?.cancelled, true, 'old indexer cancelled');
    const bpr = p0.bytesPerRowForTest();
    const expectedRowByte = Math.floor(beforeTop / bpr) * bpr;
    const afterBinary = await waitProbe(
      p0,
      (q) => q.binary && q.topByte === expectedRowByte && q.bodyClass.split(/\s+/).includes('binary'),
      `binary view at byte ${expectedRowByte}`,
      6000,
    );
    assert.ok(
      afterBinary.topByte <= beforeTop && beforeTop - afterBinary.topByte < bpr,
      `text->binary top byte must stay within one row (before=${beforeTop}, after=${afterBinary.topByte}, bpr=${bpr})`,
    );
    assert.equal(afterBinary.firstLine, Math.floor(beforeTop / bpr), 'binary first row derives from byte offset');

    // B. Binary -> text via the same button: restored within one text line.
    const probe1 = attachBinaryProbe(p0);
    probes.push(probe1);
    const click1 = await probe1.send('clickModeToggle');
    assert.equal(click1.binary, true, 'second click runs in binary mode');
    assert.match(String(click1.label), /text|文本/i, `binary-mode toggle label must offer text (got "${click1.label}")`);
    assert.match(
      String(click1.title),
      /switch to text|切换到文本/i,
      `binary-mode toggle must carry a tooltip title (got "${String(click1.title)}")`,
    );
    await waitSamePanelMode(p0, false, 'T12a binary->text same panel');
    assert.equal(p0.disposed, false, 'same panel stays open after switching back to text');
    assert.equal(p0.isBinaryMode(), false, 'same panel renders text lines');
    assert.equal(p0.viewColumnForTest(), column0, 'switch back keeps the same viewColumn');
    assert.doesNotMatch(p0.panelTitleForTest(), /HEX/, 'text panel title must drop the HEX prefix');
    const afterBinaryTop = afterBinary.topByte;
    const afterText = await waitProbe(
      p0,
      (q) =>
        !q.binary &&
        q.topByte >= 0 &&
        q.topByte === q.firstLine * LINE_BYTES &&
        q.topByte <= afterBinaryTop &&
        afterBinaryTop - q.topByte < LINE_BYTES,
      `text view within one line of byte ${afterBinaryTop}`,
      8000,
    );
    console.log(
      `T12a-MEASURE|mode-switch|text-bin-text|beforeText=${beforeTop}|binTop=${afterBinary.topByte}|textTop=${afterText.topByte}|lineBytes=${LINE_BYTES}|bpr=${bpr}`,
    );

    // C. Repeated switches in the same panel: listeners stay constant, each
    //    switch releases its old reader/indexer, registry holds one panel.
    let switches = 2;
    for (let i = 0; i < 4; i++) {
      const prevReader = rawModePanel(p0).reader;
      const prevIndexer = rawModePanel(p0).indexer;
      const listenersBefore = rawModePanel(p0).disposables.length;
      const expectBinary = !p0.isBinaryMode();
      const probe = attachBinaryProbe(p0);
      probes.push(probe);
      await probe.send('clickModeToggle');
      await waitSamePanelMode(p0, expectBinary, `repeat switch ${switches + 1}`);
      assert.equal(p0.disposed, false, `switch ${switches + 1}: same panel open`);
      assert.equal(p0.isBinaryMode(), expectBinary, `switch ${switches + 1}: mode flipped in place`);
      assert.equal(p0.resourceStatsForTest().panels, 1, `switch ${switches + 1}: exactly one panel registered`);
      assert.equal(rawModePanel(p0).disposables.length, listenersBefore, `switch ${switches + 1}: listener count stable`);
      assert.equal(prevReader?.isClosed, true, `switch ${switches + 1}: previous reader released`);
      if (prevIndexer) {
        assert.equal((prevIndexer as { cancelled?: boolean }).cancelled, true, `switch ${switches + 1}: previous indexer cancelled`);
      }
      assert.notEqual(p0.viewColumnForTest(), -1, `switch ${switches + 1}: live viewColumn`);
      switches++;
    }
    await waitProbe(p0, (q) => q.topByte >= 0, 'same panel after repeated mode switches');
    console.log(`T12a-MEASURE|mode-switch|repeat|switches=${switches}|panels=1|oldReleases=teardown`);
    p0.dispose();
    await waitUntil(() => {
      const st = p0.resourceStatsForTest();
      return st.disposed && st.readerClosed && st.disposables === 0 && st.panels === 0;
    }, 'repeat fixture panel released before dirty checks', 4000);

    // D. Dirty binary edit: cancel keeps the panel + edit; discard switches
    //    in the same panel cleanly without writing byte edits.
    const bp0 = (await vscode.commands.executeCommand(
      'viewbigfile.openAsBinary',
      vscode.Uri.file(fBinDirty),
    )) as PanelBridge | undefined;
    assert.ok(bp0, 'openAsBinary must return the dirty-binary fixture panel');
    created.push(bp0);
    bp0.reveal();
    await bp0.getReady();
    await sleep(200);
    bp0.enableEditForTest();
    bp0.editByteForTest(4, 0x5a);
    assert.equal(bp0.getState().dirty, true, 'binary edit must mark the session dirty');
    const promptCalls: {
      title: string;
      detail: string;
      options: string[];
      items: readonly { title: string; isCloseAffordance?: boolean }[] | undefined;
    }[] = [];
    bp0.setModeSwitchPromptForTest((title, detail, options, items) => {
      promptCalls.push({
        title,
        detail,
        options: options.slice(),
        items: items ? items.map((it) => ({ ...it })) : undefined,
      });
      return options[2]; // cancel
    });
    const bprobe0 = attachBinaryProbe(bp0);
    probes.push(bprobe0);
    await bprobe0.send('clickModeToggle');
    await waitUntil(() => promptCalls.length === 1, 'dirty binary mode-switch prompt (cancel branch)');
    await sleep(260);
    assert.equal(promptCalls[0].options.length, 3, 'dirty prompt must offer save/discard/cancel');
    assert.equal(promptCalls[0].items?.[2]?.isCloseAffordance, true, 'cancel must be the close affordance');
    assert.equal(bp0.disposed, false, 'choosing cancel must keep the binary panel open');
    assert.equal(bp0.isBinaryMode(), true, 'cancel must not switch mode');
    assert.equal(bp0.getState().dirty, true, 'cancel must keep pending binary edits');
    const binaryCancelKept = bp0.disposed === false && bp0.isBinaryMode();
    const binaryListeners = rawModePanel(bp0).disposables.length;
    const binaryOldReader = rawModePanel(bp0).reader;
    bp0.setModeSwitchPromptForTest((_title, _detail, options) => options[1]); // discard
    await bprobe0.send('clickModeToggle');
    await waitSamePanelMode(bp0, false, 'dirty binary discard same panel');
    assert.equal(bp0.isBinaryMode(), false, 'discard-and-switch must land in text mode');
    assert.equal(bp0.getState().dirty, false, 'same panel must start clean after discard');
    assert.equal(rawModePanel(bp0).disposables.length, binaryListeners, 'listener count constant after dirty discard');
    assert.equal(binaryOldReader?.isClosed, true, 'old binary reader released on discard switch');
    assert.equal(
      fs.readFileSync(fBinDirty)[4],
      binDirtyOriginal[4],
      'discarded binary edit must not be written to disk',
    );

    // E. Dirty text edit: cancel branch keeps the panel and the unsaved line.
    const tp0 = await openPanel(fTextDirty);
    created.push(tp0);
    tp0.reveal();
    await sleep(200);
    await waitScanDone(tp0, 200);
    tp0.enableEditForTest();
    await tp0.editLineForTest(10, 'edited-line-for-mode-switch');
    assert.equal(tp0.getState().dirty, true, 'text line edit must mark the session dirty');
    let textPromptCalls = 0;
    tp0.setModeSwitchPromptForTest((_title, _detail, options) => {
      textPromptCalls++;
      return options[2]; // cancel
    });
    const tprobe = attachBinaryProbe(tp0);
    probes.push(tprobe);
    await tprobe.send('clickModeToggle');
    await waitUntil(() => textPromptCalls === 1, 'dirty text mode-switch prompt (cancel branch)');
    await sleep(260);
    assert.equal(tp0.disposed, false, 'text cancel must keep the panel open');
    assert.equal(tp0.isBinaryMode(), false, 'text cancel must not switch mode');
    assert.equal(tp0.getState().dirty, true, 'text cancel must keep the unsaved edit');
    assert.equal(
      fs.readFileSync(fTextDirty, 'utf8').split('\n')[10],
      'dirty-text-10-payload',
      'cancel must not write the text edit to disk',
    );
    console.log(
      `T12a-MEASURE|mode-switch|dirty|binaryCancelKept=${binaryCancelKept}|binaryDiscardSwitched=${bp0.isBinaryMode() === false}|textCancelKept=${tp0.disposed === false}`,
    );
    console.log(
      'mode-switch PASS: button toggles text<->hex in the same tab/panel, preserves byte offset within one row/line, confirms dirty edits, tears down and rebuilds resources in place',
    );
  } finally {
    for (const h of probes) h.dispose();
    for (const p of created) {
      try {
        if (!p.disposed) p.dispose();
      } catch (e) {
        console.log(`T12a cleanup warning: dispose failed: ${String(e)}`);
      }
    }
    if (created.length > 0) {
      await waitUntil(
        () =>
          created.every((p) => {
            const st = p.resourceStatsForTest();
            return st.disposed && st.readerClosed && st.disposables === 0;
          }),
        'all T12a test panels released',
        5000,
      ).catch((e: unknown) => {
        console.log(`T12a cleanup warning: panels not fully released: ${String(e)}`);
      });
    }
    BigFileViewerPanel.disposeAll();
    await sleep(200);
    rm(fMode);
    rm(fTextDirty);
    rm(fBinDirty);
  }
}

// ---- T12a fix checks: same-tab re-init, offsets, scan estimate, interaction ----

interface RawModePanelInternals {
  reader?: { isClosed: boolean };
  indexer?: { cancelled?: boolean; scanDone?: boolean };
  disposables: { dispose(): void }[];
}

function rawModePanel(p: PanelBridge): RawModePanelInternals {
  return p as unknown as RawModePanelInternals;
}

function fixedLines63(count: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const prefix = `${String(i).padStart(5, '0')}:`;
    out.push(prefix + 'x'.repeat(63 - prefix.length));
  }
  return out;
}

async function waitSamePanelMode(p: PanelBridge, expectBinary: boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    if (p.disposed) assert.fail(`${label}: mode switch must keep the panel open (old panel disposed)`);
    try {
      const q = await p.probeWebviewForTest(120);
      if (q.binary === expectBinary) return;
      last = `binary=${q.binary} bodyClass="${q.bodyClass}"`;
    } catch (e) {
      last = String(e);
    }
    await sleep(40);
  }
  assert.fail(`${label}: timed out waiting for same-panel ${expectBinary ? 'binary' : 'text'} mode (${last})`);
}

async function cleanupModeCheck(
  files: readonly string[],
  probes: readonly { dispose(): void }[],
  panels: readonly PanelBridge[],
): Promise<void> {
  for (const h of probes) {
    try {
      h.dispose();
    } catch {
      /* ignore */
    }
  }
  for (const p of panels) {
    try {
      if (!p.disposed) p.dispose();
    } catch {
      /* ignore */
    }
  }
  BigFileViewerPanel.disposeAll();
  await sleep(160);
  for (const f of [...new Set(files)]) {
    try {
      rm(f);
    } catch (e) {
      console.log(`mode-switch cleanup warning: ${String(e)}`);
    }
  }
}

async function setGlobalSetting(key: string, value: unknown): Promise<unknown> {
  const cfg = vscode.workspace.getConfiguration('viewbigfile');
  const prev = cfg.inspect(key)?.globalValue;
  await cfg.update(key, value, vscode.ConfigurationTarget.Global);
  return prev;
}

async function restoreGlobalSetting(key: string, value: unknown): Promise<void> {
  await vscode.workspace.getConfiguration('viewbigfile').update(key, value, vscode.ConfigurationTarget.Global);
}

async function probeUserScroll(panel: PanelBridge, scrollTop: number): Promise<void> {
  const req = {
    op: 'setScroll',
    scrollTop,
    scrollLeft: 0,
    render: true,
    userScroll: true,
  } as unknown as Parameters<PanelBridge['probeTextForTest']>[0];
  await panel.probeTextForTest(req);
}

interface RawModePrivates {
  replaceBusy?: boolean;
  modeSwitchBusy?: boolean;
  initialByteOffset?: number;
  initialOffsetEstimated?: boolean;
  __lastModeSwitchRejectionForTest?: string;
  __lastModeSwitchErrorForTest?: string;
  __modeSwitchFailForTest?: () => void;
  __replaceGateForTest?: Promise<void>;
  runSearch?(needle: string, caseSensitive: boolean): Promise<void>;
  handleReplaceAll?(replacement: string): Promise<void>;
  post?(msg: unknown): void;
}

function rawModePrivates(p: PanelBridge): RawModePrivates {
  return p as unknown as RawModePrivates;
}

/** Open the large cyclic fixture as binary, jump to the target and switch to
 * text; waits for the pre-scan estimated position + label to be visible. */
async function openEstimatedTextOnLarge(
  file: string,
  targetOffset: number,
  panels: PanelBridge[],
  probes: BinaryProbeHost[],
  label: string,
): Promise<{
  bp: PanelBridge;
  probe: BinaryProbeHost;
  expected: { line: number; lineStart: number };
  binaryOffset: number;
}> {
  const bp = (await vscode.commands.executeCommand('viewbigfile.openAsBinary', vscode.Uri.file(file))) as
    | PanelBridge
    | undefined;
  assert.ok(bp, `${label}: large binary panel must open`);
  panels.push(bp);
  bp.reveal();
  await bp.getReady();
  await sleep(150);
  const bpr = bp.bytesPerRowForTest();
  bp.gotoOffsetForTest(targetOffset);
  const afterGoto = await waitProbe(
    bp,
    (q) => q.binary && q.topByte >= 0 && Math.abs(q.topByte - targetOffset) <= bpr * 64,
    `${label}: large binary goto near ${targetOffset}`,
    8000,
  );
  const binaryOffset = afterGoto.topByte;
  const expected = fixtureLineAtOffset(binaryOffset);
  const probe = attachBinaryProbe(bp);
  probes.push(probe);
  await probe.send('clickModeToggle');
  await waitSamePanelMode(bp, false, `${label}: switch to text`, 12000);
  const deadline = Date.now() + 3000;
  let estimated = false;
  while (Date.now() < deadline) {
    const st = bp.getState();
    let q: WebviewProbeResult | undefined;
    try {
      q = await bp.probeWebviewForTest(500);
    } catch {
      q = undefined;
    }
    if (q && !q.binary && q.firstLine > 1000 && /estimated|估算/i.test(q.toolbarText)) {
      estimated = true;
      break;
    }
    if (st.scanDone) break;
    await sleep(5);
  }
  assert.ok(estimated, `${label}: estimated locate must be visible before scan completes`);
  return { bp, probe, expected, binaryOffset };
}

interface LargeCycleFixture {
  file: string;
  targetOffset: number;
  targetLine: number;
}

function makeLargeCyclicFixture(cycles = 20): LargeCycleFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewbigfile-it-'));
  const file = path.join(dir, 'mode-switch-large-cyclic.log');
  // UTF-16LE without a BOM (auto-detected by the zero-byte parity): the
  // code-unit scanner is slow enough that the mid-file target is still
  // unscanned while the mode-switched webview loads, and the file holds only
  // 20,480 lines so nowrap scroll mapping stays in the exact pixel regime.
  const shortLine = Buffer.from('a\n', 'utf16le');
  const longLine = Buffer.from('x'.repeat(16383) + '\n', 'utf16le');
  const cycleBuf = Buffer.alloc(512 * shortLine.length + 512 * longLine.length);
  let off = 0;
  for (let i = 0; i < 512; i++) {
    shortLine.copy(cycleBuf, off);
    off += shortLine.length;
  }
  for (let i = 0; i < 512; i++) {
    longLine.copy(cycleBuf, off);
    off += longLine.length;
  }
  const fd = fs.openSync(file, 'w');
  try {
    for (let c = 0; c < cycles; c++) fs.writeSync(fd, cycleBuf);
  } finally {
    fs.closeSync(fd);
  }
  // Mid-file target: the switch's fresh index scan has not reached it while
  // the new webview loads, so the estimated-locate path is exercised before
  // scanDone (the cyclic layout makes the interpolation differ from exact).
  const targetCycle = 12;
  const targetLocalLine = 304; // 304 × 4 = 1216 bytes: divisible by 8/16/32
  const targetOffset = targetCycle * cycleBuf.length + targetLocalLine * shortLine.length;
  const targetLine = targetCycle * 1024 + targetLocalLine;
  return { file, targetOffset, targetLine };
}

/** Map any byte offset in the cyclic fixture to its containing line + line start. */
function fixtureLineAtOffset(offset: number): { line: number; lineStart: number } {
  const SHORT_BYTES = 512 * 4;
  const LONG_BYTES = 512 * 32768;
  const CYCLE_BYTES = SHORT_BYTES + LONG_BYTES;
  const c = Math.floor(Math.max(0, offset) / CYCLE_BYTES);
  const rem = Math.max(0, offset) - c * CYCLE_BYTES;
  if (rem < SHORT_BYTES) {
    const local = Math.floor(rem / 4);
    return { line: c * 1024 + local, lineStart: c * CYCLE_BYTES + local * 4 };
  }
  const local = 512 + Math.min(511, Math.floor((rem - SHORT_BYTES) / 32768));
  return {
    line: c * 1024 + local,
    lineStart: c * CYCLE_BYTES + SHORT_BYTES + (local - 512) * 32768,
  };
}

async function runModeSwitchFixChecks(): Promise<void> {
  const failures: string[] = [];
  const runCheck = async (name: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      console.log(`mode-switch-fix CHECK PASS: ${name}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      failures.push(`${name}: ${msg}`);
      console.log(`mode-switch-fix CHECK FAIL: ${name}: ${msg}`);
    }
  };

  let largeFixture: LargeCycleFixture | undefined;
  const ensureLarge = (): LargeCycleFixture => (largeFixture ??= makeLargeCyclicFixture());

  // Saves below must not wait on the default 'ask' backup prompt (headless).
  const prevSaveBackup = await setGlobalSetting('saveBackup', 'never');
  try {
    await runCheck('labels-title-identity-reinit', async () => {
      const f = makeFile('mode-fix-labels.log', fixedLines63(80).join('\n') + '\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, 80);
        await sleep(180);
        const initHtml = p.webviewHtmlForTest();
        const initColumn = p.viewColumnForTest();
        const initialListeners = rawModePanel(p).disposables.length;
        const oldReader = rawModePanel(p).reader;
        const oldIndexer = rawModePanel(p).indexer;
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        const click = await probe.send('clickModeToggle');
        assert.match(String(click.label), /^(Hex view|十六进制视图)$/i, `text-mode label (got "${String(click.label)}")`);
        assert.match(
          String(click.title),
          /^(Switch to hex view|切换到十六进制视图)$/i,
          `text-mode tooltip title (got "${String(click.title)}")`,
        );
        await waitSamePanelMode(p, true, 'labels-title text->binary');
        assert.equal(p.disposed, false, 'same panel stays open after switch');
        assert.equal(p.isBinaryMode(), true, 'same panel enters binary mode');
        assert.equal(p.viewColumnForTest(), initColumn, 'viewColumn unchanged');
        assert.match(p.panelTitleForTest(), /HEX/, `binary panel title (got "${p.panelTitleForTest()}")`);
        assert.equal(p.resourceStatsForTest().panels, 1, 'registry holds exactly one panel');
        assert.notEqual(p.webviewHtmlForTest(), initHtml, 're-init replaces the webview html');
        const nonceRe = /script-src 'nonce-([0-9a-f-]+)'/;
        const oldNonce = initHtml.match(nonceRe)?.[1];
        const newNonce = p.webviewHtmlForTest().match(nonceRe)?.[1];
        assert.ok(oldNonce && newNonce && oldNonce !== newNonce, 're-init uses a fresh CSP nonce');
        const raw = rawModePanel(p);
        assert.notEqual(raw.reader, oldReader, 'switch opens a fresh reader');
        assert.equal(oldReader?.isClosed, true, 'old reader closed on teardown');
        assert.ok(oldIndexer && raw.indexer !== oldIndexer, 'old indexer detached on teardown');
        assert.equal((oldIndexer as { cancelled?: boolean }).cancelled, true, 'old indexer cancelled on teardown');
        assert.equal(raw.disposables.length, initialListeners, 'host listener count stays constant');
        const bp = await p.probeWebviewForTest(3000);
        assert.match(bp.toolbarText, /(Text view|文本视图)/, `binary toolbar label (got "${bp.toolbarText}")`);
        const click2 = await probe.send('clickModeToggle');
        assert.match(String(click2.label), /^(Text view|文本视图)$/i, `binary-mode label (got "${String(click2.label)}")`);
        assert.match(
          String(click2.title),
          /^(Switch to text view|切换到文本视图)$/i,
          `binary-mode tooltip title (got "${String(click2.title)}")`,
        );
        await waitSamePanelMode(p, false, 'labels-title binary->text');
        assert.doesNotMatch(p.panelTitleForTest(), /HEX/, 'text panel title drops HEX');
        assert.equal(raw.disposables.length, initialListeners, 'listener count constant after switch back');
        assert.ok(raw.indexer, 'text mode rebuilds the line indexer');
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('text-bin-text-roundtrip-repeat', async () => {
      const LINE_BYTES = 64;
      const lineCount = 5000;
      const f = makeFile('mode-fix-roundtrip.log', fixedLines63(lineCount).join('\n') + '\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, lineCount);
        await sleep(180);
        const column = p.viewColumnForTest();
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        p.gotoLine(1000);
        const beforeText = await waitProbe(
          p,
          (q) => !q.binary && Math.abs(q.firstLine - 1000) <= 1 && q.topByte === q.firstLine * LINE_BYTES,
          'mode-switch fixture at line 1000',
          8000,
        );
        const beforeTop = beforeText.topByte;
        assert.ok(beforeTop > 0, `fixture must scroll past byte 0 (got ${beforeTop})`);
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, true, 'roundtrip text->binary');
        assert.equal(p.isBinaryMode(), true);
        assert.equal(p.viewColumnForTest(), column);
        assert.match(p.panelTitleForTest(), /HEX/);
        const bpr = p.bytesPerRowForTest();
        const expectedRowByte = Math.floor(beforeTop / bpr) * bpr;
        const afterBinary = await waitProbe(
          p,
          (q) => q.binary && q.topByte === expectedRowByte && q.bodyClass.split(/\s+/).includes('binary'),
          `binary view at byte ${expectedRowByte}`,
          8000,
        );
        assert.ok(afterBinary.topByte <= beforeTop && beforeTop - afterBinary.topByte < bpr);
        assert.equal(afterBinary.firstLine, Math.floor(beforeTop / bpr));
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, false, 'roundtrip binary->text');
        assert.equal(p.isBinaryMode(), false);
        const afterText = await waitProbe(
          p,
          (q) =>
            !q.binary &&
            q.topByte >= 0 &&
            q.topByte === q.firstLine * LINE_BYTES &&
            q.topByte <= afterBinary.topByte &&
            afterBinary.topByte - q.topByte < LINE_BYTES,
          `text view within one line of byte ${afterBinary.topByte}`,
          8000,
        );
        console.log(
          `T12a-MEASURE|mode-switch|text-bin-text|beforeText=${beforeTop}|binTop=${afterBinary.topByte}|textTop=${afterText.topByte}|lineBytes=${LINE_BYTES}|bpr=${bpr}`,
        );
        // repeated switches in the SAME panel: listener count constant, resources released
        const identityPanels = p.resourceStatsForTest().panels;
        const listenersAtStart = rawModePanel(p).disposables.length;
        let switches = 2;
        for (let i = 0; i < 4; i++) {
          const expectBinary = !p.isBinaryMode();
          const prevReader = rawModePanel(p).reader;
          const prevIndexer = rawModePanel(p).indexer;
          const listenersBefore = rawModePanel(p).disposables.length;
          await probe.send('clickModeToggle');
          await waitSamePanelMode(p, expectBinary, `repeat switch ${switches + 1}`);
          assert.equal(p.disposed, false, `switch ${switches + 1}: same panel open`);
          assert.equal(p.isBinaryMode(), expectBinary, `switch ${switches + 1}: mode flipped in place`);
          assert.equal(p.resourceStatsForTest().panels, identityPanels, `switch ${switches + 1}: panel registry count`);
          assert.equal(rawModePanel(p).disposables.length, listenersBefore, `switch ${switches + 1}: listener count stable`);
          assert.equal(rawModePanel(p).disposables.length, listenersAtStart, `switch ${switches + 1}: listeners equal initial`);
          assert.equal(prevReader?.isClosed, true, `switch ${switches + 1}: previous reader released`);
          assert.notEqual(rawModePanel(p).reader, prevReader, `switch ${switches + 1}: fresh reader`);
          if (prevIndexer) {
            assert.equal((prevIndexer as { cancelled?: boolean }).cancelled, true, `switch ${switches + 1}: previous indexer cancelled`);
            assert.notEqual(rawModePanel(p).indexer, prevIndexer, `switch ${switches + 1}: indexer replaced`);
          }
          if (expectBinary) {
            assert.equal(rawModePanel(p).indexer, undefined, `switch ${switches + 1}: binary mode holds no indexer`);
          } else {
            assert.ok(rawModePanel(p).indexer, `switch ${switches + 1}: text mode builds indexer`);
          }
          assert.notEqual(p.viewColumnForTest(), -1, `switch ${switches + 1}: viewColumn remains valid`);
          switches++;
        }
        console.log(`T12a-MEASURE|mode-switch|repeat|switches=${switches}|panels=1|listeners=${listenersAtStart}`);
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('nonaligned-line-rounding', async () => {
      const lens = [7, 13, 19, 25, 31, 37, 43, 11];
      const lines: string[] = [];
      for (let i = 0; i < 320; i++) {
        const len = lens[i % lens.length];
        const prefix = `L${String(i).padStart(3, '0')}:`;
        lines.push(prefix + 'b'.repeat(Math.max(0, len - prefix.length)));
      }
      const offsets: number[] = [];
      let acc = 0;
      for (const l of lines) {
        offsets.push(acc);
        acc += Buffer.byteLength(l, 'utf8') + 1;
      }
      const fileText = lines.join('\n') + '\n';
      const targetLine = 137;
      const targetOffset = offsets[targetLine];
      assert.ok(targetOffset % 16 !== 0, `fixture must be non-16-aligned (got ${targetOffset})`);
      const f = makeFile('mode-fix-nonaligned.log', fileText);
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, lines.length);
        await sleep(160);
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        p.gotoLine(targetLine);
        await waitProbe(
          p,
          (q) => !q.binary && q.firstLine === targetLine && q.topByte === targetOffset,
          `nonaligned text line ${targetLine} at ${targetOffset}`,
          6000,
        );
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, true, 'nonaligned text->binary');
        const bpr = p.bytesPerRowForTest();
        const expectedRow = Math.floor(targetOffset / bpr);
        const expectedRowByte = expectedRow * bpr;
        assert.ok(expectedRowByte < targetOffset, `floor rounding must truncate when unaligned (rowByte=${expectedRowByte}, offset=${targetOffset})`);
        const afterBinary = await waitProbe(
          p,
          (q) => q.binary && q.firstLine === expectedRow && q.topByte === expectedRowByte,
          `nonaligned binary row ${expectedRow} at ${expectedRowByte}`,
          6000,
        );
        assert.equal(afterBinary.topByte, Math.floor(targetOffset / bpr) * bpr);
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, false, 'nonaligned binary->text');
        // The round trip returns to the exact text line the user left (the
        // panel remembers the pre-switch text offset while the binary view has
        // not moved off that row) — no upward drift when the line start is not
        // row-aligned.
        const backLine = targetLine;
        await waitProbe(
          p,
          (q) => !q.binary && q.firstLine === backLine && q.topByte === targetOffset,
          `nonaligned text roundtrip line ${backLine} at ${targetOffset}`,
          6000,
        );
        console.log(
          `T12a-MEASURE|mode-switch|nonaligned|line=${targetLine}|offset=${targetOffset}|bpr=${bpr}|row=${expectedRow}|rowByte=${expectedRowByte}|backLine=${backLine}`,
        );
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('nonaligned-roundtrip-10x', async () => {
      const lens = [7, 13, 19, 25, 31, 37, 43, 11];
      const lines: string[] = [];
      for (let i = 0; i < 320; i++) {
        const len = lens[i % lens.length];
        const prefix = `L${String(i).padStart(3, '0')}:`;
        lines.push(prefix + 'b'.repeat(Math.max(0, len - prefix.length)));
      }
      const offsets: number[] = [];
      let acc = 0;
      for (const l of lines) {
        offsets.push(acc);
        acc += Buffer.byteLength(l, 'utf8') + 1;
      }
      const targetLine = 137;
      const targetOffset = offsets[targetLine];
      assert.ok(targetOffset % 16 !== 0, `fixture must be non-16-aligned (got ${targetOffset})`);
      const f = makeFile('mode-fix-nonaligned-10x.log', lines.join('\n') + '\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, lines.length);
        await sleep(160);
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        p.gotoLine(targetLine);
        await waitProbe(
          p,
          (q) => !q.binary && q.firstLine === targetLine && q.topByte === targetOffset,
          `10x text line ${targetLine} at ${targetOffset}`,
          6000,
        );
        const bpr = p.bytesPerRowForTest();
        const expectedRow = Math.floor(targetOffset / bpr);
        const expectedRowByte = expectedRow * bpr;
        const visited: number[] = [];
        for (let i = 0; i < 10; i++) {
          await probe.send('clickModeToggle');
          await waitSamePanelMode(p, true, `10x text->binary cycle ${i + 1}`);
          const bin = await waitProbe(
            p,
            (q) => q.binary && q.firstLine === expectedRow && q.topByte === expectedRowByte,
            `10x binary row ${expectedRow} at cycle ${i + 1}`,
            6000,
          );
          assert.equal(bin.firstLine, expectedRow, `cycle ${i + 1}: binary row must not drift`);
          await probe.send('clickModeToggle');
          await waitSamePanelMode(p, false, `10x binary->text cycle ${i + 1}`);
          const txt = await waitProbe(
            p,
            (q) => !q.binary && q.firstLine === targetLine && q.topByte === targetOffset,
            `10x text line ${targetLine} at cycle ${i + 1}`,
            6000,
          );
          visited.push(txt.firstLine);
          assert.equal(txt.firstLine, targetLine, `cycle ${i + 1}: text line must not drift (got ${txt.firstLine})`);
          assert.equal(txt.topByte, targetOffset, `cycle ${i + 1}: text offset must not drift`);
        }
        assert.deepEqual(
          visited,
          Array.from({ length: 10 }, () => targetLine),
          `10 round trips must stay on line ${targetLine} (got ${visited.join(',')})`,
        );
        console.log(
          `T12a-MEASURE|mode-switch|roundtrip-10x|line=${targetLine}|offset=${targetOffset}|bpr=${bpr}|row=${expectedRow}|rowByte=${expectedRowByte}|visited=${visited.join(',')}`,
        );
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    const roundTripAt = async (
      label: string,
      file: string,
      line: number,
      lineBytes: number,
      setup?: (p: PanelBridge) => Promise<void>,
      totalLines = 0,
    ): Promise<void> => {
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(file);
        panels.push(p);
        p.reveal();
        if (totalLines > 0) await waitScanDone(p, totalLines);
        if (setup) await setup(p);
        await sleep(160);
        const offset = line * lineBytes;
        p.gotoLine(line);
        await waitProbe(p, (q) => !q.binary && q.firstLine === line && q.topByte === offset, `${label} top line ${line}`, 6000);
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, true, `${label} text->binary`);
        const bpr = p.bytesPerRowForTest();
        const row = Math.floor(offset / bpr);
        const rowByte = row * bpr;
        await waitProbe(p, (q) => q.binary && q.firstLine === row && q.topByte === rowByte, `${label} binary row ${row}`, 6000);
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, false, `${label} binary->text`);
        await waitProbe(p, (q) => !q.binary && q.firstLine === line && q.topByte === offset, `${label} text roundtrip line ${line}`, 6000);
        console.log(`T12a-MEASURE|mode-switch|render-path|${label}|line=${line}|offset=${offset}|row=${row}|rowByte=${rowByte}|bpr=${bpr}`);
      } finally {
        await cleanupModeCheck([file], probes, panels);
      }
    };

    await runCheck('render-path-fullwrap', async () => {
      const lineCount = 120;
      const f = makeFile('mode-fix-fullwrap.log', fixedLines63(lineCount).join('\n') + '\n');
      await roundTripAt(
        'fullwrap',
        f,
        77,
        64,
        async (p) => {
          p.setWordWrap(true);
          await waitProbe(
            p,
            (q) => !q.binary && q.bodyClass.split(/\s+/).includes('fullwrap'),
            'fullwrap body class',
            4000,
          );
        },
        lineCount,
      );
    });

    await runCheck('render-path-nowrap', async () => {
      const lineCount = 600;
      const f = makeFile('mode-fix-nowrap.log', fixedLines63(lineCount).join('\n') + '\n');
      await roundTripAt(
        'nowrap',
        f,
        400,
        64,
        async (p) => {
          p.setWordWrap(false);
          await waitProbe(
            p,
            (q) => {
              const cls = q.bodyClass.split(/\s+/);
              return !q.binary && !cls.includes('wrap') && !cls.includes('fullwrap');
            },
            'nowrap body class',
            4000,
          );
        },
        lineCount,
      );
    });

    await runCheck('render-path-wraplines', async () => {
      const lineCount = 4200;
      const f = makeFile('mode-fix-wraplines.log', fixedLines63(lineCount).join('\n') + '\n');
      const prevWrap = await setGlobalSetting('wordWrap', true);
      const prevWrapLines = await setGlobalSetting('wrapLines', 2);
      try {
        await roundTripAt(
          'wraplines',
          f,
          3500,
          64,
          async (p) => {
            await waitProbe(
              p,
              (q) => {
                const cls = q.bodyClass.split(/\s+/);
                return !q.binary && cls.includes('wrap') && !cls.includes('fullwrap');
              },
              'wrapLines>0 body class',
              5000,
            );
          },
          lineCount,
        );
      } finally {
        await restoreGlobalSetting('wrapLines', prevWrapLines);
        await restoreGlobalSetting('wordWrap', prevWrap);
      }
    });

    await runCheck('first-line-uncached-switch', async () => {
      const lineCount = 3000;
      const f = makeFile('mode-fix-uncached.log', fixedLines63(lineCount).join('\n') + '\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, lineCount);
        p.setWordWrap(false);
        await waitProbe(
          p,
          (q) => {
            const cls = q.bodyClass.split(/\s+/);
            return !q.binary && !cls.includes('wrap') && !cls.includes('fullwrap');
          },
          'uncached fixture nowrap',
          4000,
        );
        await sleep(160);
        const snap = await p.probeTextForTest({ op: 'snapshot' });
        assert.ok(snap.lineCacheSize < lineCount, `line cache must not hold all lines (got ${snap.lineCacheSize})`);
        const targetLine = 2500;
        const scrollTop = lineToScroll(targetLine, snap.totalLines, snap.spacerH, snap.rowH, snap.scrollerClientHeight);
        assert.ok(scrollTop > 0, 'target line must map to a positive scrollTop');
        await p.probeTextForTest({ op: 'setScroll', scrollTop, scrollLeft: 0, render: false });
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, true, 'uncached-line switch');
        const bpr = p.bytesPerRowForTest();
        const expectedOffset = targetLine * 64;
        const expectedRow = Math.floor(expectedOffset / bpr);
        const after = await waitProbe(
          p,
          (q) => q.binary && q.topByte > 0 && q.firstLine === expectedRow && q.topByte === expectedRow * bpr,
          `uncached top line must resolve from host line lookup (want row ${expectedRow})`,
        );
        console.log(
          `T12a-MEASURE|mode-switch|uncached|targetLine=${targetLine}|wantRow=${expectedRow}|gotRow=${after.firstLine}|topByte=${after.topByte}`,
        );
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('save-switch-success-line-offset', async () => {
      const LINE_BYTES = 64;
      const lineCount = 260;
      const f = makeFile('mode-fix-save-switch.log', fixedLines63(lineCount).join('\n') + '\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, lineCount);
        await sleep(160);
        const topLine = 100;
        const oldTop = topLine * LINE_BYTES;
        p.gotoLine(topLine);
        await waitProbe(
          p,
          (q) => !q.binary && q.firstLine === topLine && q.topByte === oldTop,
          `save-switch initial top line ${topLine}`,
          5000,
        );
        p.enableEditForTest();
        await p.editLineForTest(10, 'short');
        const newTop = oldTop - 58; // old content 63 bytes -> 5 bytes
        await waitProbe(
          p,
          (q) => !q.binary && q.topByte === newTop,
          `lineUpdated must shift cached top-line offset ${oldTop} -> ${newTop}`,
          2500,
        );
        const initialListeners = rawModePanel(p).disposables.length;
        const oldReader = rawModePanel(p).reader;
        const oldIndexer = rawModePanel(p).indexer;
        let promptCalls = 0;
        p.setModeSwitchPromptForTest((_title, _detail, options) => {
          promptCalls++;
          return options[0];
        });
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, true, 'save-switch success same panel');
        assert.equal(promptCalls, 1, 'one dirty confirmation for save-and-switch');
        assert.equal(fs.readFileSync(f, 'utf8').split('\n')[10], 'short', 'save must write the edited line to disk');
        const bpr = p.bytesPerRowForTest();
        const expectedRow = Math.floor(newTop / bpr);
        const expectedRowByte = expectedRow * bpr;
        const after = await waitProbe(
          p,
          (q) => q.binary && q.firstLine === expectedRow && q.topByte === expectedRowByte,
          `save-and-switch must land on the post-save line offset (want row ${expectedRow} at ${expectedRowByte})`,
        );
        const raw = rawModePanel(p);
        assert.equal(raw.disposables.length, initialListeners, 'listener count constant after save-switch');
        assert.equal(oldReader?.isClosed, true, 'old reader released after save-switch');
        assert.equal((oldIndexer as { cancelled?: boolean } | undefined)?.cancelled, true, 'old indexer cancelled after save-switch');
        console.log(
          `T12a-MEASURE|mode-switch|save-switch|oldTop=${oldTop}|newTop=${newTop}|row=${after.firstLine}|topByte=${after.topByte}|bpr=${bpr}`,
        );
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('save-switch-failure-keeps-old-mode', async () => {
      const lineCount = 100;
      const f = makeFile('mode-fix-save-fail.log', fixedLines63(lineCount).join('\n') + '\n');
      const original = fs.readFileSync(f);
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, lineCount);
        await sleep(140);
        p.enableEditForTest();
        await p.editLineForTest(5, 'short-fail');
        const st = fs.statSync(f);
        const bumped = new Date(st.mtimeMs + 7000);
        fs.utimesSync(f, bumped, bumped);
        let promptCalls = 0;
        p.setModeSwitchPromptForTest((_title, _detail, options) => {
          promptCalls++;
          return options[0];
        });
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        await probe.send('clickModeToggle');
        await sleep(500);
        assert.equal(promptCalls, 1, 'dirty save prompt shown once');
        assert.equal(p.disposed, false, 'failed save-and-switch keeps the panel open');
        assert.equal(p.isBinaryMode(), false, 'failed save-and-switch stays in text mode');
        assert.equal(p.resourceStatsForTest().panels, 1, 'failed save-and-switch keeps one registered panel');
        assert.equal(p.getState().dirty, true, 'failed save leaves edits pending');
        assert.deepEqual(fs.readFileSync(f), original, 'failed save must not touch the file');
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('discard-text-edits-same-panel', async () => {
      const LINE_BYTES = 64;
      const lineCount = 100;
      const f = makeFile('mode-fix-discard.log', fixedLines63(lineCount).join('\n') + '\n');
      const original = fs.readFileSync(f);
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, lineCount);
        await sleep(150);
        p.gotoLine(30);
        await waitProbe(p, (q) => !q.binary && q.firstLine === 30, 'discard initial line 30', 4000);
        p.enableEditForTest();
        await p.editLineForTest(5, 'short');
        await waitProbe(p, (q) => !q.binary && q.topByte === 30 * LINE_BYTES - 58, 'discard edit shifts cached offset', 2500);
        let promptCalls = 0;
        p.setModeSwitchPromptForTest((_title, _detail, options) => {
          promptCalls++;
          return options[1]; // discard
        });
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, true, 'discard text->binary same panel');
        assert.equal(promptCalls, 1);
        assert.equal(p.getState().dirty, false, 'discard clears dirty state');
        assert.deepEqual(fs.readFileSync(f), original, 'discard must not write the edited line');
        const bpr = p.bytesPerRowForTest();
        const expectedRow = Math.floor((30 * LINE_BYTES) / bpr);
        await waitProbe(
          p,
          (q) => q.binary && q.firstLine === expectedRow && q.topByte === expectedRow * bpr,
          `discard must use original line offset (want row ${expectedRow})`,
        );
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('dirty-binary-prompt-cancel-affordance-doubleclick', async () => {
      const binDirtyOriginal = Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 37) & 0xff));
      const f = makeFile('mode-fix-dirty-bin.dat', binDirtyOriginal);
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const bp = (await vscode.commands.executeCommand('viewbigfile.openAsBinary', vscode.Uri.file(f))) as
          | PanelBridge
          | undefined;
        assert.ok(bp, 'openAsBinary must return a panel');
        panels.push(bp);
        bp.reveal();
        await bp.getReady();
        await sleep(180);
        bp.enableEditForTest();
        bp.editByteForTest(4, 0x5a);
        assert.equal(bp.getState().dirty, true, 'binary edit marks dirty');

        const promptCalls: {
          title: string;
          detail: string;
          options: string[];
          items: readonly { title: string; isCloseAffordance?: boolean }[] | undefined;
        }[] = [];
        bp.setModeSwitchPromptForTest((title, detail, options, items) => {
          promptCalls.push({
            title,
            detail,
            options: options.slice(),
            items: items ? items.map((it) => ({ ...it })) : undefined,
          });
          return options[2]; // cancel
        });
        const bprobe = attachBinaryProbe(bp);
        probes.push(bprobe);
        await bprobe.send('clickModeToggle');
        await waitUntil(() => promptCalls.length === 1, 'dirty binary mode-switch prompt (cancel branch)');
        await sleep(200);
        assert.equal(promptCalls[0].options.length, 3, 'dirty prompt offers save/discard/cancel');
        assert.ok(promptCalls[0].items && promptCalls[0].items.length === 3, 'dirty prompt passes MessageItem options');
        assert.equal(
          promptCalls[0].items[2].isCloseAffordance,
          true,
          'cancel option must carry isCloseAffordance for default/Enter/ESC',
        );
        assert.notEqual(promptCalls[0].items[0].isCloseAffordance, true, 'save option is not the close affordance');
        assert.notEqual(promptCalls[0].items[1].isCloseAffordance, true, 'discard option is not the close affordance');
        assert.equal(bp.disposed, false, 'cancel keeps panel open');
        assert.equal(bp.isBinaryMode(), true, 'cancel stays in binary mode');
        assert.equal(bp.resourceStatsForTest().panels, 1, 'cancel keeps exactly one registered panel');
        assert.equal(bp.getState().dirty, true, 'cancel keeps pending binary edits');

        // Rapid double click while the confirmation is still pending: one prompt only.
        let resolvePending: ((value: string | undefined) => void) | undefined;
        const pending = new Promise<string | undefined>((resolve) => {
          resolvePending = resolve;
        });
        const slowCalls: string[][] = [];
        bp.setModeSwitchPromptForTest((_title, _detail, options) => {
          slowCalls.push(options.slice());
          return pending;
        });
        await bprobe.send('clickModeToggle');
        await waitUntil(() => slowCalls.length === 1, 'slow dirty prompt opens once');
        await bprobe.send('clickModeToggle');
        await sleep(250);
        assert.equal(slowCalls.length, 1, 'rapid double click must not open a second confirm');
        resolvePending!(slowCalls[0][2]);
        await sleep(180);
        assert.equal(bp.disposed, false, 'cancel after double-click keeps panel open');
        assert.equal(bp.isBinaryMode(), true, 'cancel after double-click stays binary');

        const listenersBefore = rawModePanel(bp).disposables.length;
        const oldReader = rawModePanel(bp).reader;
        bp.setModeSwitchPromptForTest((_title, _detail, options) => options[1]); // discard
        await bprobe.send('clickModeToggle');
        await waitSamePanelMode(bp, false, 'dirty binary discard same panel');
        assert.equal(bp.isBinaryMode(), false, 'discard-and-switch lands on text mode');
        assert.equal(bp.getState().dirty, false, 'discard clears dirty state');
        assert.equal(fs.readFileSync(f)[4], binDirtyOriginal[4], 'discard must not write byte edits');
        assert.equal(oldReader?.isClosed, true, 'discard switch releases old reader');
        assert.equal(rawModePanel(bp).disposables.length, listenersBefore, 'listener count constant on dirty discard');
        assert.equal(bp.resourceStatsForTest().panels, 1, 'registry keeps one panel');
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('dirty-text-prompt-cancel', async () => {
      const f = makeFile('mode-fix-dirty-text.log', fixedLines63(120).join('\n') + '\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const tp = await openPanel(f);
        panels.push(tp);
        tp.reveal();
        await waitScanDone(tp, 120);
        await sleep(150);
        tp.enableEditForTest();
        await tp.editLineForTest(10, 'edited-line-for-mode-switch');
        assert.equal(tp.getState().dirty, true, 'text line edit marks dirty');
        let promptCalls = 0;
        tp.setModeSwitchPromptForTest((_title, _detail, options) => {
          promptCalls++;
          return options[2];
        });
        const probe = attachBinaryProbe(tp);
        probes.push(probe);
        await probe.send('clickModeToggle');
        await waitUntil(() => promptCalls === 1, 'dirty text mode-switch prompt (cancel branch)');
        await sleep(220);
        assert.equal(tp.disposed, false, 'text cancel keeps panel open');
        assert.equal(tp.isBinaryMode(), false, 'text cancel stays in text mode');
        assert.equal(tp.resourceStatsForTest().panels, 1, 'text cancel keeps one registered panel');
        assert.equal(tp.getState().dirty, true, 'text cancel keeps unsaved edit');
        assert.equal(fs.readFileSync(f, 'utf8').split('\n')[10], fixedLines63(120)[10], 'cancel must not write edit');
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('command-entries-same-panel', async () => {
      const f = makeFile('mode-fix-commands.log', fixedLines63(200).join('\n') + '\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, 200);
        await sleep(220);
        const column = p.viewColumnForTest();
        await vscode.commands.executeCommand('viewbigfile.switchToBinary');
        await waitSamePanelMode(p, true, 'command switchToBinary');
        assert.equal(p.isBinaryMode(), true, 'switchToBinary command enters binary in place');
        assert.equal(p.viewColumnForTest(), column);
        p.reveal();
        await sleep(180);
        await vscode.commands.executeCommand('viewbigfile.switchToText');
        await waitSamePanelMode(p, false, 'command switchToText');
        assert.equal(p.isBinaryMode(), false, 'switchToText command enters text in place');
        assert.equal(p.viewColumnForTest(), column);
        p.reveal();
        await sleep(180);
        await vscode.commands.executeCommand('viewbigfile.toggleMode');
        await waitSamePanelMode(p, true, 'command toggleMode');
        assert.equal(p.isBinaryMode(), true, 'toggleMode command flips to binary in place');
        assert.equal(p.disposed, false, 'commands keep the panel object alive');
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        p.reveal();
        await sleep(180);
        await vscode.commands.executeCommand('viewbigfile.toggleMode');
        await waitSamePanelMode(p, false, 'command toggleMode back');
        assert.equal(p.isBinaryMode(), false);
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('non-bigfile-active-ignored', async () => {
      const f = makeFile('mode-fix-ignore-big.log', fixedLines63(120).join('\n') + '\n');
      const other = makeFile('mode-fix-other.txt', 'plain text file\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, 120);
        await sleep(200);
        const doc = await vscode.window.showTextDocument(vscode.Uri.file(other), {
          preview: false,
          viewColumn: vscode.ViewColumn.Beside,
        });
        await sleep(350);
        await vscode.commands.executeCommand('viewbigfile.toggleMode');
        await vscode.commands.executeCommand('viewbigfile.switchToText');
        await vscode.commands.executeCommand('viewbigfile.switchToBinary');
        await sleep(350);
        assert.equal(p.disposed, false, 'non-bigfile active must not dispose panel');
        assert.equal(p.isBinaryMode(), false, 'non-bigfile active must not switch mode');
        assert.equal(p.resourceStatsForTest().panels, 1, 'non-bigfile active keeps one registered panel');
        const html = p.webviewHtmlForTest();
        assert.ok(html.length > 0, 'panel html remains');
        void doc;
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        await sleep(120);
      } finally {
        await cleanupModeCheck([f, other], probes, panels);
      }
    });

    await runCheck('wrap-toggle-spacer-cycle', async () => {
      const lineCount = 400;
      const f = makeFile('mode-fix-wrap-cycle.log', fixedLines63(lineCount).join('\n') + '\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, lineCount);
        await waitProbe(
          p,
          (q) => !q.binary && q.bodyClass.split(/\s+/).includes('fullwrap') && q.rowHeight > 0,
          'wrap-cycle starts in fullwrap (default wrap on)',
          5000,
        );
        // First off: nowrap writes the virtual spacer height.
        p.setWordWrap(false);
        await waitProbe(
          p,
          (q) => {
            const cls = q.bodyClass.split(/\s+/);
            return !q.binary && !cls.includes('fullwrap') && !cls.includes('wrap');
          },
          'wrap-cycle first wrap off',
          5000,
        );
        const off1 = await p.probeTextForTest({ op: 'snapshot' });
        assert.ok(off1.spacerH > 0, `wrap-cycle off#1: spacer height must be >0 (got ${off1.spacerH})`);
        assert.ok(
          off1.scrollHeight > off1.scrollerClientHeight,
          `wrap-cycle off#1: scroll range must exceed viewport (scrollHeight=${off1.scrollHeight}, client=${off1.scrollerClientHeight})`,
        );
        // Back on: natural-flow fullwrap takes over again.
        p.setWordWrap(true);
        await waitProbe(
          p,
          (q) => !q.binary && q.bodyClass.split(/\s+/).includes('fullwrap') && q.rowHeight > 0,
          'wrap-cycle wrap back on',
          5000,
        );
        // Second off: the regression where the stale fullwrap 0px spacer made
        // updateSpacerHeight skip the virtual write.
        p.setWordWrap(false);
        await waitProbe(
          p,
          (q) => {
            const cls = q.bodyClass.split(/\s+/);
            return !q.binary && !cls.includes('fullwrap') && !cls.includes('wrap');
          },
          'wrap-cycle second wrap off',
          5000,
        );
        await sleep(160);
        const off2 = await p.probeTextForTest({ op: 'snapshot' });
        assert.ok(
          off2.spacerH > 0,
          `wrap-cycle off#2: spacer height must be restored after fullwrap -> nowrap (got ${off2.spacerH})`,
        );
        assert.ok(
          off2.scrollHeight > off2.scrollerClientHeight,
          `wrap-cycle off#2: scroll range must cover all lines (scrollHeight=${off2.scrollHeight}, client=${off2.scrollerClientHeight})`,
        );
        // The last line must be reachable by scrolling.
        p.gotoLine(lineCount - 1);
        await waitProbe(
          p,
          (q) => !q.binary && q.firstLine >= 340 && q.scrollTop > 100 * q.rowHeight,
          'wrap-cycle can scroll to the last line after wrap cycles',
          6000,
        );
        console.log(
          `T12a-MEASURE|mode-switch|wrap-cycle|spacerOff1=${off1.spacerH}|spacerOff2=${off2.spacerH}|scrollHeight=${off2.scrollHeight}|client=${off2.scrollerClientHeight}`,
        );
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('replace-busy-rejects-switch', async () => {
      const f = makeFile(
        'mode-fix-replace-busy.log',
        Array.from({ length: 200 }, (_, i) => `needle-line-${i}-needle`).join('\n') + '\n',
      );
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, 200);
        await sleep(160);
        p.enableEditForTest();
        const priv = rawModePrivates(p);
        await priv.runSearch!('needle', false);
        assert.ok(p.getState().hits > 0, 'fixture search must find hits before replace-all');
        const beforeReader = rawModePanel(p).reader;
        const beforeIndexer = rawModePanel(p).indexer;
        const beforeListeners = rawModePanel(p).disposables.length;
        let releaseGate!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        priv.__replaceGateForTest = gate;
        const replacePromise = priv.handleReplaceAll!('X');
        assert.equal(priv.replaceBusy, true, 'replace-all must set replaceBusy synchronously');
        let promptCalls = 0;
        p.setModeSwitchPromptForTest((_t, _d, options) => {
          promptCalls++;
          return options[2]; // cancel (old code may prompt if it ignores replaceBusy)
        });
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        await probe.send('clickModeToggle');
        const deadline = Date.now() + 3000;
        while (
          Date.now() < deadline &&
          !p.isBinaryMode() &&
          typeof priv.__lastModeSwitchRejectionForTest !== 'string'
        ) {
          await sleep(25);
        }
        assert.equal(p.isBinaryMode(), false, 'mode switch must be rejected while replace-all is running');
        assert.equal(promptCalls, 0, 'rejected switch must not ask the dirty prompt');
        assert.match(
          String(priv.__lastModeSwitchRejectionForTest ?? ''),
          /replace|替换/i,
          'rejection must surface the replace-in-progress notice',
        );
        assert.equal(p.disposed, false, 'panel stays open after rejected switch');
        assert.equal(rawModePanel(p).reader, beforeReader, 'reader untouched by rejected switch');
        assert.equal(rawModePanel(p).indexer, beforeIndexer, 'indexer untouched by rejected switch');
        assert.equal(rawModePanel(p).disposables.length, beforeListeners, 'listeners untouched by rejected switch');
        const snap = await p.probeTextForTest({ op: 'snapshot' });
        assert.equal(snap.errors.length, 0, `panel remains usable after rejected switch (${snap.errors.join('; ')})`);
        releaseGate();
        delete priv.__replaceGateForTest;
        await replacePromise;
        assert.equal(p.getState().dirty, true, 'replace-all still applied its edits after the rejected switch');
        p.setModeSwitchPromptForTest((_t, _d, options) => options[1]); // discard
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, true, 'switch allowed once replace-all settles');
        console.log(
          `T12a-MEASURE|mode-switch|replace-busy|rejected=${p.isBinaryMode() === true}|promptCalls=${promptCalls}|notice=${JSON.stringify(priv.__lastModeSwitchRejectionForTest ?? '')}`,
        );
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('error-injection-reports-and-releases-busy', async () => {
      const f = makeFile('mode-fix-error-inject.log', fixedLines63(80).join('\n') + '\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, 80);
        await sleep(160);
        const priv = rawModePrivates(p);
        priv.__modeSwitchFailForTest = () => {
          throw new Error('injected-switch-boom');
        };
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        await probe.send('clickModeToggle');
        const deadline = Date.now() + 3000;
        while (
          Date.now() < deadline &&
          !p.isBinaryMode() &&
          typeof priv.__lastModeSwitchErrorForTest !== 'string'
        ) {
          await sleep(25);
        }
        assert.equal(p.isBinaryMode(), false, 'injected failure must not switch modes');
        assert.match(
          String(priv.__lastModeSwitchErrorForTest ?? ''),
          /injected-switch-boom/,
          'failure must be reported through reportModeSwitchFailure',
        );
        assert.equal(priv.modeSwitchBusy, false, 'modeSwitchBusy must be released after a thrown failure');
        assert.equal(p.disposed, false, 'panel stays open after injected failure');
        const snap = await p.probeTextForTest({ op: 'snapshot' });
        assert.equal(snap.errors.length, 0, `panel remains usable after injected failure (${snap.errors.join('; ')})`);
        delete priv.__modeSwitchFailForTest;
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, true, 'switch works after injected failure');
        assert.equal(p.isBinaryMode(), true, 'busy release allows the next switch');
        console.log(
          `T12a-MEASURE|mode-switch|error-inject|reported=${JSON.stringify(priv.__lastModeSwitchErrorForTest ?? '')}|busy=${priv.modeSwitchBusy}`,
        );
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('initial-offset-consumed-after-init', async () => {
      const f = makeFile('mode-fix-init-offset.log', fixedLines63(80).join('\n') + '\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, 80);
        await sleep(160);
        p.gotoLine(40);
        await waitProbe(p, (q) => !q.binary && q.firstLine === 40, 'init-offset initial line 40', 5000);
        const priv = rawModePrivates(p);
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, true, 'init-offset switch to binary');
        await sleep(150);
        assert.equal(priv.initialByteOffset, undefined, 'initialByteOffset must be cleared after init is sent');
        assert.equal(priv.initialOffsetEstimated, false, 'initialOffsetEstimated must be cleared after init');
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, false, 'init-offset switch back to text');
        await sleep(150);
        assert.equal(priv.initialByteOffset, undefined, 'initialByteOffset cleared on every init');
        assert.equal(priv.initialOffsetEstimated, false, 'initialOffsetEstimated cleared on every init');
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('content-click-keeps-correction', async () => {
      const { file, targetOffset } = ensureLarge();
      const prevWrap = await setGlobalSetting('wordWrap', false);
      await sleep(120);
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const { bp, expected } = await openEstimatedTextOnLarge(file, targetOffset, panels, probes, 'content-click');
        const snap = await bp.probeTextForTest({ op: 'snapshot' });
        assert.ok(snap.rows.length > 0, 'content-click: estimated text view must render rows');
        const afterClick = await bp.probeTextForTest({ op: 'dragAbort', fromLine: snap.rows[0].line });
        assert.equal(afterClick.errors.length, 0, `content click probe errors: ${afterClick.errors.join('; ')}`);
        await waitUntil(() => bp.getState().scanDone, 'content-click scan completion', 20000, 25);
        await sleep(350);
        const final = await waitProbe(
          bp,
          (q) => !q.binary && q.firstLine === expected.line && q.topByte === expected.lineStart,
          `content click must not cancel correction (want line ${expected.line} at ${expected.lineStart})`,
          8000,
        );
        assert.doesNotMatch(final.toolbarText, /estimated|估算/i, 'estimate label clears after correction');
        console.log(
          `T12a-MEASURE|mode-switch|content-click|clickedLine=${snap.rows[0].line}|finalLine=${final.firstLine}|expectedLine=${expected.line}`,
        );
      } finally {
        await cleanupModeCheck([], probes, panels);
        await restoreGlobalSetting('wordWrap', prevWrap);
      }
    });

    await runCheck('hscroll-clamp-not-user-scroll', async () => {
      const LINES = 150;
      const lines: string[] = [];
      for (let i = 0; i < LINES; i++) lines.push(`${String(i).padStart(4, '0')}:${'A'.repeat(1195)}`);
      const f = makeFile('mode-fix-hscroll-clamp.log', lines.join('\n') + '\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, LINES);
        p.setWordWrap(false);
        await waitProbe(
          p,
          (q) => {
            const cls = q.bodyClass.split(/\s+/);
            return !q.binary && !cls.includes('wrap') && !cls.includes('fullwrap') && q.scrollWidth > q.clientWidth + 100;
          },
          'hscroll-clamp: nowrap long-line view overflows horizontally',
          5000,
        );
        await sleep(120);
        const before = await p.probeWebviewForTest(3000, 300);
        assert.ok(before.scrollLeft >= 290, `hscroll-clamp: probe must set scrollLeft≈300 (got ${before.scrollLeft})`);
        const countOf = (s: TextProbeSnapshot): number =>
          (s as TextProbeSnapshot & { userScrollCount?: number }).userScrollCount ?? -1;
        const snapBefore = await p.probeTextForTest({ op: 'snapshot' });
        const beforeCount = countOf(snapBefore);
        assert.ok(beforeCount >= 0, 'hscroll-clamp: snapshot must expose userScrollCount');
        const clamped = await p.probeTextForTest({
          op: 'resetWidth',
        } as unknown as Parameters<PanelBridge['probeTextForTest']>[0]);
        assert.equal(clamped.errors.length, 0, `resetWidth probe errors: ${clamped.errors.join('; ')}`);
        assert.ok(
          clamped.scrollLeft < before.scrollLeft,
          `hscroll-clamp: width reset must clamp scrollLeft (before=${before.scrollLeft}, after=${clamped.scrollLeft})`,
        );
        await sleep(220);
        const snapAfter = await p.probeTextForTest({ op: 'snapshot' });
        const afterCount = countOf(snapAfter);
        assert.equal(
          afterCount,
          beforeCount,
          `hscroll-clamp: programmatic horizontal clamp must not count as a user scroll (before=${beforeCount}, after=${afterCount})`,
        );
        console.log(
          `T12a-MEASURE|mode-switch|hscroll-clamp|beforeLeft=${before.scrollLeft}|afterLeft=${clamped.scrollLeft}|userScrollBefore=${beforeCount}|userScrollAfter=${afterCount}`,
        );
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('end-key-cancels-correction', async () => {
      const { file, targetOffset } = ensureLarge();
      const prevWrap = await setGlobalSetting('wordWrap', false);
      await sleep(120);
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const { bp, expected } = await openEstimatedTextOnLarge(file, targetOffset, panels, probes, 'end-key');
        const keySnap = await bp.probeTextForTest({
          op: 'scrollKey',
          key: 'End',
        } as unknown as Parameters<PanelBridge['probeTextForTest']>[0]);
        assert.equal(keySnap.errors.length, 0, `scrollKey probe errors: ${keySnap.errors.join('; ')}`);
        await waitUntil(() => bp.getState().scanDone, 'end-key scan completion', 20000, 25);
        await sleep(400);
        const final = await bp.probeWebviewForTest(3000);
        assert.ok(
          final.firstLine > 19000,
          `End must keep the view at the bottom instead of being pulled back to line ${expected.line} (got ${final.firstLine})`,
        );
        assert.notEqual(final.firstLine, expected.line, 'post-scan correction must not pull End back');
        assert.doesNotMatch(final.toolbarText, /estimated|估算/i, 'estimate label clears after End interaction');
        console.log(
          `T12a-MEASURE|mode-switch|end-key|expectedLine=${expected.line}|finalLine=${final.firstLine}|scrollTop=${final.scrollTop}`,
        );
      } finally {
        await cleanupModeCheck([], probes, panels);
        await restoreGlobalSetting('wordWrap', prevWrap);
      }
    });

    await runCheck('lineoffset-estimated-label', async () => {
      const { file } = ensureLarge();
      const prevWrap = await setGlobalSetting('wordWrap', false);
      await sleep(120);
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(file);
        panels.push(p);
        p.reveal();
        // Deterministic scan pacing (T12b P1-15, no machine-speed race): pause
        // the TEXT scan by delaying every read chunk. The scan then cannot
        // finish before we flip the flag, so "still unscanned" holds no matter
        // how fast the machine is.
        const textReader = rawModePanel(p).reader as unknown as
          | { read: (o: number, l: number) => Promise<Buffer>; __scanPausedWrap?: boolean }
          | undefined;
        let scanPaused = false;
        if (textReader && typeof textReader.read === 'function' && !textReader.__scanPausedWrap) {
          textReader.__scanPausedWrap = true;
          const origRead = textReader.read.bind(textReader);
          textReader.read = async (o: number, l: number): Promise<Buffer> => {
            const b = await origRead(o, l);
            if (scanPaused) await sleep(20);
            return b;
          };
        }
        scanPaused = true;
        try {
          // Rows live before the switch (probe-polled, not a fixed sleep).
          await waitProbe(p, (q) => !q.binary && q.firstLine >= 0, 'lineoffset-estimated text rows live', 8000);
          const idxBefore = rawModePanel(p).indexer as
            | { scanDone?: boolean; completedLines?: number }
            | undefined;
          assert.ok(!p.getState().scanDone && idxBefore?.scanDone !== true, 'lineoffset-estimated: scan must still be running before switch');
          const targetLine = 150000;
          const snap = await p.probeTextForTest({ op: 'snapshot' });
          assert.ok(snap.rows.length > 0, 'lineoffset-estimated: text view must render rows before switch');
          assert.ok(snap.totalLines > targetLine, `lineoffset-estimated: scan must still report enough lines (${snap.totalLines})`);
          assert.ok(
            (idxBefore?.completedLines ?? 0) < targetLine,
            `lineoffset-estimated: target line must still be unscanned (${idxBefore?.completedLines ?? 0})`,
          );
          const scrollTop = lineToScroll(targetLine, snap.totalLines, snap.spacerH, snap.rowH, snap.scrollerClientHeight);
          assert.ok(scrollTop > 0, 'lineoffset-estimated: target line must map to positive scrollTop');
          await p.probeTextForTest({ op: 'setScroll', scrollTop, scrollLeft: 0, render: false });
          const probe = attachBinaryProbe(p);
          probes.push(probe);
          await probe.send('clickModeToggle');
          await waitSamePanelMode(p, true, 'lineoffset-estimated switch', 12000);
          const bin = await waitProbe(
            p,
            (q) => q.binary && q.firstLine > 0,
            'lineoffset-estimated binary landing',
            6000,
          );
          assert.match(
            bin.toolbarText,
            /estimated|估算/i,
            `estimated lineOffset reply must label the target position (got "${bin.toolbarText}")`,
          );
          console.log(
            `T12a-MEASURE|mode-switch|lineoffset-estimated|targetLine=${targetLine}|row=${bin.firstLine}|topByte=${bin.topByte}|scanDoneBeforeSwitch=false|completedBefore=${idxBefore?.completedLines ?? 0}`,
          );
        } finally {
          scanPaused = false; // let the abandoned scan finish before cleanup
          try {
            await waitUntil(() => p.getState().scanDone, 'lineoffset-estimated paused scan drain', 30000, 50);
          } catch {
            /* the panel teardown cancels the scan anyway; never mask the checks above */
          }
        }
      } finally {
        await cleanupModeCheck([], probes, panels);
        await restoreGlobalSetting('wordWrap', prevWrap);
      }
    });

    await runCheck('save-switch-line-start-fallback', async () => {
      const LINE_BYTES = 64;
      const lineCount = 260;
      const f = makeFile('mode-fix-save-fallback.log', fixedLines63(lineCount).join('\n') + '\n');
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      try {
        const p = await openPanel(f);
        panels.push(p);
        p.reveal();
        await waitScanDone(p, lineCount);
        await sleep(160);
        const topLine = 100;
        const oldTop = topLine * LINE_BYTES;
        p.gotoLine(topLine);
        await waitProbe(
          p,
          (q) => !q.binary && q.firstLine === topLine && q.topByte === oldTop,
          `save-fallback initial top line ${topLine}`,
          5000,
        );
        p.enableEditForTest();
        const priv = rawModePrivates(p);
        const origPost = priv.post!.bind(p);
        priv.post = (msg: unknown) => {
          const t = (msg as { type?: string } | null)?.type;
          if (t === 'lineUpdated') return; // keep the webview's top offset pre-save
          origPost(msg);
        };
        await p.editLineForTest(10, 'short');
        priv.post = origPost;
        await sleep(120);
        // Force the pre-save line-start lookup to fail.
        const oldIndexer = rawModePanel(p).indexer as unknown as {
          lineOffsetInfo: () => Promise<never>;
          lineOffsetAt: () => Promise<never>;
          offsetOfLine: () => never;
        };
        oldIndexer.lineOffsetInfo = async () => {
          throw new Error('injected-line-offset');
        };
        oldIndexer.lineOffsetAt = async () => {
          throw new Error('injected-line-offset');
        };
        oldIndexer.offsetOfLine = () => {
          throw new Error('injected-line-offset');
        };
        let promptCalls = 0;
        p.setModeSwitchPromptForTest((_t, _d, options) => {
          promptCalls++;
          return options[0]; // save and switch
        });
        const probe = attachBinaryProbe(p);
        probes.push(probe);
        await probe.send('clickModeToggle');
        await waitSamePanelMode(p, true, 'save-switch fallback same panel', 5000);
        assert.equal(promptCalls, 1, 'save-and-switch prompts once');
        const newTop = oldTop - 58;
        const bpr = p.bytesPerRowForTest();
        const expectedRow = Math.floor(newTop / bpr);
        const expectedRowByte = expectedRow * bpr;
        const after = await waitProbe(
          p,
          (q) => q.binary && q.firstLine === expectedRow && q.topByte === expectedRowByte,
          `save-switch fallback must convert the pre-save offset by patch deltas (want row ${expectedRow} at ${expectedRowByte})`,
          6000,
        );
        console.log(
          `T12a-MEASURE|mode-switch|save-switch-fallback|oldTop=${oldTop}|newTop=${newTop}|row=${after.firstLine}|topByte=${after.topByte}|bpr=${bpr}`,
        );
      } finally {
        await cleanupModeCheck([f], probes, panels);
      }
    });

    await runCheck('estimate-locate-and-correction', async () => {
      const { file, targetOffset, targetLine } = ensureLarge();
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      // Nowrap keeps the 4.9M-line target out of the wrap-tracked prefix;
      // the estimate/correction path is independent of wrapping.
      const prevWrap = await setGlobalSetting('wordWrap', false);
      await sleep(120);
      try {
        const bp = (await vscode.commands.executeCommand('viewbigfile.openAsBinary', vscode.Uri.file(file))) as
          | PanelBridge
          | undefined;
        assert.ok(bp, 'large binary panel must open');
        panels.push(bp);
        bp.reveal();
        await bp.getReady();
        await sleep(150);
        const bpr = bp.bytesPerRowForTest();
        bp.gotoOffsetForTest(targetOffset);
        const afterGoto = await waitProbe(
          bp,
          (q) => q.binary && q.topByte >= 0 && Math.abs(q.topByte - targetOffset) <= bpr * 64,
          `large binary goto near ${targetOffset}`,
          8000,
        );
        const binaryOffset = afterGoto.topByte;
        const expected = fixtureLineAtOffset(binaryOffset);
        const probe = attachBinaryProbe(bp);
        probes.push(probe);
        await probe.send('clickModeToggle');
        await waitSamePanelMode(bp, false, 'large binary->text same panel', 12000);
        // The text panel must show an estimated location + label BEFORE the scan completes.
        const deadline = Date.now() + 2500;
        let estProbe: WebviewProbeResult | undefined;
        let estStateScanDone = true;
        while (Date.now() < deadline) {
          const st = bp.getState();
          let q: WebviewProbeResult | undefined;
          try {
            q = await bp.probeWebviewForTest(500);
          } catch {
            q = undefined;
          }
          if (q && !q.binary && q.firstLine > 1000 && /estimated|估算/i.test(q.toolbarText)) {
            estProbe = q;
            estStateScanDone = st.scanDone;
            break;
          }
          if (st.scanDone) break;
          await sleep(5);
        }
        assert.ok(
          estProbe,
          `text view must position at an estimated line with an "indexing/estimated" label before scanDone (scanDone=${bp.getState().scanDone})`,
        );
        assert.equal(estStateScanDone, false, 'estimate must be observed while the background scan is still running');
        assert.notEqual(estProbe.firstLine, targetLine, `estimated line must be an estimate (exact=${targetLine}, got=${estProbe.firstLine})`);
        await waitUntil(() => bp.getState().scanDone, 'large text scan completion', 20000, 25);
        const final = await waitProbe(
          bp,
          (q) => !q.binary && q.firstLine === expected.line && q.topByte === expected.lineStart,
          `exact correction to line ${expected.line} at ${expected.lineStart} (from binary offset ${binaryOffset})`,
          8000,
        );
        assert.doesNotMatch(final.toolbarText, /estimated|估算/i, 'estimate label clears after correction');
        console.log(
          `T12a-MEASURE|mode-switch|estimate|binaryOffset=${binaryOffset}|estLine=${estProbe.firstLine}|exactLine=${expected.line}|lineStart=${expected.lineStart}|bpr=${bpr}|scanDoneAtEstimate=${estStateScanDone}`,
        );
      } finally {
        await cleanupModeCheck([], probes, panels);
        await restoreGlobalSetting('wordWrap', prevWrap);
      }
    });

    await runCheck('user-scroll-invalidates-correction', async () => {
      const { file, targetOffset } = ensureLarge();
      const panels: PanelBridge[] = [];
      const probes: BinaryProbeHost[] = [];
      const prevWrap = await setGlobalSetting('wordWrap', false);
      await sleep(120);
      try {
        const bp = (await vscode.commands.executeCommand('viewbigfile.openAsBinary', vscode.Uri.file(file))) as
          | PanelBridge
          | undefined;
        assert.ok(bp, 'large binary panel must open');
        panels.push(bp);
        bp.reveal();
        await bp.getReady();
        await sleep(150);
        const bpr = bp.bytesPerRowForTest();
        bp.gotoOffsetForTest(targetOffset);
        const afterGoto = await waitProbe(
          bp,
          (q) => q.binary && q.topByte >= 0 && Math.abs(q.topByte - targetOffset) <= bpr * 64,
          `large binary goto for scroll near ${targetOffset}`,
          8000,
        );
        const expected = fixtureLineAtOffset(afterGoto.topByte);
        const probe = attachBinaryProbe(bp);
        probes.push(probe);
        await probe.send('clickModeToggle');
        await waitSamePanelMode(bp, false, 'user-scroll switch to text', 12000);
        const deadline = Date.now() + 2500;
        let estimated = false;
        while (Date.now() < deadline) {
          const st = bp.getState();
          let q: WebviewProbeResult | undefined;
          try {
            q = await bp.probeWebviewForTest(500);
          } catch {
            q = undefined;
          }
          if (q && !q.binary && q.firstLine > 1000 && /estimated|估算/i.test(q.toolbarText)) {
            estimated = true;
            break;
          }
          if (st.scanDone) break;
          await sleep(5);
        }
        assert.ok(estimated, 'estimated locate must be visible before the user scrolls');
        // Immediately drag the scrollbar to the top: the raw scrollTop move plus
        // scroll event must invalidate the pending post-scan correction.
        await probeUserScroll(bp, 0);
        await sleep(40);
        await waitUntil(() => bp.getState().scanDone, 'large scan completion after user scroll', 20000, 25);
        await sleep(350);
        const final = await bp.probeWebviewForTest(3000);
        assert.ok(final.firstLine <= 2, `post-scan correction must not pull the view back (got firstLine=${final.firstLine})`);
        assert.ok(final.scrollTop <= 5, `user scroll position must stay at the top (got scrollTop=${final.scrollTop})`);
        console.log(
          `T12a-MEASURE|mode-switch|user-scroll|binaryOffset=${afterGoto.topByte}|wouldBeLine=${expected.line}|finalLine=${final.firstLine}|finalScrollTop=${final.scrollTop}`,
        );
      } finally {
        await cleanupModeCheck([], probes, panels);
        await restoreGlobalSetting('wordWrap', prevWrap);
      }
    });
  } finally {
    if (largeFixture) {
      try {
        rm(largeFixture.file);
      } catch (e) {
        console.log(`mode-switch large fixture cleanup warning: ${String(e)}`);
      }
    }
    await restoreGlobalSetting('saveBackup', prevSaveBackup);
  }

  if (failures.length > 0) {
    throw new Error(`mode-switch fix checks failed (${failures.length}): ${failures.slice(0, 30).join(' ; ')}`);
  }
  console.log('mode-switch-fix PASS: same-panel switch, offsets, render paths, prompts, commands, estimate and interaction');
}

// ---- T12b: ISO class load/select + full-line checks ----

/** User ruling 2026-12-18: 16.7ms = one 60Hz frame (1000/60) is the hard
 * frame-interval p95 pass line; render p95 <= 8ms (one 120Hz frame) is only a
 * printed engineering reference budget (reference; 8ms budget met|unmet). */
const FRAME_INTERVAL_P95_BUDGET_MS = 16.7;
/** User ruling pass line for paint-frame work: p95 frame work <= 16 ms. */
const FRAME_WORK_P95_BUDGET_MS = 16;
/** N3 user-perceptibility line: no single frame interval above 50 ms. */
const FRAME_INTERVAL_MAX_JANK_MS = 50;
const RENDER_REF_BUDGET_MS = 8;
/** D2: bounded slice-coverage feed waits are reported separately from active
 * frame intervals and get their own hard ceilings (waitMs suggested <=100). */
const T12B_WAIT_FRAMES_MAX = 30;
const T12B_WAIT_MS_MAX = 100;

/** Latest toast node text only (stale earlier toasts must not satisfy checks). */
function latestToastText(state: Record<string, unknown>): string {
  const nodes = Array.isArray(state?.nodes) ? (state.nodes as { text?: unknown }[]) : [];
  return nodes.length > 0 ? String(nodes[nodes.length - 1]?.text ?? '') : '';
}

interface T12bServeEvent {
  kind: string;
  firstLine?: number;
  count?: number;
  offset?: number;
  startedAt: number;
  doneAt: number;
  bytes: number;
  file: string;
}

const t12bServeEvents: T12bServeEvent[] = [];

function samePath(a: string, b: string): boolean {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

interface T12bReaderLike {
  __t12bWrapped?: boolean;
  __t12bBytes?: number;
  read: (o: number, l: number) => Promise<Buffer>;
  readDirect: (o: number, l: number) => Promise<Buffer>;
}

interface T12bPanelLike {
  reader?: T12bReaderLike;
  uri?: { fsPath?: string };
  serveLines?: (...args: unknown[]) => Promise<unknown>;
  serveLinesAtOffset?: (...args: unknown[]) => Promise<unknown>;
  serveLineSlice?: (...args: unknown[]) => Promise<unknown>;
  indexer?: { getLineSlice?: (...args: unknown[]) => Promise<unknown> };
  post?: (m: unknown) => void;
}

async function waitScanCompletely(p: PanelBridge, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = p.getState();
    if (st.scanDone && st.totalLines > 0) return st.totalLines;
    await sleep(25);
  }
  const st = p.getState();
  throw new Error(`scan did not finish in ${timeoutMs}ms (scanDone=${st.scanDone}, totalLines=${st.totalLines})`);
}

// ---- T12b runtime fixtures + user-visible paint/frame probes (P0-12..15) ----
interface T12bControl {
  failLines: number;
  failLinesAtOffset: number;
  failSlice: number;
  sliceDelayMs: number;
  sliceDelayOnce: boolean;
  calls: { lines: number; linesAtOffset: number; slice: number };
  trace: string[];
}

interface T12bFixtures {
  dir: string;
  iso: string;
  isoLines: number;
  isoCycleBytes: number;
  utf16: string;
  utf16Lines: number;
  /** Common-char UTF-16LE fixture (D4): same shape, high-frequency CJK + ASCII. */
  utf16c: string;
  /** Random 16-bit code units saved as UTF-16LE (D6-h): binary decoded as UTF-16. */
  utf16r: string;
  full1m: string;
  full1mLen: number;
  full1mNeedle: string;
  full1mNeedlePos: number;
  full16m: string;
  full16mLen: number;
  sliced: string;
  slicedLines: number;
  slicedLineLen: number;
  wrap: string;
  wrapLineLen: number;
  syntax: string;
  utf8: string;
  utf8Chars: number;
  utf8Tail: string;
  warm: string;
  /** Single 30MB line, no terminator: totalLines === 1 (T12b P0-3). Sized to
   * stay under the 8M px wrap spacer cap in the test-host viewport — the
   * review's 60MB shape crosses it (compressed regime) where bottom-of-file
   * assertions are the documented limitation (P1-13), not a P0-3 failure. */
  soloBig: string;
  soloBigLen: number;
  /** 19 short lines + one 30MB last line, no trailing terminator (T12b P0-3). */
  lastBig: string;
  lastBigLen: number;
  lastBigLines: number;
}

const T12B_ISO_LONG_LENS = [64 * 1024, 128 * 1024, 256 * 1024, 512 * 1024, 768 * 1024, 1024 * 1024];

function t12bPattern(len: number, seed: number): Buffer {
  const b = Buffer.allocUnsafe(len);
  let s = seed >>> 0;
  for (let i = 0; i < len; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    b[i] = 0x61 + ((s >>> 24) % 26); // a-z only: no CR/LF, single-byte cp1252
  }
  if (len > 0) b[0] = 0xe9; // invalid UTF-8 lead -> auto detection picks windows-1252
  return b;
}

function t12bWriteFile(file: string, chunks: Buffer[]): void {
  const fd = fs.openSync(file, 'w');
  try {
    for (const c of chunks) fs.writeSync(fd, c);
  } finally {
    fs.closeSync(fd);
  }
}

function t12bFullLineFile(file: string, contentLen: number, seed: number, needlePos?: number): { needle: string } {
  const content = t12bPattern(contentLen, seed);
  let needle = '';
  if (needlePos !== undefined) {
    needle = `ZZNEEDLE${seed.toString(16).toUpperCase()}`;
    content.write(needle, needlePos, 'latin1');
  }
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeSync(fd, content);
    fs.writeSync(fd, '\n');
    for (let i = 0; i < 40; i++) fs.writeSync(fd, `short-${i}-${'q'.repeat(20)}\n`);
  } finally {
    fs.closeSync(fd);
  }
  return { needle };
}

/** Directory the fixture maker is currently writing (cleanup on failure). */
let t12bFixtureDir: string | undefined;

function t12bMkFixtures(): T12bFixtures {
  try {
    return t12bMkFixturesInner();
  } catch (e) {
    // A half-written fixture set is useless: remove it so a failed run does
    // not leave GBs behind (T12b P1-15).
    if (t12bFixtureDir) {
      try {
        fs.rmSync(t12bFixtureDir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup; the original error matters more */
      }
    }
    throw e;
  } finally {
    t12bFixtureDir = undefined;
  }
}

function t12bMkFixturesInner(): T12bFixtures {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewbigfile-t12b-'));
  t12bFixtureDir = dir;
  // 1. ~2GB cp1252 ISO-class file: long lines 64K..1M + 4 short lines per cycle.
  const iso = path.join(dir, 'iso2g.iso');
  const isoParts: Buffer[] = [];
  const maxPat = t12bPattern(1024 * 1024, 0x51f15e);
  for (const len of T12B_ISO_LONG_LENS) {
    const line = Buffer.from(maxPat.subarray(0, len));
    line[0] = 0xe9;
    isoParts.push(line, Buffer.from('\n'));
  }
  for (let i = 0; i < 4; i++) isoParts.push(Buffer.from(`short-iso-${i}\n`, 'latin1'));
  const isoCycle = Buffer.concat(isoParts);
  const ISO_CYCLES = 760; // 7600 lines, ~2.14 GB
  {
    const fd = fs.openSync(iso, 'w');
    try {
      for (let c = 0; c < ISO_CYCLES; c++) fs.writeSync(fd, isoCycle);
    } finally {
      fs.closeSync(fd);
    }
  }
  // 2. 512MB UTF-16LE (BOM) wide-char file: 1024 lines x 256K wide chars.
  const utf16 = path.join(dir, 'utf16-512.txt');
  const u16Units = 262144;
  const u16Line = Buffer.alloc(u16Units * 2);
  for (let i = 0; i < u16Units - 1; i++) {
    u16Line.writeUInt16LE(0x4e00 + ((i * 131 + 0x2a) % 0x5000), i * 2);
  }
  u16Line.writeUInt16LE(0x000a, (u16Units - 1) * 2);
  {
    const fd = fs.openSync(utf16, 'w');
    try {
      fs.writeSync(fd, Buffer.from([0xff, 0xfe]));
      for (let i = 0; i < 1024; i++) fs.writeSync(fd, u16Line);
    } finally {
      fs.closeSync(fd);
    }
  }
  const utf16c = path.join(dir, 'utf16c-512.txt');
  const utf16r = path.join(dir, 'utf16r-512.txt');
  {
    // D4: high-frequency CJK (U+4E00..U+9FA5) + ASCII keeps the same 1024×256K
    // shape but reuses common glyphs. D6-h: random 16-bit code units (newline
    // units mapped away so the 1024-line shape holds) model binary decoded as UTF-16.
    const commonCjk =
      '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处理府研';
    const commonUnit = commonCjk + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 .,;:!?';
    let commonStr = '';
    while (commonStr.length < u16Units - 1) commonStr += commonUnit;
    commonStr = commonStr.slice(0, u16Units - 1);
    const commonLine = Buffer.concat([Buffer.from(commonStr, 'utf16le'), Buffer.from([0x0a, 0x00])]);
    const randLine = Buffer.alloc(u16Units * 2);
    let rs = 0x9e3779b9 >>> 0;
    for (let i = 0; i < u16Units - 1; i++) {
      rs = (Math.imul(rs, 1664525) + 1013904223) >>> 0;
      let v = (rs >>> 16) & 0xffff;
      if (v === 0x000a || v === 0x000d) v = 0x4e00;
      randLine.writeUInt16LE(v, i * 2);
    }
    randLine.writeUInt16LE(0x000a, (u16Units - 1) * 2);
    for (const [file, line] of [
      [utf16c, commonLine],
      [utf16r, randLine],
    ] as const) {
      const fd = fs.openSync(file, 'w');
      try {
        fs.writeSync(fd, Buffer.from([0xff, 0xfe]));
        for (let i = 0; i < 1024; i++) fs.writeSync(fd, line);
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  // 3. Single huge line 1MB / 16MB + 40 short lines.
  const full1m = path.join(dir, 'full-1m.bin');
  const full1mNeedlePos = 700000;
  const full1mInfo = t12bFullLineFile(full1m, 1024 * 1024, 0x1a2b, full1mNeedlePos);
  const full16m = path.join(dir, 'full-16m.bin');
  t12bFullLineFile(full16m, 16 * 1024 * 1024, 0x2b3c);
  // 4. 30 sliced lines (>32KB each) for selection/copy/rebuild checks.
  const sliced = path.join(dir, 'iso-select-sliced.iso');
  const slicedLineLen = 40 * 1024;
  const slicedLine = t12bPattern(slicedLineLen, 0x3c4d);
  const slicedLineCount = 30;
  {
    const fd = fs.openSync(sliced, 'w');
    try {
      for (let i = 0; i < slicedLineCount; i++) {
        fs.writeSync(fd, slicedLine);
        fs.writeSync(fd, '\n');
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  // 5. 400KB single line for fixed wrapLines tail reachability.
  const wrap = path.join(dir, 'wrap-fixed.txt');
  const wrapLineLen = 400 * 1024;
  {
    const line = t12bPattern(wrapLineLen, 0x4d5e);
    const fd = fs.openSync(wrap, 'w');
    try {
      fs.writeSync(fd, line);
      fs.writeSync(fd, '\n');
      for (let i = 0; i < 40; i++) fs.writeSync(fd, `short-wrap-${i}\n`);
    } finally {
      fs.closeSync(fd);
    }
  }
  // 6. JS-like huge line for sliced-row syntax highlighting.
  const syntax = path.join(dir, 'syntax-1m.js');
  {
    const longLine = Buffer.from('const x = 123; '.repeat(30000), 'utf8');
    t12bWriteFile(syntax, [
      longLine,
      Buffer.from('\n'),
      ...Array.from({ length: 20 }, (_, i) => Buffer.from(`let y = ${i};\n`)),
    ]);
  }
  // 7. UTF-8 mixed CJK/ASCII long line (200K chars, >256KB file total).
  const utf8 = path.join(dir, 'utf8-mixed.txt');
  const unit = '中文测试数据ABCxyz123你好世界，。';
  const utf8Chars = 200000;
  const utf8Text = unit.repeat(Math.ceil(utf8Chars / unit.length)).slice(0, utf8Chars);
  const utf8Tail = utf8Text.slice(-64);
  {
    const fd = fs.openSync(utf8, 'w');
    try {
      fs.writeSync(fd, Buffer.from(utf8Text, 'utf8'));
      fs.writeSync(fd, '\n');
      for (let i = 0; i < 20; i++) fs.writeSync(fd, `short-utf8-${i}\n`);
    } finally {
      fs.closeSync(fd);
    }
  }
  const warm = path.join(dir, 'warm.txt');
  fs.writeFileSync(warm, Array.from({ length: 80 }, (_, i) => `warm-${i}-${'x'.repeat(80)}\n`).join(''));
  // 8. Tail-anchor keep fixtures (T12b P0-3): one 30MB line alone (no
  // terminator → totalLines === 1) and the same line as the LAST of 20 lines.
  // 30MB keeps the wrapped height under the 8M px wrap spacer cap in the
  // test-host viewport (~6.3M px at ~90 chars/line, hard-asserted in the
  // tail-anchor check), so the bottom-of-file assertions run in the native
  // regime as P1-13 requires; the review's 60MB shape would cross the cap
  // (compressed regime = documented limitation).
  const soloBig = path.join(dir, 'solo-30m.bin');
  const lastBig = path.join(dir, 'last-long-30m.bin');
  const big30 = t12bPattern(30 * 1024 * 1024, 0x5e6f);
  {
    t12bWriteFile(soloBig, [big30]);
    const head: Buffer[] = [];
    for (let i = 0; i < 19; i++) head.push(Buffer.from(`short-tail-${i}-${'q'.repeat(40)}\n`, 'latin1'));
    head.push(big30);
    t12bWriteFile(lastBig, head);
  }
  // 19 head lines: prefixes are 13 chars for i=0..9 ('short-tail-0-') and 14
  // chars for i=10..18 ('short-tail-10-') — 10*54 + 9*55 = 1035 bytes.
  const headBytes = 10 * ('short-tail-0-'.length + 40 + 1) + 9 * ('short-tail-10-'.length + 40 + 1);
  return {
    dir,
    warm,
    iso,
    isoLines: ISO_CYCLES * 10,
    isoCycleBytes: isoCycle.length,
    utf16,
    utf16Lines: 1024,
    utf16c,
    utf16r,
    full1m,
    full1mLen: 1024 * 1024,
    full1mNeedle: full1mInfo.needle,
    full1mNeedlePos,
    full16m,
    full16mLen: 16 * 1024 * 1024,
    sliced,
    slicedLines: slicedLineCount,
    slicedLineLen,
    wrap,
    wrapLineLen,
    syntax,
    utf8,
    utf8Chars,
    utf8Tail,
    soloBig,
    soloBigLen: big30.length,
    lastBig,
    lastBigLen: headBytes + big30.length,
    lastBigLines: 20,
  };
}

function t12bExpectedFileRange(file: string, offset: number, len: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(len);
    const n = fs.readSync(fd, b, 0, len, offset);
    return new TextDecoder('windows-1252').decode(b.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
}

function patchT12bPanel(panel: unknown): { undo: () => void; ctl: T12bControl } {
  const self = panel as T12bPanelLike | undefined;
  const ctl: T12bControl = {
    failLines: 0,
    failLinesAtOffset: 0,
    failSlice: 0,
    sliceDelayMs: 0,
    sliceDelayOnce: false,
    calls: { lines: 0, linesAtOffset: 0, slice: 0 },
    trace: [],
  };
  const origPost = self?.post;
  if (self && typeof origPost === 'function') {
    const boundPost = origPost;
    self.post = function (this: T12bPanelLike, m: unknown): void {
      const t = (m as { type?: string } | null)?.type;
      if (t === 'init' || t === 'lines' || t === 'reload') {
        ctl.trace.push(`post:${t}@${Date.now()}`);
        if (ctl.trace.length > 40) ctl.trace.shift();
      }
      boundPost.call(this, m);
    };
  }
  if (!self || typeof self.serveLines !== 'function' || typeof self.serveLinesAtOffset !== 'function') {
    return { undo: () => undefined, ctl };
  }
  const reader = self.reader;
  if (reader && !reader.__t12bWrapped) {
    reader.__t12bWrapped = true;
    reader.__t12bBytes = 0;
    const rd = reader.read.bind(reader);
    reader.read = async (o: number, l: number): Promise<Buffer> => {
      const b = await rd(o, l);
      reader.__t12bBytes = (reader.__t12bBytes ?? 0) + b.length;
      return b;
    };
    const rdd = reader.readDirect.bind(reader);
    reader.readDirect = async (o: number, l: number): Promise<Buffer> => {
      const b = await rdd(o, l);
      reader.__t12bBytes = (reader.__t12bBytes ?? 0) + b.length;
      return b;
    };
  }
  const origServe = self.serveLines;
  const origAt = self.serveLinesAtOffset;
  const origSlice = self.serveLineSlice;
  const wrap = (kind: 'lines' | 'linesAtOffset' | 'slice', orig: (...args: unknown[]) => Promise<unknown>) =>
    async function (this: T12bPanelLike, ...args: unknown[]): Promise<unknown> {
      ctl.calls[kind === 'lines' ? 'lines' : kind === 'linesAtOffset' ? 'linesAtOffset' : 'slice']++;
      if (kind === 'lines' && ctl.failLines > 0) {
        ctl.failLines--;
        throw new Error('injected-lines-failure');
      }
      if (kind === 'linesAtOffset' && ctl.failLinesAtOffset > 0) {
        ctl.failLinesAtOffset--;
        throw new Error('injected-linesAtOffset-failure');
      }
      if (kind === 'slice' && ctl.sliceDelayMs > 0) {
        const d = ctl.sliceDelayMs;
        if (ctl.sliceDelayOnce) ctl.sliceDelayMs = 0;
        await sleep(d);
      }
      const r = this.reader;
      const before = r?.__t12bBytes ?? 0;
      const ev: T12bServeEvent = {
        kind,
        count: (kind === 'slice' ? args[3] : args[1]) as number,
        startedAt: Date.now(),
        doneAt: 0,
        bytes: 0,
        file: this.uri?.fsPath ?? '',
        ...(kind === 'slice'
          ? { offset: args[2] as number, firstLine: args[1] as number }
          : kind === 'lines'
            ? { firstLine: args[0] as number }
            : { offset: args[0] as number }),
      };
      t12bServeEvents.push(ev);
      try {
        const out = await orig.apply(this, args);
        ev.doneAt = Date.now();
        ev.bytes = (r?.__t12bBytes ?? 0) - before;
        return out;
      } catch (e) {
        ev.doneAt = Date.now();
        ev.bytes = (r?.__t12bBytes ?? 0) - before;
        throw e;
      }
    };
  self.serveLines = wrap('lines', origServe);
  self.serveLinesAtOffset = wrap('linesAtOffset', origAt);
  if (typeof origSlice === 'function') self.serveLineSlice = wrap('slice', origSlice);
  const idx = self.indexer;
  const origGetSlice = idx?.getLineSlice;
  if (idx && typeof origGetSlice === 'function') {
    const bound = origGetSlice.bind(idx);
    idx.getLineSlice = async (...args: unknown[]): Promise<unknown> => {
      if (ctl.failSlice > 0) {
        ctl.failSlice--;
        throw new Error('injected-line-slice-failure');
      }
      return bound(...args);
    };
  }
  return {
    undo: () => {
      self.serveLines = origServe;
      self.serveLinesAtOffset = origAt;
      if (origSlice) self.serveLineSlice = origSlice;
      if (idx && origGetSlice) idx.getLineSlice = origGetSlice;
      if (origPost) self.post = origPost;
    },
    ctl,
  };
}

async function openT12bPanel(
  file: string,
  init?: (ctl: T12bControl) => void,
): Promise<{
  p: PanelBridge;
  probe: BinaryProbeHost;
  ctl: T12bControl;
  undo: () => void;
  timing: { cmdMs: number; readyMs: number; totalMs: number };
}> {
  const t0 = Date.now();
  const raw = await vscode.commands.executeCommand('viewbigfile.openFile', vscode.Uri.file(file));
  assert.ok(raw, 'openFile must return the panel instance (test bridge)');
  const cmdMs = Date.now() - t0;
  const { undo, ctl } = patchT12bPanel(raw);
  if (init) init(ctl);
  const p = raw as PanelBridge;
  p.reveal();
  await p.getReady();
  const readyMs = Date.now() - t0;
  const probe = attachBinaryProbe(p);
  return { p, probe, ctl, undo, timing: { cmdMs, readyMs, totalMs: Date.now() - t0 } };
}

async function closeT12b(h: { p: PanelBridge; probe: BinaryProbeHost; undo: () => void }): Promise<void> {
  try {
    h.probe.dispose();
  } catch {
    /* ignore */
  }
  try {
    h.undo();
  } catch {
    /* ignore */
  }
  try {
    h.p.dispose();
  } catch {
    /* ignore */
  }
  await sleep(200);
}

interface T12bFixturesHandle {
  fx: T12bFixtures;
  cleanup: () => Promise<void>;
}

function makeT12bFixturesHandle(): T12bFixturesHandle {
  const fx = t12bMkFixtures();
  return {
    fx,
    cleanup: async () => {
      BigFileViewerPanel.disposeAll();
      await sleep(150);
      try {
        fs.rmSync(fx.dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
      } catch (e) {
        console.log(`T12b cleanup warning: ${String(e)}`);
      }
    },
  };
}

async function t12bWaitFirstPaint(
  probe: BinaryProbeHost,
  tOpen: number,
  waitParams: Record<string, unknown> = {},
): Promise<{ wp: Record<string, any>; tl: Record<string, any>; wallMs: number }> {
  const wp = (await probe.send('waitPainted', {
    timeoutMs: 8000,
    minCoveragePct: 95,
    ...waitParams,
  })) as Record<string, any>;
  let tl = (await probe.send('paintTimeline')) as Record<string, any>;
  const deadline = Date.now() + 1500;
  while (!(Number(tl.firstFillEpoch) > 0) && Date.now() < deadline) {
    await sleep(20);
    tl = (await probe.send('paintTimeline')) as Record<string, any>;
  }
  const wallMs = Number(tl.firstFillEpoch) > 0 ? Math.round(Number(tl.firstFillEpoch) - tOpen) : -1;
  return { wp, tl, wallMs };
}

function t12bPrePaintLongTasks(tl: Record<string, any>): { start: number; duration: number }[] {
  const at = Number(tl.firstFillAt);
  if (!(at > 0)) return [];
  const list = (tl.longTasks ?? []) as { start: number; duration: number }[];
  return list.filter((e) => e.start <= at);
}

function t12bLongTaskSummary(list: { start: number; duration: number }[]): string {
  return list.map((e) => `${Math.round(e.duration)}ms@${Math.round(e.start)}`).join(',');
}

interface T12bLoadResult {
  isoFailures: string[];
  isoScrollFailures: string[];
  isoScrollLine: string | null;
  /** D9 N4: measured jump-to-end viewport coverage (known compressed-zone limit). */
  isoJumpEndCoverage: number | null;
  utf16Failures: string[];
  utf16Partial: boolean;
  utf16PartialLine: string | null;
  utf16cFailures: string[];
  utf16cLine: string | null;
}

/** D8 action assertions use the existing baseline probe: read current
 * scrollTop through visibleAudit (the production probe is unchanged). */
async function t12bReadScrollTop(h: { probe: BinaryProbeHost }): Promise<number> {
  const audit = (await h.probe.send('visibleAudit', {})) as Record<string, any>;
  return Number((audit.viewport as any)?.scrollTop ?? NaN);
}

/** D9 N9: when iso-select retries after a window blur, print every attempt's
 * numbers as MEASURE lines (normal single-attempt runs print no extra line). */
function t12bLogGrowAttempts(phase: string, attempts: Record<string, any>[]): void {
  if (attempts.length <= 1) return;
  attempts.forEach((g, idx) => {
    console.log(
      `T12b-MEASURE|iso-select|${phase}Retry|attempt=${idx + 1}|rearmed=${g.rearmed}|steps=${g.steps}|renders=${g.renderCount}|renderP95=${g.renderP95}|renderMax=${g.renderMax}|frameWorkP95=${g.frameWorkP95}|frameWorkMax=${g.frameWorkMax}|frameIntervalP95=${g.frameIntervalP95}|frameIntervalMax=${g.frameIntervalMax}|intervalSamples=${g.frames}|layoutReads=${g.layoutReadsDuringRender}|selLen=${g.selTextLen}|interrupted=${g.interrupted}|elapsedMs=${g.elapsedMs}`,
    );
  });
}

async function runT12bNewIsoLoad(fx: T12bFixtures): Promise<T12bLoadResult> {
  const isoFailures: string[] = [];
  const isoScrollFailures: string[] = [];
  let isoScrollLine: string | null = null;
  let isoJumpEndCoverage: number | null = null;
  const utf16Failures: string[] = [];
  let utf16Partial = false;
  let utf16PartialLine: string | null = null;
  const utf16cFailures: string[] = [];
  let utf16cLine: string | null = null;

  // ---- 2GB ISO-class file ----
  {
    t12bServeEvents.length = 0;
    const tOpen = Date.now();
    const h = await openT12bPanel(fx.iso);
    try {
      h.p.reveal();
      const { wp, tl, wallMs } = await t12bWaitFirstPaint(h.probe, tOpen);
      const a = wp.audit as Record<string, any>;
      const loads = t12bServeEvents.filter(
        (e) => samePath(e.file, fx.iso) && e.startedAt >= tOpen && e.doneAt > 0 && (e.kind === 'lines' || e.kind === 'linesAtOffset'),
      );
      const ranges = loads.map((e) => `${e.kind}:${e.firstLine}:${e.count}`);
      const loadBytes = loads.reduce((s, e) => s + e.bytes, 0);
      const preLt = t12bPrePaintLongTasks(tl);
      const firstEv = loads[0];
      console.log(
        `T12b-MEASURE|iso-load|iso2g|openPaintMs=${wallMs}|webviewFirstFillMs=${tl.firstFillMs}|scriptStartDelayMs=${tl.loadEpoch && Number(tl.loadEpoch) > 0 ? Math.round(Number(tl.loadEpoch) - tOpen) : -1}|cmdMs=${h.timing.cmdMs}|readyMs=${h.timing.readyMs}|srvAt=${firstEv ? firstEv.startedAt - tOpen : -1}|srvDone=${firstEv ? firstEv.doneAt - tOpen : -1}|wv={load:${tl.loadEpoch ? Math.round(tl.loadEpoch - tOpen) : -1},ready:${tl.readyEpoch ? Math.round(tl.readyEpoch - tOpen) : -1},init:${tl.initEpoch ? Math.round(tl.initEpoch - tOpen) : -1},lines:${tl.firstLinesEpoch ? Math.round(tl.firstLinesEpoch - tOpen) : -1},fill:${wallMs}}|host=${JSON.stringify(h.ctl.trace.map((x) => x.replace(/@(\d+)/, (m, n) => `@${Number(n) - tOpen}`)))}|openMs=${Date.now() - tOpen}|coverage=${a.coveragePct}|gaps=${a.gaps.length}|noTextPts=${a.noTextPoints}|rows=${a.rows.length}|requests=${loads.length}|ranges=${ranges.join(',')}|readMB=${(loadBytes / (1024 * 1024)).toFixed(2)}|longTasksPrePaint=${preLt.length}|longTaskMax=${preLt.reduce((m, e) => Math.max(m, e.duration), 0)}`,
      );
      if (!wp.ok) isoFailures.push(`iso2g first screen not filled: coverage=${a.coveragePct} gaps=${JSON.stringify(a.gaps)} noText=${a.noTextPoints} blank=${JSON.stringify(a.blankPoints)}`);
      if (!(wallMs >= 0 && wallMs <= 200)) isoFailures.push(`iso2g first-screen paint ${wallMs}ms > 200ms`);
      if (preLt.length > 0) isoFailures.push(`iso2g first paint had ${preLt.length} >50ms long tasks (${t12bLongTaskSummary(preLt)})`);
      if (loads.length !== 1) isoFailures.push(`iso2g first screen must issue exactly 1 lines request (got ${loads.length}: ${ranges.join(',')})`);
      else if (loads[0].firstLine !== 0 || Number(loads[0].count) < 55 || Number(loads[0].count) > 155) {
        // 0.4.9 K5 prefetch: the 55-row first window may widen by up to one
        // screen of rows on each side (55 + ~34 prefetch observed); it must
        // still start at 0 and stay a bounded first-screen request.
        isoFailures.push(`iso2g first request must be (0, 55..155 prefetch window) (got firstLine=${loads[0].firstLine}, count=${loads[0].count})`);
      }
      if (!(a.rows.length > 0) || a.rows[0].sliced !== true) {
        isoFailures.push(`iso2g first screen row 0 must be a sliced row (${JSON.stringify(a.rows[0] ?? null).slice(0, 200)})`);
      }
      // D6-b: iso-scroll — 12 scroll steps at ~1/6 screen each, long-line scroll
      // probe caliber; hard assertions follow the user perceptibility ruling.
      {
        const isoSteps = 12;
        const isoVpH = Number((a.viewport as any)?.height ?? 400);
        const isoDelta = Math.max(1, Math.round(isoVpH / 6));
        const isoScrollTopBefore = await t12bReadScrollTop(h);
        await h.probe.send('textPerfReset', {});
        const iscroll = (await h.probe.send('textScrollSteps', { n: isoSteps, delta: isoDelta })) as Record<string, any>;
        const isoScrollTopAfter = await t12bReadScrollTop(h);
        const isoScrollTopDelta = isoScrollTopAfter - isoScrollTopBefore;
        const isoRenderCount = Number(iscroll.renderCount);
        const isoIntervalSamples = Number(iscroll.frames);
        console.log(
          `T12b-MEASURE|iso-load|iso2g-scroll|steps=${isoSteps}|delta=${isoDelta}|renders=${isoRenderCount}|scrollTopBefore=${isoScrollTopBefore}|scrollTopAfter=${isoScrollTopAfter}|scrollTopDelta=${isoScrollTopDelta}|intervalSamples=${isoIntervalSamples}|renderP95=${iscroll.renderP95}|renderMax=${iscroll.renderMax}|frameWorkP95=${iscroll.frameWorkP95}|frameWorkMax=${iscroll.frameWorkMax}|frameIntervalP95=${iscroll.frameIntervalP95}|frameIntervalMax=${iscroll.frameIntervalMax}|layoutReads=${iscroll.layoutReadsDuringRender}|longTasks=${iscroll.longTasks}|elapsedMs=${iscroll.elapsedMs}`,
        );
        const isw = (await h.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95 })) as Record<string, any>;
        const isa = isw.audit as Record<string, any>;
        const isGaps = (isa.gaps as any[]).length;
        console.log(
          `T12b-MEASURE|iso-load|iso2g-scroll-audit|ok=${String(isw.ok)}|coverage=${isa.coveragePct}|gaps=${isGaps}|firstLine=${isa.firstLine}|longTasks=${isw.longTasks}`,
        );
        if (!(isoRenderCount >= isoSteps)) {
          isoScrollFailures.push(`iso-scroll rendered ${isoRenderCount} times < ${isoSteps} steps (scroll did not happen/render)`);
        }
        if (!(isoIntervalSamples >= isoSteps - 1)) {
          isoScrollFailures.push(`iso-scroll intervalSamples=${isoIntervalSamples} < steps-1=${isoSteps - 1} (too few active frame samples)`);
        }
        const isoMinScrollDelta = 0.9 * isoSteps * isoDelta;
        if (!(isoScrollTopDelta >= isoMinScrollDelta)) {
          isoScrollFailures.push(
            `iso-scroll scrollTop delta ${isoScrollTopDelta}px < ${isoMinScrollDelta.toFixed(1)}px (0.9 x ${isoSteps} x ${isoDelta}px; before=${isoScrollTopBefore} after=${isoScrollTopAfter})`,
          );
        }
        if (!(Number(iscroll.frameWorkP95) <= FRAME_WORK_P95_BUDGET_MS)) {
          isoScrollFailures.push(`iso-scroll frame work p95 ${iscroll.frameWorkP95}ms > ${FRAME_WORK_P95_BUDGET_MS}ms`);
        }
        if (!(Number(iscroll.longTasks) === 0)) isoScrollFailures.push(`iso-scroll had long tasks ${JSON.stringify(iscroll.longTaskDurations)}`);
        if (!(Number(iscroll.frameIntervalP95) <= FRAME_INTERVAL_P95_BUDGET_MS)) {
          isoScrollFailures.push(`iso-scroll frame interval p95 ${iscroll.frameIntervalP95}ms > ${FRAME_INTERVAL_P95_BUDGET_MS}ms`);
        }
        if (!(Number(iscroll.frameIntervalMax) <= FRAME_INTERVAL_MAX_JANK_MS)) {
          isoScrollFailures.push(`iso-scroll frame interval max ${iscroll.frameIntervalMax}ms > ${FRAME_INTERVAL_MAX_JANK_MS}ms`);
        }
        if (!(Number(iscroll.layoutReadsDuringRender) === 0)) {
          isoScrollFailures.push(`iso-scroll forced layout reads ${iscroll.layoutReadsDuringRender} (expected 0)`);
        }
        if (!(Number(isa.coveragePct) === 100 && isGaps === 0)) {
          isoScrollFailures.push(`iso-scroll coverage=${isa.coveragePct}% gaps=${isGaps} (expected 100%/0)`);
        }
        if (isoScrollFailures.length === 0) {
          isoScrollLine = `iso-scroll PASS: 12-step ISO scroll (1/6 screen/step) render p95 ${iscroll.renderP95} ms (reference), 0 forced layout reads, frame interval p95 <=${FRAME_INTERVAL_P95_BUDGET_MS}ms (60Hz frame), 0 long tasks, coverage 100% / gaps 0`;
        }
      }
      // jump 50%
      const total = await waitScanCompletely(h.p, 15000);
      await h.probe.send('waitPainted', { timeoutMs: 3000, minCoveragePct: 95 });
      const target = Math.floor(total / 2);
      const jt0 = Date.now();
      h.p.gotoLine(target);
      const jw = (await h.probe.send('waitPainted', {
        timeoutMs: 4000,
        minCoveragePct: 95,
        requireLine: target,
      })) as Record<string, any>;
      const jms = Math.round(Number(jw.epoch) - jt0);
      const jEvents = t12bServeEvents.filter(
        (e) => samePath(e.file, fx.iso) && e.startedAt >= jt0 && e.doneAt > 0,
      );
      const jLines = jEvents.filter((e) => e.kind === 'lines' || e.kind === 'linesAtOffset');
      const jBytes = jEvents.reduce((s, e) => s + e.bytes, 0);
      const ja = jw.audit as Record<string, any>;
      console.log(
        `T12b-MEASURE|iso-load|iso2g-jump50|target=${target}|paintMs=${jms}|coverage=${ja.coveragePct}|gaps=${ja.gaps.length}|firstLine=${ja.firstLine}|readMB=${(jBytes / (1024 * 1024)).toFixed(2)}|events=${jEvents.length}|lineEvents=${jLines.length}|kinds=${jEvents.map((e) => `${e.kind}:${e.firstLine ?? e.offset}:${e.count}`).join('|')}|longTasks=${jw.longTasks}`,
      );
      if (!jw.ok) isoFailures.push(`iso2g jump50 not filled/visible: coverage=${ja.coveragePct} gaps=${JSON.stringify(ja.gaps)} blank=${JSON.stringify(ja.blankPoints)}`);
      if (!(jms <= 100)) isoFailures.push(`iso2g jump50 paint ${jms}ms > 100ms`);
      if (jLines.length !== 1) isoFailures.push(`iso2g jump50 expected exactly 1 lines/atOffset serve (got ${jLines.length}: ${jEvents.map((e) => e.kind).join(',')})`);
      if (jEvents.length !== 1) isoFailures.push(`iso2g jump50 expected exactly 1 serve event (got ${jEvents.length}: ${jEvents.map((e) => e.kind).join(',')})`);
      if (jBytes > 16 * 1024 * 1024) isoFailures.push(`iso2g jump50 read ${jBytes} bytes > 16MB`);
      if (Number(jw.longTasks) > 0) isoFailures.push(`iso2g jump50 had long tasks: ${JSON.stringify(jw.longTaskDurations)}`);
      // D6-i: sample scrollTop every frame for 500ms after the jump lands to
      // check for a rebound to the top. The devA sample was stable (dropPx 0
      // over 61 frames), so assert no rebound to the first screen.
      const jsample = (await h.probe.send('sampleScrollTop', { durationMs: 500 })) as Record<string, any>;
      console.log(
        `T12b-MEASURE|iso-load|iso2g-jump50-sample|start=${jsample.start}|min=${jsample.min}|max=${jsample.max}|last=${jsample.last}|dropPx=${jsample.dropPx}|frames=${jsample.frames}`,
      );
      {
        const firstScreenH = Number((ja.viewport as any)?.height ?? 0);
        if (
          !(
            Number(jsample.frames) > 0 &&
            Number.isFinite(Number(jsample.min)) &&
            Number(jsample.min) > firstScreenH &&
            Number(jsample.dropPx) <= 2
          )
        ) {
          isoFailures.push(
            `iso2g jump50 scrollTop rebounded/unstable in 500ms sample: start=${jsample.start} min=${jsample.min} dropPx=${jsample.dropPx} frames=${jsample.frames} (firstScreenH=${firstScreenH})`,
          );
        }
      }
      // D6-b: jump to the very end of the file (same targets as jump50).
      // This 2.14GB ISO file is in the compressed wrap regime, where the last
      // screen at maxScroll is the documented bottom-blank limitation (plan
      // line 17 excludes fixing it this round): the last line can sit at the
      // top of the viewport while the rest is blank. Assert the landing itself
      // (last line painted with its text) + paint/read/long-task targets,
      // without requiring full-viewport coverage; coverage is logged for
      // evidence.
      const endTarget = total - 1;
      const et0 = Date.now();
      h.p.gotoLine(endTarget);
      const ew = (await h.probe.send('waitPainted', {
        timeoutMs: 4000,
        minCoveragePct: 1,
        requireNoText: false,
        requireLine: endTarget,
      })) as Record<string, any>;
      const ems = Math.round(Number(ew.epoch) - et0);
      const eEvents = t12bServeEvents.filter(
        (e) => samePath(e.file, fx.iso) && e.startedAt >= et0 && e.doneAt > 0,
      );
      const eLines = eEvents.filter((e) => e.kind === 'lines' || e.kind === 'linesAtOffset');
      const eBytes = eEvents.reduce((s, e) => s + e.bytes, 0);
      const ea = ew.audit as Record<string, any>;
      isoJumpEndCoverage = Number(ea.coveragePct);
      const eRow = ((ea.rows as any[]) ?? []).find((r) => r.line === endTarget);
      const endTextOk =
        !!eRow &&
        Number(eRow.textLen) > 0 &&
        typeof eRow.textTail === 'string' &&
        eRow.textTail.endsWith('short-iso-3');
      console.log(
        `T12b-MEASURE|iso-load|iso2g-jump-end|target=${endTarget}|paintMs=${ems}|ok=${String(ew.ok)}|coverage=${ea.coveragePct}|gaps=${(ea.gaps as any[]).length}|rows=${(ea.rows as any[]).length}|firstLine=${ea.firstLine}|lastRowTail=${JSON.stringify(eRow?.textTail ?? '')}|endTextOk=${String(endTextOk)}|readMB=${(eBytes / (1024 * 1024)).toFixed(2)}|events=${eEvents.length}|lineEvents=${eLines.length}|kinds=${eEvents.map((e) => `${e.kind}:${e.firstLine ?? e.offset}:${e.count}`).join('|')}|longTasks=${ew.longTasks}|diag=${JSON.stringify(ea.diag ?? null)}`,
      );
      if (!ew.ok) {
        isoFailures.push(
          `iso2g jump-end last line not painted: coverage=${ea.coveragePct} gaps=${JSON.stringify(ea.gaps)} blank=${JSON.stringify(ea.blankPoints)} diag=${JSON.stringify(ea.diag ?? null)}`,
        );
      }
      if (!(ems <= 100)) isoFailures.push(`iso2g jump-end paint ${ems}ms > 100ms`);
      if (eLines.length !== 1) isoFailures.push(`iso2g jump-end expected exactly 1 lines/atOffset serve (got ${eLines.length}: ${eEvents.map((e) => e.kind).join(',')})`);
      // 0.4.7 raised the wrap spacer cap to 30M px: this 9.5M px fixture is now
      // native layout at jump-end, so the viewport covers the previous sliced
      // line as well (~100% coverage instead of the old 2.9% compressed-zone
      // gap) and legitimately adds one slice serve. Still one lines serve only.
      const eSlices = eEvents.filter((e) => e.kind === 'slice').length;
      const eOther = eEvents.filter((e) => e.kind !== 'lines' && e.kind !== 'slice').length;
      if (eSlices > 1 || eOther > 0) isoFailures.push(`iso2g jump-end unexpected serve events (got ${eEvents.length}: ${eEvents.map((e) => e.kind).join(',')})`);
      if (eBytes > 16 * 1024 * 1024) isoFailures.push(`iso2g jump-end read ${eBytes} bytes > 16MB`);
      if (Number(ew.longTasks) > 0) isoFailures.push(`iso2g jump-end had long tasks: ${JSON.stringify(ew.longTaskDurations)}`);
      if (!endTextOk) isoFailures.push(`iso2g jump-end did not land on the last line text (tail=${JSON.stringify(eRow?.textTail ?? null)})`);
    } finally {
      await closeT12b(h);
    }
  }

  // ---- 512MB UTF-16LE wide-char file ----
  {
    t12bServeEvents.length = 0;
    const tOpen = Date.now();
    const h = await openT12bPanel(fx.utf16);
    try {
      h.p.reveal();
      const { wp, tl, wallMs } = await t12bWaitFirstPaint(h.probe, tOpen);
      const a = wp.audit as Record<string, any>;
      const loads = t12bServeEvents.filter(
        (e) => samePath(e.file, fx.utf16) && e.startedAt >= tOpen && e.doneAt > 0 && (e.kind === 'lines' || e.kind === 'linesAtOffset'),
      );
      const ranges = loads.map((e) => `${e.kind}:${e.firstLine}:${e.count}`);
      const loadBytes = loads.reduce((s, e) => s + e.bytes, 0);
      const preLt = t12bPrePaintLongTasks(tl);
      console.log(
        `T12b-MEASURE|iso-load|utf16|openPaintMs=${wallMs}|webviewFirstFillMs=${tl.firstFillMs}|coverage=${a.coveragePct}|gaps=${a.gaps.length}|noTextPts=${a.noTextPoints}|rows=${a.rows.length}|requests=${loads.length}|ranges=${ranges.join(',')}|readMB=${(loadBytes / (1024 * 1024)).toFixed(2)}|longTasksPrePaint=${preLt.length}|longTaskMax=${preLt.reduce((m, e) => Math.max(m, e.duration), 0)}`,
      );
      if (!wp.ok) utf16Failures.push(`utf16 first screen not filled: coverage=${a.coveragePct} gaps=${JSON.stringify(a.gaps)} blank=${JSON.stringify(a.blankPoints)}`);
      if (loads.length !== 1) utf16Failures.push(`utf16 first screen must issue exactly 1 lines request (got ${loads.length}: ${ranges.join(',')})`);
      else if (loads[0].firstLine !== 0 || Number(loads[0].count) < 55 || Number(loads[0].count) > 155) {
        utf16Failures.push(`utf16 first request must be (0, 55..155 prefetch window) (got firstLine=${loads[0].firstLine}, count=${loads[0].count})`);
      }
      // D6-h: 12-step scroll metrics on the random wide-char fixture. Perf
      // numbers stay report-only (wide glyphs are slow), but the scroll action
      // itself is asserted so a broken scroll cannot pass silently.
      {
        const utfSteps = 12;
        const utfVpH = Number((a.viewport as any)?.height ?? 400);
        const utfDelta = Math.max(1, Math.round(utfVpH / 6));
        const utfScrollTopBefore = await t12bReadScrollTop(h);
        await h.probe.send('textPerfReset', {});
        const uscroll = (await h.probe.send('textScrollSteps', { n: utfSteps, delta: utfDelta })) as Record<string, any>;
        const utfScrollTopAfter = await t12bReadScrollTop(h);
        const utfScrollTopDelta = utfScrollTopAfter - utfScrollTopBefore;
        const utfRenderCount = Number(uscroll.renderCount);
        console.log(
          `T12b-MEASURE|iso-load|utf16-scroll|steps=${utfSteps}|delta=${utfDelta}|renders=${utfRenderCount}|scrollTopBefore=${utfScrollTopBefore}|scrollTopAfter=${utfScrollTopAfter}|scrollTopDelta=${utfScrollTopDelta}|intervalSamples=${uscroll.frames}|renderP95=${uscroll.renderP95}|renderMax=${uscroll.renderMax}|frameWorkP95=${uscroll.frameWorkP95}|frameIntervalP95=${uscroll.frameIntervalP95}|frameIntervalMax=${uscroll.frameIntervalMax}|layoutReads=${uscroll.layoutReadsDuringRender}|longTasks=${uscroll.longTasks}|elapsedMs=${uscroll.elapsedMs}`,
        );
        if (!(utfRenderCount >= utfSteps)) {
          utf16Failures.push(`utf16 scroll rendered ${utfRenderCount} times < ${utfSteps} steps (scroll did not happen/render)`);
        }
        const utfMinScrollDelta = 0.9 * utfSteps * utfDelta;
        if (!(utfScrollTopDelta >= utfMinScrollDelta)) {
          utf16Failures.push(
            `utf16 scroll scrollTop delta ${utfScrollTopDelta}px < ${utfMinScrollDelta.toFixed(1)}px (0.9 x ${utfSteps} x ${utfDelta}px; before=${utfScrollTopBefore} after=${utfScrollTopAfter})`,
          );
        }
      }
      const total = await waitScanCompletely(h.p, 15000);
      await h.probe.send('waitPainted', { timeoutMs: 3000, minCoveragePct: 95 });
      const target = Math.floor(total / 2);
      const jt0 = Date.now();
      h.p.gotoLine(target);
      const jw = (await h.probe.send('waitPainted', {
        timeoutMs: 6000,
        minCoveragePct: 95,
        requireLine: target,
      })) as Record<string, any>;
      const jms = Math.round(Number(jw.epoch) - jt0);
      const jEvents = t12bServeEvents.filter(
        (e) => samePath(e.file, fx.utf16) && e.startedAt >= jt0 && e.doneAt > 0,
      );
      const jLines = jEvents.filter((e) => e.kind === 'lines' || e.kind === 'linesAtOffset');
      const jBytes = jEvents.reduce((s, e) => s + e.bytes, 0);
      const ja = jw.audit as Record<string, any>;
      const wv = await h.p.probeWebviewForTest(3000);
      console.log(
        `T12b-MEASURE|iso-load|utf16-jump50|target=${target}|paintMs=${jms}|coverage=${ja.coveragePct}|gaps=${ja.gaps.length}|firstLine=${ja.firstLine}|webviewFirstLine=${wv.firstLine}|readMB=${(jBytes / (1024 * 1024)).toFixed(2)}|events=${jEvents.length}|lineEvents=${jLines.length}|kinds=${jEvents.map((e) => `${e.kind}:${e.firstLine ?? e.offset}:${e.count}`).join('|')}|longTasks=${jw.longTasks}`,
      );
      if (!jw.ok) utf16Failures.push(`utf16 jump50 not filled/visible: coverage=${ja.coveragePct} gaps=${JSON.stringify(ja.gaps)} blank=${JSON.stringify(ja.blankPoints)}`);
      if (Number(ja.firstLine) !== target) utf16Failures.push(`utf16 jump50 webview firstLine=${ja.firstLine} (expected ${target})`);
      if (wv.firstLine !== target) utf16Failures.push(`utf16 jump50 probeWebview firstLine=${wv.firstLine} (expected ${target})`);
      if (jLines.length !== 1) utf16Failures.push(`utf16 jump50 expected exactly 1 lines/atOffset serve (got ${jLines.length})`);
      if (jEvents.length !== 1) utf16Failures.push(`utf16 jump50 expected exactly 1 serve event (got ${jEvents.length}: ${jEvents.map((e) => e.kind).join(',')})`);
      if (jBytes > 16 * 1024 * 1024) utf16Failures.push(`utf16 jump50 read ${jBytes} bytes > 16MB`);
      // P1-6: UTF-16 paint may remain above target; report honestly as PARTIAL
      // instead of claiming a host-only number. D6-a: the PARTIAL marker lives
      // on its own utf16-load line (never inside iso-load PASS).
      const utf16Unmet =
        wallMs < 0 || wallMs > 200 || jms > 150 || preLt.length > 0 || Number(jw.longTasks) > 0;
      if (utf16Unmet) {
        utf16Partial = true;
        utf16PartialLine = `utf16-load PARTIAL: utf16 first-paint/jump ${wallMs}/${jms} ms (target 200/150, unmet; prePaintLongTasks=${preLt.length} jumpLongTasks=${Number(jw.longTasks)})`;
      }
    } finally {
      await closeT12b(h);
    }
  }

  // ---- D4: common-char UTF-16LE fixture (report-only first-paint target;
  // every non-failing run prints utf16c PASS or utf16c PARTIAL) ----
  {
    t12bServeEvents.length = 0;
    const tOpen = Date.now();
    const h = await openT12bPanel(fx.utf16c);
    try {
      h.p.reveal();
      const { wp, tl, wallMs } = await t12bWaitFirstPaint(h.probe, tOpen);
      const a = wp.audit as Record<string, any>;
      const loads = t12bServeEvents.filter(
        (e) => samePath(e.file, fx.utf16c) && e.startedAt >= tOpen && e.doneAt > 0 && (e.kind === 'lines' || e.kind === 'linesAtOffset'),
      );
      const preLt = t12bPrePaintLongTasks(tl);
      const longTaskMax = preLt.reduce((m, e) => Math.max(m, e.duration), 0);
      console.log(
        `T12b-MEASURE|iso-load|utf16c|openPaintMs=${wallMs}|webviewFirstFillMs=${tl.firstFillMs}|coverage=${a.coveragePct}|gaps=${a.gaps.length}|rows=${a.rows.length}|requests=${loads.length}|longTasksPrePaint=${preLt.length}|longTaskMax=${longTaskMax}`,
      );
      // D4: the common-char fixture eliminated the >50ms long task in the
      // single evidence run, but first paint still exceeded 200ms (225ms), so
      // per the task's "若归因不成立" branch the <=200ms target is NOT a hard
      // failure assertion: the measured value is always printed as MEASURE,
      // and a result line is always printed (PASS when wallMs<=200ms with zero
      // pre-paint long tasks, otherwise PARTIAL). Failing wp.ok still fails.
      if (!wp.ok) utf16cFailures.push(`utf16c first screen not filled: coverage=${a.coveragePct} gaps=${JSON.stringify(a.gaps)} blank=${JSON.stringify(a.blankPoints)}`);
      if (utf16cFailures.length === 0) {
        if (wallMs >= 0 && wallMs <= 200 && preLt.length === 0) {
          utf16cLine = `utf16c PASS: common-char UTF-16 fixture first paint openPaintMs=${wallMs} <=200ms, no >50ms long task (longTaskMax=${longTaskMax})`;
        } else if (wallMs > 200) {
          utf16cLine = `utf16c PARTIAL: common-char UTF-16 fixture first paint openPaintMs=${wallMs} >200ms (target <=200ms unmet; longTaskMax=${longTaskMax}, prePaintLongTasks=${preLt.length})`;
        } else {
          utf16cLine = `utf16c PARTIAL: common-char UTF-16 fixture first paint openPaintMs=${wallMs} <=200ms but pre-paint long tasks=${preLt.length} (longTaskMax=${longTaskMax}; target <=200ms + 0 long tasks unmet)`;
        }
      }
    } finally {
      await closeT12b(h);
    }
  }

  // ---- D6-h: random 16-bit code units (report only) ----
  {
    t12bServeEvents.length = 0;
    const tOpen = Date.now();
    const h = await openT12bPanel(fx.utf16r);
    try {
      h.p.reveal();
      const { wp, tl, wallMs } = await t12bWaitFirstPaint(h.probe, tOpen);
      const a = wp.audit as Record<string, any>;
      const preLt = t12bPrePaintLongTasks(tl);
      const longTaskMax = preLt.reduce((m, e) => Math.max(m, e.duration), 0);
      console.log(
        `T12b-MEASURE|iso-load|utf16r|openPaintMs=${wallMs}|webviewFirstFillMs=${tl.firstFillMs}|wpOk=${String(wp.ok)}|coverage=${a.coveragePct}|gaps=${a.gaps.length}|rows=${a.rows.length}|longTasksPrePaint=${preLt.length}|longTaskMax=${longTaskMax}`,
      );
      if (wp.ok) {
        const rSteps = 12;
        const rvH = Number((a.viewport as any)?.height ?? 400);
        const rDelta = Math.max(1, Math.round(rvH / 6));
        const rScrollTopBefore = await t12bReadScrollTop(h);
        await h.probe.send('textPerfReset', {});
        const rscroll = (await h.probe.send('textScrollSteps', { n: rSteps, delta: rDelta })) as Record<string, any>;
        const rScrollTopAfter = await t12bReadScrollTop(h);
        const rScrollTopDelta = rScrollTopAfter - rScrollTopBefore;
        const rRenderCount = Number(rscroll.renderCount);
        console.log(
          `T12b-MEASURE|iso-load|utf16r-scroll|steps=${rSteps}|delta=${rDelta}|renders=${rRenderCount}|scrollTopBefore=${rScrollTopBefore}|scrollTopAfter=${rScrollTopAfter}|scrollTopDelta=${rScrollTopDelta}|intervalSamples=${rscroll.frames}|renderP95=${rscroll.renderP95}|renderMax=${rscroll.renderMax}|frameWorkP95=${rscroll.frameWorkP95}|frameIntervalP95=${rscroll.frameIntervalP95}|frameIntervalMax=${rscroll.frameIntervalMax}|layoutReads=${rscroll.layoutReadsDuringRender}|longTasks=${rscroll.longTasks}|elapsedMs=${rscroll.elapsedMs}`,
        );
        if (!(rRenderCount >= rSteps)) {
          utf16Failures.push(`utf16r scroll rendered ${rRenderCount} times < ${rSteps} steps (scroll did not happen/render)`);
        }
        const rMinScrollDelta = 0.9 * rSteps * rDelta;
        if (!(rScrollTopDelta >= rMinScrollDelta)) {
          utf16Failures.push(
            `utf16r scroll scrollTop delta ${rScrollTopDelta}px < ${rMinScrollDelta.toFixed(1)}px (0.9 x ${rSteps} x ${rDelta}px; before=${rScrollTopBefore} after=${rScrollTopAfter})`,
          );
        }
      }
    } finally {
      await closeT12b(h);
    }
  }

  return {
    isoFailures,
    isoScrollFailures,
    isoScrollLine,
    isoJumpEndCoverage,
    utf16Failures,
    utf16Partial,
    utf16PartialLine,
    utf16cFailures,
    utf16cLine,
  };
}

async function runT12bNewIsoSelect(
  fx: T12bFixtures,
): Promise<{ failures: string[]; renderRef?: { p95: number; met: boolean } }> {
  const failures: string[] = [];
  let renderRef: { p95: number; met: boolean } | undefined;
  let origClip = '';
  try {
    origClip = await vscode.env.clipboard.readText();
  } catch {
    /* ignore */
  }
  const h = await openT12bPanel(fx.sliced);
  try {
    h.p.reveal();
    const wp = await h.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95 });
    if (!wp.ok) failures.push(`iso-select open not filled: ${JSON.stringify((wp.audit as any).gaps)}`);
    await h.probe.send('textPerfReset', {});
    const growAttempts: Record<string, any>[] = [];
    let grow = (await h.probe.send('textDragGrow', {
      startLine: 0,
      startChar: 8,
      targetCount: 30,
      xMode: 'scrollbar',
    })) as Record<string, any>;
    growAttempts.push(grow);
    // A real OS window blur during the synthetic ~1s drag invalidates the
    // frame-interval sample: retry the measurement while focus is stable.
    for (let attempt = 0; attempt < 2 && Number(grow.rearmed) > 0; attempt++) {
      grow = (await h.probe.send('textDragGrow', {
        startLine: 0,
        startChar: 8,
        targetCount: 30,
        xMode: 'scrollbar',
      })) as Record<string, any>;
      growAttempts.push(grow);
    }
    t12bLogGrowAttempts('dragGrow', growAttempts);
    console.log(
      `T12b-MEASURE|iso-select|dragGrow|steps=${grow.steps}|renders=${grow.renderCount}|renderP95=${grow.renderP95}|renderMax=${grow.renderMax}|frameWorkP95=${grow.frameWorkP95}|frameWorkMax=${grow.frameWorkMax}|frameIntervalP95=${grow.frameIntervalP95}|frameIntervalMax=${grow.frameIntervalMax}|intervalSamples=${grow.frames}|layoutReads=${grow.layoutReadsDuringRender}|domRows=${grow.domRows}|anchor=${grow.anchorLine}|focus=${grow.focusLine}|selLines=${grow.selLines}|selLen=${grow.selTextLen}|slicedSel=${grow.slicedLinesInSelection}|longTasks=${grow.longTasks}|rearmed=${grow.rearmed}|interrupted=${grow.interrupted}|caliber=renderCoreOnly|elapsedMs=${grow.elapsedMs}`,
    );
    console.log(
      `T12b-MEASURE|iso-select|dragGrowStages|stages=${JSON.stringify(grow.stages)}|diag=${JSON.stringify(grow.diag)}`,
    );
    if (!(Number(grow.focusLine) - Number(grow.anchorLine) >= 29 || Number(grow.selLines) >= 30)) {
      failures.push(`iso-select selection did not span 30 lines (anchor=${grow.anchorLine}, focus=${grow.focusLine}, selLines=${grow.selLines})`);
    }
    if (!(Number(grow.slicedLinesInSelection) >= 29)) {
      failures.push(`iso-select drag must run on genuinely sliced long rows (slicedLinesInSelection=${grow.slicedLinesInSelection})`);
    }
    if (!(Number(grow.renderCount) >= 5)) failures.push(`iso-select too few renders measured (${grow.renderCount})`);
    const growIntervalSamples = Number(grow.frames);
    if (!(growIntervalSamples >= Number(grow.steps) - 1)) {
      failures.push(`iso-select drag intervalSamples=${growIntervalSamples} < steps-1=${Number(grow.steps) - 1} (too few active frame samples)`);
    }
    // T12b P1-6: the re-arm counter must be a reported, finite field — a real
    // window blur re-arms (rearmed>0, the retry loop above re-measures); any
    // other deactivation surfaces as interrupted>0 and fails below.
    if (!(Number.isFinite(Number(grow.rearmed)) && Number(grow.rearmed) >= 0)) {
      failures.push(`iso-select dragGrow rearmed field missing/invalid (${String(grow.rearmed)})`);
    }
    // User ruling 2026-12-18: render p95 <=8ms (one 120Hz frame) is a printed
    // engineering reference budget only; iso-select no longer branches on it.
    // The pass conditions are the perceptibility hard assertions: 0 long
    // tasks, frame interval p95 <=16.7ms (one 60Hz frame), 0 forced layout
    // reads. renderP95 measures renderCore only (caliber=renderCoreOnly).
    renderRef = { p95: Number(grow.renderP95), met: Number(grow.renderP95) <= RENDER_REF_BUDGET_MS };
    if (!(Number(grow.layoutReadsDuringRender) === 0)) {
      failures.push(`forced layout reads during selection render = ${grow.layoutReadsDuringRender} (expected 0)`);
    }
    if (!(Number(grow.frameWorkP95) <= 16)) failures.push(`iso-select frame work p95 ${grow.frameWorkP95}ms > 16ms`);
    if (!(Number(grow.frameIntervalP95) <= FRAME_INTERVAL_P95_BUDGET_MS)) {
      failures.push(`iso-select drag frame interval p95 ${grow.frameIntervalP95}ms > ${FRAME_INTERVAL_P95_BUDGET_MS}ms`);
    }
    if (!(Number(grow.frameIntervalMax) <= FRAME_INTERVAL_MAX_JANK_MS)) {
      failures.push(`iso-select drag frame interval max ${grow.frameIntervalMax}ms > ${FRAME_INTERVAL_MAX_JANK_MS}ms`);
    }
    if (!(Number(grow.longTasks) === 0)) failures.push(`iso-select drag had long tasks ${JSON.stringify(grow.longTaskDurations)}`);
    if (grow.selCollapsed === true) failures.push('iso-select drag selection collapsed');
    // T12b P1-6: a non-blur deactivation is a genuine production interruption;
    // the probe must report it instead of silently re-arming.
    if (Number(grow.interrupted) !== 0) {
      failures.push(`iso-select drag was interrupted ${grow.interrupted}x outside a window blur (rearmed=${grow.rearmed})`);
    }

    // W6: real ClipboardEvent('copy') on the 30-row sliced selection left by
    // dragGrow — host expands full endpoints; assert exact length/head/mid/tail
    // and zero long tasks across the copy window (copyMs logged).
    {
      const copyStride = fx.slicedLineLen + 1;
      const copyAnchorLine = Number(grow.anchorLine);
      const copyFocusLine = Number(grow.focusLine);
      const copyAnchorChar = Number(grow.anchorChar);
      const copyFocusChar = Number(grow.focusChar);
      const copyStartOffset = copyAnchorLine * copyStride + copyAnchorChar;
      const copyEndOffset = copyFocusLine * copyStride + copyFocusChar;
      const copyExpectedLen = copyEndOffset - copyStartOffset;
      const copyEndpointsOk =
        Number.isInteger(copyAnchorLine) &&
        Number.isInteger(copyFocusLine) &&
        Number.isInteger(copyAnchorChar) &&
        Number.isInteger(copyFocusChar) &&
        copyAnchorLine === 0 &&
        copyFocusLine >= 29 &&
        copyAnchorChar >= 0 &&
        copyFocusChar >= 0 &&
        copyExpectedLen > 0;
      const copyExpected = copyEndpointsOk ? t12bExpectedFileRange(fx.sliced, copyStartOffset, copyExpectedLen) : '';
      const copyWindowProbe = h.probe.send('waitPainted', { timeoutMs: 250, minCoveragePct: 999 });
      const copyStart = Date.now();
      const copyEv = (await h.probe.send('dispatchCopyEvent', { target: 'body' })) as Record<string, any>;
      let copyClip = '';
      const copyDeadline = Date.now() + 15000;
      while (Date.now() < copyDeadline) {
        try {
          copyClip = await vscode.env.clipboard.readText();
        } catch {
          copyClip = '';
        }
        if (copyExpectedLen > 0 && copyClip.length === copyExpectedLen) break;
        await sleep(30);
      }
      const copyMs = Date.now() - copyStart;
      const copyWindow = (await copyWindowProbe) as Record<string, any>;
      const copyLenOk = copyEndpointsOk && copyClip.length === copyExpectedLen;
      const copyHeadOk = copyLenOk && copyClip.slice(0, 64) === copyExpected.slice(0, 64);
      const copyMidAt = Math.floor(copyExpectedLen / 2);
      const copyMidOk =
        copyLenOk && copyClip.slice(copyMidAt, copyMidAt + 64) === copyExpected.slice(copyMidAt, copyMidAt + 64);
      const copyTailOk = copyLenOk && copyClip.slice(copyExpectedLen - 64) === copyExpected.slice(copyExpectedLen - 64);
      const copyLongTasks = Number(copyWindow.longTasks);
      console.log(
        `T12b-MEASURE|iso-select|copy30|prevented=${String(copyEv.prevented)}|fromLine=${copyAnchorLine}|fromChar=${copyAnchorChar}|toLine=${copyFocusLine}|toChar=${copyFocusChar}|clipLen=${copyClip.length}|expected=${copyExpectedLen}|copyMs=${copyMs}|headOk=${String(copyHeadOk)}|midOk=${String(copyMidOk)}|tailOk=${String(copyTailOk)}|longTasks=${copyLongTasks}`,
      );
      if (!copyEndpointsOk) {
        failures.push(
          `copy30 setup: invalid 30-row selection endpoints (anchor=${copyAnchorLine}:${copyAnchorChar}, focus=${copyFocusLine}:${copyFocusChar})`,
        );
      }
      if (copyEv.prevented !== true) {
        failures.push(`copy30: real ClipboardEvent('copy') not routed through host copy handler (prevented=${copyEv.prevented})`);
      }
      if (!copyLenOk) failures.push(`copy30: clipboard length=${copyClip.length} (expected ${copyExpectedLen})`);
      else {
        if (!copyHeadOk) failures.push('copy30: clipboard head mismatch');
        if (!copyMidOk) failures.push('copy30: clipboard middle mismatch');
        if (!copyTailOk) failures.push('copy30: clipboard tail mismatch');
      }
      if (!(copyLongTasks === 0)) {
        failures.push(`copy30: copy window had long tasks (longTasks=${copyLongTasks}, durations=${JSON.stringify(copyWindow.longTaskDurations ?? [])})`);
      }
      await h.p.probeTextForTest({ op: 'clearSelection' });
    }

    // Edge drag DOM-row independence (large DOM then small DOM).
    await h.probe.send('textPerfReset', {});
    const edgeLarge = (await h.probe.send('textEdgeDrag', { count: 10, xMode: 'scrollbar', pressLine: 0 })) as Record<string, any>;
    await h.p.probeTextForTest({ op: 'clearSelection' });
    await h.probe.send('textScrollTo', { scrollTop: 0, scrollLeft: 0, render: true });
    await h.probe.send('textPerfReset', {});
    const edgeSmall = (await h.probe.send('textEdgeDrag', { count: 10, xMode: 'scrollbar', pressLine: 0 })) as Record<string, any>;
    console.log(
      `T12b-MEASURE|iso-select|edge|largeRows=${edgeLarge.domRows}|largeGbrPerMove=${edgeLarge.gbrPerMove}|largeP95=${edgeLarge.moveP95}|smallRows=${edgeSmall.domRows}|smallGbrPerMove=${edgeSmall.gbrPerMove}|smallP95=${edgeSmall.moveP95}`,
    );
    if (!(Number(edgeLarge.gbrPerMove) <= 6)) failures.push(`edge drag gbr/move ${edgeLarge.gbrPerMove} > 6`);
    if (Math.abs(Number(edgeLarge.gbrPerMove) - Number(edgeSmall.gbrPerMove)) > 1) {
      failures.push(`edge drag gbr/move depends on DOM rows: large=${edgeLarge.gbrPerMove} small=${edgeSmall.gbrPerMove}`);
    }

    // Selection survives a slice-reply rebuild of the endpoint row (item 9).
    await h.p.probeTextForTest({ op: 'clearSelection' });
    await h.probe.send('textScrollTo', { scrollTop: 0, scrollLeft: 0, render: true });
    const rebuild = (await h.probe.send('textSliceSelectionRebuild', {
      line: 0,
      selLen: 120,
      scrollDelta: 2200,
      timeoutMs: 5000,
    })) as Record<string, any>;
    console.log(
      `T12b-MEASURE|iso-select|sliceRebuild|rebuilt=${rebuild.rebuilt}|selCollapsed=${rebuild.selCollapsed}|selLen=${rebuild.selTextLen}|sliceBefore=${JSON.stringify(rebuild.sliceBefore)}|sliceAfter=${JSON.stringify(rebuild.sliceAfter)}|rev=${rebuild.sliceRevBefore}->${rebuild.sliceRevAfter}|replies=${rebuild.repliesBefore}->${rebuild.repliesAfter}|diag=${JSON.stringify({ rb: rebuild.selRangeBefore, ra: rebuild.selRangeAfterScrollRender, rc: rebuild.selCollapsedAfterScrollRender, first: rebuild.firstRebuild, ca: rebuild.capturedAfter })}`,
    );
    if (!rebuild.rebuilt) failures.push('slice-selection rebuild: no slice reply rebuilt the row while selected');
    if (rebuild.selCollapsed === true || Number(rebuild.selTextLen) <= 0) {
      failures.push(`slice-selection rebuild: selection collapsed/lost (collapsed=${rebuild.selCollapsed}, len=${rebuild.selTextLen})`);
    }
    const cb = rebuild.capturedBefore as any;
    const ca = rebuild.capturedAfter as any;
    if (
      !cb ||
      !ca ||
      cb.anchorLine !== ca.anchorLine ||
      cb.focusLine !== ca.focusLine ||
      cb.anchorChar !== ca.anchorChar ||
      cb.focusChar !== ca.focusChar
    ) {
      failures.push(`slice-selection rebuild: endpoints moved (${JSON.stringify(cb)} -> ${JSON.stringify(ca)})`);
    }

    // Copy from the visible slice start must NOT pull in the hidden prefix (item 7).
    await h.p.probeTextForTest({ op: 'clearSelection' });
    const midScroll = (await h.probe.send('textScrollTo', {
      scrollTop: 5200,
      scrollLeft: 0,
      render: true,
    })) as Record<string, any>;
    const midAudit = midScroll.audit as Record<string, any>;
    const midWp = await h.probe.send('waitPainted', { timeoutMs: 5000, minCoveragePct: 95, requireLine: 0 });
    const row0 = ((midWp.audit as Record<string, any>).rows as any[]).find((r) => r.line === 0);
    if (!row0 || !row0.sliced || !(Number(row0.sliceStart) > 0)) {
      failures.push(`copy-prefix setup: row0 must be a mid slice with sliceStart>0 (${JSON.stringify(row0)})`);
    } else {
      const sliceStart = Number(row0.sliceStart);
      const from = sliceStart;
      const to = sliceStart + 300;
      await h.p.probeTextForTest({ op: 'selectRange', fromLine: 0, fromChar: from, toLine: 0, toChar: to });
      const copyInfo = await h.probe.send('textCopy', {});
      let clip = '';
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        try {
          clip = await vscode.env.clipboard.readText();
        } catch {
          clip = '';
        }
        if (clip.length === 300) break;
        await sleep(30);
      }
      const expected = t12bExpectedFileRange(fx.sliced, from, 300);
      console.log(
        `T12b-MEASURE|iso-select|copyPrefix|sliceStart=${sliceStart}|from=${from}|clipLen=${clip.length}|expectedLen=300|textOk=${clip === expected}|execOk=${String(copyInfo.execOk)}`,
      );
      if (clip.length !== 300) failures.push(`copy from slice start copied ${clip.length} chars (expected 300; must not pull hidden prefix)`);
      else if (clip !== expected) failures.push('copy from slice start content mismatch');
      // Selecting from true line start (top slice) carries the prefix up to focus.
      await h.probe.send('textScrollTo', { scrollTop: 0, scrollLeft: 0, render: true });
      await h.probe.send('waitPainted', { timeoutMs: 4000, minCoveragePct: 95, requireLine: 0 });
      await h.p.probeTextForTest({ op: 'selectRange', fromLine: 0, fromChar: 0, toLine: 0, toChar: 480 });
      await h.probe.send('textCopy', {});
      let clipHead = '';
      const deadline2 = Date.now() + 3000;
      while (Date.now() < deadline2) {
        try {
          clipHead = await vscode.env.clipboard.readText();
        } catch {
          clipHead = '';
        }
        if (clipHead.length === 480) break;
        await sleep(30);
      }
      const expectedHead = t12bExpectedFileRange(fx.sliced, 0, 480);
      console.log(
        `T12b-MEASURE|iso-select|copyHead|toChar=480|clipLen=${clipHead.length}|textOk=${clipHead === expectedHead}`,
      );
      if (clipHead.length !== 480) failures.push(`copy from line start copied ${clipHead.length} chars (expected 480)`);
      else if (clipHead !== expectedHead) failures.push('copy from line start content mismatch');
      await h.p.probeTextForTest({ op: 'clearSelection' });
    }

    // Ctrl+C inside the focused search dialog input must not be hijacked.
    await h.probe.send('openSearchDialog', {});
    await h.p.probeTextForTest({ op: 'selectRange', fromLine: 0, fromChar: 0, toLine: 0, toChar: 20 });
    try {
      await vscode.env.clipboard.writeText('sentinel-copy-guard');
    } catch {
      /* ignore */
    }
    const guard = (await h.probe.send('copyGuard', {})) as Record<string, any>;
    let guardClip = '';
    try {
      guardClip = await vscode.env.clipboard.readText();
    } catch {
      guardClip = '';
    }
    await h.probe.send('closeDialog', {});
    console.log(
      `T12b-MEASURE|iso-select|copyGuard|prevented=${String(guard.prevented)}|activeInDialog=${String(guard.activeInDialog)}|activeTag=${guard.activeTag}|clipUnchanged=${guardClip === 'sentinel-copy-guard'}`,
    );
    if (guard.prevented !== false) failures.push('Ctrl+C in the search dialog input was hijacked by the viewer copy handler');
    if (guardClip !== 'sentinel-copy-guard') failures.push('Ctrl+C in the search dialog input changed the clipboard');

    // Host copy failure surfaces a toast (no unhandled rejection).
    await h.p.probeTextForTest({ op: 'clearSelection' });
    await h.probe.send('textScrollTo', { scrollTop: 0, scrollLeft: 0, render: true });
    await h.probe.send('waitPainted', { timeoutMs: 4000, minCoveragePct: 95, requireLine: 0 });
    await h.p.probeTextForTest({ op: 'selectRange', fromLine: 0, fromChar: 5, toLine: 0, toChar: 25 });
    const rawIdx = (h.p as unknown as { indexer?: { getLineSlice?: (...a: unknown[]) => Promise<unknown> } }).indexer;
    const origSlice = rawIdx?.getLineSlice;
    if (rawIdx && origSlice) {
      rawIdx.getLineSlice = async () => {
        throw new Error('injected-copy-failure');
      };
      try {
        await h.probe.send('textCopy', {});
        let toast: Record<string, any> = { text: '', count: 0 };
        const tDeadline = Date.now() + 2000;
        while (Date.now() < tDeadline) {
          toast = (await h.probe.send('toastState', {})) as Record<string, any>;
          if (/copy failed|复制失败/i.test(latestToastText(toast))) break;
          await sleep(30);
        }
        const failToastText = latestToastText(toast);
        console.log(`T12b-MEASURE|iso-select|copyFailToast|toastShown=${/copy failed|复制失败/i.test(failToastText)}|text=${JSON.stringify(failToastText.slice(0, 80))}`);
        if (!/copy failed|复制失败/i.test(failToastText)) failures.push(`copy failure toast not shown (toast="${failToastText}")`);
      } finally {
        rawIdx.getLineSlice = origSlice;
      }
    } else {
      failures.push('copy failure test: panel.indexer.getLineSlice not reachable');
    }

    // > cap truncation surfaces a toast (test-only lowered cap).
    const rawPanel = h.p as unknown as {
      setCopyCapForTest?: (n: number) => void;
      indexer?: { getLineSlice?: (...a: unknown[]) => Promise<unknown> };
    };
    if (typeof rawPanel.setCopyCapForTest === 'function') {
      await h.p.probeTextForTest({ op: 'selectRange', fromLine: 0, fromChar: 5, toLine: 0, toChar: 25 });
      rawPanel.setCopyCapForTest(16);
      try {
        await h.probe.send('textCopy', {});
        let toast: Record<string, any> = { text: '', count: 0 };
        const tDeadline = Date.now() + 2000;
        while (Date.now() < tDeadline) {
          toast = (await h.probe.send('toastState', {})) as Record<string, any>;
          if (/copy cap|复制上限/i.test(latestToastText(toast))) break;
          await sleep(30);
        }
        const capToastText = latestToastText(toast);
        console.log(`T12b-MEASURE|iso-select|copyTruncToast|toastShown=${/copy cap|复制上限/i.test(capToastText)}|text=${JSON.stringify(capToastText.slice(0, 80))}`);
        if (!/copy cap|复制上限/i.test(capToastText)) failures.push(`copy truncation toast not shown (toast="${capToastText}")`);
      } finally {
        rawPanel.setCopyCapForTest(0);
      }
    } else {
      failures.push('copy truncation test: setCopyCapForTest hook unavailable');
    }

    // Panel move refreshes the cached viewport geometry on pointerdown.
    const vmove = (await h.probe.send('viewportMove', {})) as Record<string, any>;
    console.log(
      `T12b-MEASURE|iso-select|viewportMove|deltaTop=${vmove.deltaTop}|cachedBefore=${JSON.stringify(vmove.cachedBefore)}|cachedAfter=${JSON.stringify(vmove.cachedAfter)}|refreshed=${String(vmove.refreshed)}`,
    );
    if (vmove.refreshed !== true) failures.push(`viewport cache not refreshed after panel move (${JSON.stringify(vmove)})`);

    // D3: repeat the same drag measurement at the end of this session in the
    // same process: if render p95 does not grow, the en/zh difference is a
    // cross-run environment effect, not per-process state accumulation.
    await h.probe.send('textPerfReset', {});
    const grow2Attempts: Record<string, any>[] = [];
    let grow2 = (await h.probe.send('textDragGrow', {
      startLine: 0,
      startChar: 8,
      targetCount: 30,
      xMode: 'scrollbar',
    })) as Record<string, any>;
    grow2Attempts.push(grow2);
    for (let attempt = 0; attempt < 2 && Number(grow2.rearmed) > 0; attempt++) {
      grow2 = (await h.probe.send('textDragGrow', {
        startLine: 0,
        startChar: 8,
        targetCount: 30,
        xMode: 'scrollbar',
      })) as Record<string, any>;
      grow2Attempts.push(grow2);
    }
    t12bLogGrowAttempts('dragGrow2', grow2Attempts);
    console.log(
      `T12b-MEASURE|iso-select|dragGrow2|renders=${grow2.renderCount}|renderP95=${grow2.renderP95}|renderMax=${grow2.renderMax}|frameWorkP95=${grow2.frameWorkP95}|frameIntervalP95=${grow2.frameIntervalP95}|frameIntervalMax=${grow2.frameIntervalMax}|intervalSamples=${grow2.frames}|layoutReads=${grow2.layoutReadsDuringRender}|selLen=${grow2.selTextLen}|interrupted=${grow2.interrupted}|stages=${JSON.stringify(grow2.stages)}|diag=${JSON.stringify(grow2.diag)}`,
    );
  } finally {
    await closeT12b(h);
    try {
      await vscode.env.clipboard.writeText(origClip);
    } catch {
      /* ignore */
    }
  }
  return { failures, renderRef };
}

async function runT12bNewFullLine(fx: T12bFixtures): Promise<{ failures: string[] }> {
  const failures: string[] = [];
  let origClip = '';
  try {
    origClip = await vscode.env.clipboard.readText();
  } catch {
    /* ignore */
  }
  try {
    for (const spec of [
      { name: 'full-1m.bin', file: fx.full1m, contentLen: fx.full1mLen },
      { name: 'full-16m.bin', file: fx.full16m, contentLen: fx.full16mLen },
    ]) {
      const label = spec.name;
      const contentLen = spec.contentLen;
      const expHead = t12bExpectedFileRange(spec.file, 0, 64);
      const expTail = t12bExpectedFileRange(spec.file, contentLen - 64, 64);
      const tOpen = Date.now();
      const h = await openT12bPanel(spec.file);
      try {
        h.p.reveal();
        const { wp, tl, wallMs } = await t12bWaitFirstPaint(h.probe, tOpen);
        const a = wp.audit as Record<string, any>;
        const snap = (await h.p.probeTextForTest({ op: 'snapshot' })) as unknown as Record<string, any>;
        const row0p = (snap.rows as any[] | undefined)?.find((r) => r.line === 0);
        const preLt = t12bPrePaintLongTasks(tl);
        console.log(
          `T12b-MEASURE|full-line|${label}|firstPaintMs=${wallMs}|webviewFirstFillMs=${tl.firstFillMs}|coverage=${a.coveragePct}|gaps=${a.gaps.length}|noTextPts=${a.noTextPoints}|maxChars=${snap.maxChars}|row0TextLen=${row0p?.textLen}|row0Sliced=${row0p?.sliced}|row0EntryTotal=${row0p?.entryTotal}|row0Height=${row0p?.boxH}|suffixCount=${snap.suffixCount}|lineCacheChars=${snap.lineCacheChars}|longTasksPrePaint=${preLt.length}`,
        );
        if (!wp.ok) failures.push(`${label} first screen not filled: coverage=${a.coveragePct} gaps=${JSON.stringify(a.gaps)} blank=${JSON.stringify(a.blankPoints)}`);
        if (!(wallMs >= 0 && wallMs <= 300)) failures.push(`${label} first paint ${wallMs}ms > 300ms`);
        if (preLt.length > 0) failures.push(`${label} first paint had long tasks (${t12bLongTaskSummary(preLt)})`);
        if (!(snap.maxChars === 0)) failures.push(`${label} maxChars=${snap.maxChars} (expected 0 = unlimited)`);
        if (!row0p) failures.push(`${label} line 0 row missing from snapshot`);
        else {
          if (!(row0p.entryTotal === contentLen)) failures.push(`${label} line 0 entryTotal=${row0p.entryTotal} (expected ${contentLen})`);
          if (!(row0p.sliced === true)) failures.push(`${label} line 0 must be sliced (sliced=${row0p.sliced})`);
          if (!(row0p.textLen > 0 && row0p.textLen < contentLen)) failures.push(`${label} line 0 DOM textLen=${row0p.textLen} must be a bounded slice`);
        }
        if (!(snap.suffixCount === 0)) failures.push(`${label} truncation suffix spans=${snap.suffixCount} (expected 0)`);
        if (!(Number(snap.lineCacheChars) >= 0 && Number(snap.lineCacheChars) <= 12 * 1024 * 1024)) {
          failures.push(`${label} lineCacheChars=${snap.lineCacheChars} over budget`);
        }

        // D6-d: real ClipboardEvent('copy') on a selection inside the sliced row
        // must be routed through the production copy handler (host expansion).
        if (label === 'full-1m.bin') {
          try {
            await vscode.env.clipboard.writeText('copy-event-sentinel');
          } catch {
            /* ignore */
          }
          await h.p.probeTextForTest({ op: 'selectRange', fromLine: 0, fromChar: 5, toLine: 0, toChar: 25 });
          const cev = (await h.probe.send('dispatchCopyEvent', { target: 'body' })) as Record<string, any>;
          let clipEv = '';
          const evDeadline = Date.now() + 3000;
          while (Date.now() < evDeadline) {
            try {
              clipEv = await vscode.env.clipboard.readText();
            } catch {
              clipEv = '';
            }
            if (clipEv.length === 20) break;
            await sleep(30);
          }
          const expEv = t12bExpectedFileRange(spec.file, 5, 20);
          const evTextOk = clipEv === expEv;
          console.log(
            `T12b-MEASURE|full-line|${label}|copyEventSliced|prevented=${String(cev.prevented)}|hasClipboardData=${String(cev.hasClipboardData)}|clipboardDataAfter=${JSON.stringify(String(cev.after ?? ''))}|clipLen=${clipEv.length}|textOk=${String(evTextOk)}`,
          );
          if (cev.prevented !== true) failures.push(`${label} copy event on sliced selection was not routed through the host copy handler`);
          if (!evTextOk) failures.push(`${label} copy event sliced clipboard mismatch (len=${clipEv.length}, expected 20)`);
          await h.p.probeTextForTest({ op: 'clearSelection' });
        }

        // Async frame/paint scroll measurement inside the huge sliced row.
        const fullScrollTopBefore = await t12bReadScrollTop(h);
        await h.probe.send('textPerfReset', {});
        const fullScrollSteps = 16;
        const fullScrollDelta = 400;
        const scroll = (await h.probe.send('textScrollSteps', { n: fullScrollSteps, delta: fullScrollDelta })) as Record<string, any>;
        const fullScrollTopAfter = await t12bReadScrollTop(h);
        const fullScrollTopDelta = fullScrollTopAfter - fullScrollTopBefore;
        const fullIntervalSamples = Number(scroll.frames);
        console.log(
          `T12b-MEASURE|full-line|${label}|scroll|steps=${fullScrollSteps}|delta=${fullScrollDelta}|renders=${scroll.renderCount}|scrollTopBefore=${fullScrollTopBefore}|scrollTopAfter=${fullScrollTopAfter}|scrollTopDelta=${fullScrollTopDelta}|intervalSamples=${fullIntervalSamples}|renderP95=${scroll.renderP95}|renderMax=${scroll.renderMax}|frameWorkP95=${scroll.frameWorkP95}|frameWorkMax=${scroll.frameWorkMax}|frameIntervalP95=${scroll.frameIntervalP95}|frameIntervalMax=${scroll.frameIntervalMax}|layoutReads=${scroll.layoutReadsDuringRender}|longTasks=${scroll.longTasks}|elapsedMs=${scroll.elapsedMs}`,
        );
        if (!(Number(scroll.renderCount) >= fullScrollSteps)) failures.push(`${label} scroll rendered ${scroll.renderCount} times < ${fullScrollSteps} steps`);
        if (!(fullIntervalSamples >= fullScrollSteps - 1)) {
          failures.push(`${label} scroll intervalSamples=${fullIntervalSamples} < steps-1=${fullScrollSteps - 1} (too few active frame samples)`);
        }
        const fullMinScrollDelta = 0.9 * fullScrollSteps * fullScrollDelta;
        if (!(fullScrollTopDelta >= fullMinScrollDelta)) {
          failures.push(
            `${label} scroll scrollTop delta ${fullScrollTopDelta}px < ${fullMinScrollDelta.toFixed(1)}px (0.9 x ${fullScrollSteps} x ${fullScrollDelta}px; before=${fullScrollTopBefore} after=${fullScrollTopAfter})`,
          );
        }
        if (!(Number(scroll.renderP95) <= 16)) failures.push(`${label} scroll render p95 ${scroll.renderP95}ms > 16ms`);
        if (!(Number(scroll.frameWorkP95) <= 16)) failures.push(`${label} scroll frame work p95 ${scroll.frameWorkP95}ms > 16ms`);
        if (!(Number(scroll.frameIntervalP95) <= FRAME_INTERVAL_P95_BUDGET_MS)) {
          failures.push(`${label} scroll frame interval p95 ${scroll.frameIntervalP95}ms > ${FRAME_INTERVAL_P95_BUDGET_MS}ms`);
        }
        if (!(Number(scroll.frameIntervalMax) <= FRAME_INTERVAL_MAX_JANK_MS)) {
          failures.push(`${label} scroll frame interval max ${scroll.frameIntervalMax}ms > ${FRAME_INTERVAL_MAX_JANK_MS}ms`);
        }
        if (!(Number(scroll.longTasks) === 0)) failures.push(`${label} scroll had long tasks ${JSON.stringify(scroll.longTaskDurations)}`);

        // Drag selection on the genuinely sliced huge row.
        await h.probe.send('textPerfReset', {});
        const sdrag = (await h.probe.send('textSlicedDrag', { line: 0, steps: 12, delta: 280 })) as Record<string, any>;
        console.log(
          `T12b-MEASURE|full-line|${label}|drag|steps=${sdrag.steps}|renders=${sdrag.renderCount}|renderP95=${sdrag.renderP95}|frameWorkP95=${sdrag.frameWorkP95}|frameIntervalP95=${sdrag.frameIntervalP95}|frameIntervalMax=${sdrag.frameIntervalMax}|layoutReads=${sdrag.layoutReadsDuringRender}|longTasks=${sdrag.longTasks}|domRows=${sdrag.domRows}|selLen=${sdrag.selTextLen}|selCollapsed=${String(sdrag.selCollapsed)}|slicedSel=${sdrag.slicedLinesInSelection}|rearmed=${sdrag.rearmed}|interrupted=${sdrag.interrupted}|intervalSamples=${sdrag.intervalSamples}|waitFramesMax=${sdrag.waitFramesMax}|waitMsMax=${sdrag.waitMsMax}|waitFramesTotal=${sdrag.waitFramesTotal}|waitMsTotal=${sdrag.waitMsTotal}|waitTimeouts=${sdrag.waitTimeouts}|elapsedMs=${sdrag.elapsedMs}`,
        );
        if (!(Number(sdrag.intervalSamples) >= Number(sdrag.steps) - 1)) {
          failures.push(`${label} drag intervalSamples=${sdrag.intervalSamples} < steps-1=${Number(sdrag.steps) - 1} (too few active frame samples)`);
        }
        // D2: slice-coverage feed waits are excluded from active frame
        // intervals and bounded separately (hard ceilings, not thresholds).
        if (!(Number(sdrag.waitTimeouts) === 0)) {
          failures.push(`${label} slice-coverage wait timed out ${sdrag.waitTimeouts}x (waitFramesMax=${sdrag.waitFramesMax})`);
        }
        if (!(Number(sdrag.waitMsMax) <= T12B_WAIT_MS_MAX)) {
          failures.push(`${label} slice-coverage wait max ${sdrag.waitMsMax}ms > ${T12B_WAIT_MS_MAX}ms`);
        }
        if (!(Number(sdrag.waitFramesMax) <= T12B_WAIT_FRAMES_MAX)) {
          failures.push(`${label} slice-coverage wait frames max ${sdrag.waitFramesMax} > ${T12B_WAIT_FRAMES_MAX}`);
        }
        if (!(Number(sdrag.steps) >= 10)) failures.push(`${label} sliced drag steps=${sdrag.steps} < 10`);
        if (!(Number(sdrag.slicedLinesInSelection) >= 1)) failures.push(`${label} drag selection not on a sliced row`);
        // T12b P1-6: rearmed must be a reported, finite counter (real blur
        // re-arms are legitimate; non-blur deactivation fails below).
        if (!(Number.isFinite(Number(sdrag.rearmed)) && Number(sdrag.rearmed) >= 0)) {
          failures.push(`${label} sliced drag rearmed field missing/invalid (${String(sdrag.rearmed)})`);
        }
        // T12b P1-6: retained runs hold ~19,300 chars (12 steps × 280px ≈ 176
        // visual lines); the old `> 0` assert let a collapsed selLen=5 outlier
        // pass. A real (non-blur) interruption must surface, not be re-armed away.
        if (sdrag.selCollapsed === true || !(Number(sdrag.selTextLen) >= 19000)) {
          failures.push(`${label} sliced drag selection collapsed/too small: selLen=${sdrag.selTextLen} (expected >= 19000, collapsed=${sdrag.selCollapsed})`);
        }
        if (Number(sdrag.interrupted) !== 0) {
          failures.push(`${label} sliced drag interrupted ${sdrag.interrupted}x outside a window blur (rearmed=${sdrag.rearmed})`);
        }
        if (!(Number(sdrag.renderCount) >= 1)) failures.push(`${label} sliced drag produced no renders`);
        if (!(Number(sdrag.renderP95) <= 16)) failures.push(`${label} drag render p95 ${sdrag.renderP95}ms > 16ms`);
        if (!(Number(sdrag.frameWorkP95) <= 16)) failures.push(`${label} drag frame work p95 ${sdrag.frameWorkP95}ms > 16ms`);
        if (!(Number(sdrag.frameIntervalP95) <= FRAME_INTERVAL_P95_BUDGET_MS)) {
          failures.push(`${label} drag frame interval p95 ${sdrag.frameIntervalP95}ms > ${FRAME_INTERVAL_P95_BUDGET_MS}ms`);
        }
        if (!(Number(sdrag.frameIntervalMax) <= FRAME_INTERVAL_MAX_JANK_MS)) {
          failures.push(`${label} drag frame interval max ${sdrag.frameIntervalMax}ms > ${FRAME_INTERVAL_MAX_JANK_MS}ms`);
        }
        if (!(Number(sdrag.longTasks) === 0)) failures.push(`${label} drag had long tasks ${JSON.stringify(sdrag.longTaskDurations)}`);
        await h.p.probeTextForTest({ op: 'clearSelection' });

        // D2 minimal repro: inject a 40ms host slice-reply delay and re-run the
        // same 16MB drag. First scroll deep inside line 0 so the previously
        // cached [0..] slice no longer covers the drag band — otherwise the
        // delayed drag reuses that cached slice and never waits for a reply.
        if (label === 'full-16m.bin') {
          const sliceCallsBeforeDelay = h.ctl.calls.slice;
          h.ctl.sliceDelayMs = 40;
          h.ctl.sliceDelayOnce = false;
          await h.probe.send('textScrollTo', { scrollTop: 100000, scrollLeft: 0 });
          await h.probe.send('waitPainted', { timeoutMs: 3000, minCoveragePct: 95, requireLine: 0 });
          await h.probe.send('textPerfReset', {});
          const ddrag = (await h.probe.send('textSlicedDrag', { line: 0, steps: 12, delta: 280 })) as Record<string, any>;
          h.ctl.sliceDelayMs = 0;
          const sliceCallsAfterDelay = h.ctl.calls.slice;
          console.log(
            `T12b-MEASURE|full-line|${label}|dragDelay|delayMs=40|sliceCalls=${sliceCallsAfterDelay - sliceCallsBeforeDelay}|steps=${ddrag.steps}|renderP95=${ddrag.renderP95}|frameWorkP95=${ddrag.frameWorkP95}|frameIntervalP95=${ddrag.frameIntervalP95}|frameIntervalMax=${ddrag.frameIntervalMax}|frameIntervalAllP95=${ddrag.frameIntervalAllP95}|frameIntervalAllMax=${ddrag.frameIntervalAllMax}|intervalSamples=${ddrag.intervalSamples}|layoutReads=${ddrag.layoutReadsDuringRender}|longTasks=${ddrag.longTasks}|waitFramesMax=${ddrag.waitFramesMax}|waitMsMax=${ddrag.waitMsMax}|waitFramesTotal=${ddrag.waitFramesTotal}|waitMsTotal=${ddrag.waitMsTotal}|waitTimeouts=${ddrag.waitTimeouts}|selLen=${ddrag.selTextLen}|selCollapsed=${String(ddrag.selCollapsed)}`,
          );
          await h.p.probeTextForTest({ op: 'clearSelection' });
        }

        // Mid-row bands: no blank gaps/blank points.
        const initAudit = (await h.probe.send('visibleAudit', {})) as Record<string, any>;
        const row0Init = (initAudit.rows as any[]).find((r) => r.line === 0);
        const rowH0 = Number(row0Init?.boxH ?? 0);
        let midWorst = 0;
        let midBlank = 0;
        for (const frac of [0.25, 0.5, 0.75]) {
          await h.probe.send('textScrollTo', { scrollTop: Math.max(0, rowH0 * frac), scrollLeft: 0, render: true });
          const mw = (await h.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 })) as Record<string, any>;
          const ma = mw.audit as Record<string, any>;
          midWorst = Math.max(midWorst, Number(ma.gaps?.length ?? 0));
          midBlank = Math.max(midBlank, Number(ma.noTextPoints ?? 0));
          if (!mw.ok) failures.push(`${label} mid ${frac} not filled: coverage=${ma.coveragePct} gaps=${JSON.stringify(ma.gaps)} blank=${ma.noTextPoints}`);
        }
        console.log(
          `T12b-MEASURE|full-line|${label}|mid|rowH=${Math.round(rowH0)}|worstGaps=${midWorst}|worstNoTextPts=${midBlank}`,
        );
        if (midWorst > 0) failures.push(`${label} mid scroll had blank bands (gaps=${midWorst})`);
        if (midBlank > 0) failures.push(`${label} mid scroll had ${midBlank} blank sample points`);

        // Row bottom + following row visible; tail slice aligned to the row box.
        const viewportH = Number((initAudit.viewport as any)?.height ?? 0);
        await h.probe.send('textScrollTo', {
          scrollTop: Math.max(0, rowH0 - Math.max(80, Math.floor(viewportH * 0.35))),
          scrollLeft: 0,
          render: true,
        });
        const bw = (await h.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 })) as Record<string, any>;
        const ba = bw.audit as Record<string, any>;
        const brow0 = (ba.rows as any[]).find((r) => r.line === 0);
        const brow1 = (ba.rows as any[]).find((r) => r.line === 1);
        const btSnap = (await h.p.probeTextForTest({ op: 'snapshot' })) as unknown as Record<string, any>;
        const btRow0 = (btSnap.rows as any[] | undefined)?.find((r) => r.line === 0);
        const tailOk = typeof btRow0?.textTail === 'string' && btRow0.textTail.includes(expTail.slice(-24));
        console.log(
          `T12b-MEASURE|full-line|${label}|tail|ok=${String(bw.ok)}|coverage=${ba.coveragePct}|gaps=${(ba.gaps as any[]).length}|firstLine=${ba.firstLine}|row0Tail=${String(brow0?.isTail)}|sliceStart=${brow0?.sliceStart}|sliceEnd=${brow0?.sliceEnd}|total=${brow0?.total}|tailGapPx=${brow0?.tailGapPx}|overflow=${brow0?.overflowTopPx}/${brow0?.overflowBottomPx}|row1Visible=${String(!!brow1)}|tailTextOk=${String(tailOk)}`,
        );
        if (!bw.ok) failures.push(`${label} row-bottom not filled: coverage=${ba.coveragePct} gaps=${JSON.stringify(ba.gaps)} blank=${JSON.stringify(ba.blankPoints)}`);
        if (!brow0 || brow0.isTail !== true) failures.push(`${label} row-bottom slice is not the tail slice`);
        if (!brow0 || Math.abs(Number(brow0.tailGapPx ?? 999)) > 2) failures.push(`${label} tail slice gap ${brow0?.tailGapPx}px (expected ~0, must not overflow/leave gap)`);
        if (brow0 && (Number(brow0.overflowTopPx) > 1 || Number(brow0.overflowBottomPx) > 1)) {
          failures.push(`${label} tail slice overflows row box (top=${brow0.overflowTopPx}, bottom=${brow0.overflowBottomPx})`);
        }
        if (!brow1) failures.push(`${label} following row not rendered at the bottom of the huge row`);
        if (!tailOk) failures.push(`${label} tail text not visible at row bottom`);
        if (ba.rows && (ba.rows as any[]).some((r) => r.line === 0 && Number(r.tailGapPx ?? 999) > 2)) {
          failures.push(`${label} tail row gap >2px`);
        }

        // D6-d: multi-line selection including the sliced tail row copies exact
        // file content (no hint text); normal-row copy event is not hijacked.
        {
          const sliceStart0 = Number(brow0?.sliceStart ?? -1);
          if (sliceStart0 > 0 && brow1) {
            await h.p.probeTextForTest({ op: 'selectRange', fromLine: 0, fromChar: sliceStart0, toLine: 1, toChar: 5 });
            await h.probe.send('textCopy', {});
            const expLen = contentLen - sliceStart0 + 1 + 5;
            let multiClip = '';
            const mdlDeadline = Date.now() + 6000;
            while (Date.now() < mdlDeadline) {
              try {
                multiClip = await vscode.env.clipboard.readText();
              } catch {
                multiClip = '';
              }
              if (multiClip.length === expLen) break;
              await sleep(60);
            }
            const expMulti = t12bExpectedFileRange(spec.file, sliceStart0, expLen);
            const midAt = Math.floor(expLen / 2);
            const mHead = multiClip.slice(0, 32) === expMulti.slice(0, 32);
            const mMid = multiClip.slice(midAt, midAt + 32) === expMulti.slice(midAt, midAt + 32);
            const mTail = multiClip.slice(-32) === expMulti.slice(-32);
            const hintFree = !/\(\+\d+ more\)|还有 \d+ 字符/.test(multiClip);
            console.log(
              `T12b-MEASURE|full-line|${label}|copyEventMulti|fromSliceStart=${sliceStart0}|clipLen=${multiClip.length}|expected=${expLen}|headOk=${String(mHead)}|midOk=${String(mMid)}|tailOk=${String(mTail)}|hintFree=${String(hintFree)}`,
            );
            if (!(multiClip.length === expLen && mHead && mMid && mTail && hintFree)) {
              failures.push(`${label} multi-line copy with sliced row mismatch (len=${multiClip.length}, expected=${expLen}, hintFree=${hintFree})`);
            }
          } else {
            failures.push(`${label} multi-line copy setup missing (sliceStart=${sliceStart0}, row1=${!!brow1})`);
          }
          try {
            await vscode.env.clipboard.writeText('copy-event-normal-sentinel');
          } catch {
            /* ignore */
          }
          await h.p.probeTextForTest({ op: 'selectRange', fromLine: 1, fromChar: 0, toLine: 1, toChar: 5 });
          const nev = (await h.probe.send('dispatchCopyEvent', { target: 'body' })) as Record<string, any>;
          await sleep(250);
          let normClip = '';
          try {
            normClip = await vscode.env.clipboard.readText();
          } catch {
            normClip = '';
          }
          console.log(
            `T12b-MEASURE|full-line|${label}|copyEventNormal|prevented=${String(nev.prevented)}|hasClipboardData=${String(nev.hasClipboardData)}|clipboardDataAfter=${JSON.stringify(String(nev.after ?? ''))}|clipUnchanged=${String(normClip === 'copy-event-normal-sentinel')}`,
          );
          if (nev.prevented !== false) failures.push(`${label} copy event on normal row was hijacked (prevented=${nev.prevented})`);
          if (normClip !== 'copy-event-normal-sentinel') failures.push(`${label} copy event on normal row changed the clipboard`);
          await h.p.probeTextForTest({ op: 'clearSelection' });
        }

        // Ctrl+C copies the complete line (head/tail verified).
        await h.probe.send('textScrollTo', { scrollTop: 0, scrollLeft: 0, render: true });
        await h.probe.send('waitPainted', { timeoutMs: 5000, minCoveragePct: 95, requireLine: 0 });
        await h.p.probeTextForTest({ op: 'selectRange', fromLine: 0, fromChar: 0, toLine: 0, toChar: contentLen });
        const copyInfo = await h.probe.send('textCopy', {});
        let clip = '';
        const copyStart = Date.now();
        const copyDeadline = copyStart + 15000;
        while (Date.now() < copyDeadline) {
          try {
            clip = await vscode.env.clipboard.readText();
          } catch {
            clip = '';
          }
          if (clip.length === contentLen) break;
          await sleep(80);
        }
        const copyMs = Date.now() - copyStart;
        const okLen = clip.length === contentLen;
        const okHead = okLen && clip.slice(0, 64) === expHead;
        const midAt = Math.floor(contentLen / 2);
        const okMid = okLen && clip.slice(midAt, midAt + 64) === t12bExpectedFileRange(spec.file, midAt, 64);
        const okTail = okLen && clip.slice(contentLen - 64) === expTail;
        console.log(
          `T12b-MEASURE|full-line|${label}|copy|execOk=${String(copyInfo.execOk)}|clipLen=${clip.length}|expected=${contentLen}|ms=${copyMs}|headOk=${okHead}|midOk=${okMid}|tailOk=${okTail}`,
        );
        if (!okLen) failures.push(`${label} Ctrl+C clipboard length=${clip.length} (expected ${contentLen})`);
        else {
          if (!okHead) failures.push(`${label} Ctrl+C clipboard head mismatch`);
          if (!okMid) failures.push(`${label} Ctrl+C clipboard middle mismatch`);
          if (!okTail) failures.push(`${label} Ctrl+C clipboard tail mismatch`);
        }
      } finally {
        await closeT12b(h);
      }
    }

    // ---- T12b P0-3: bottom-scrolled tail slices must not be pulled back to
    // the line top by the anchor restore. Covers a single-line file
    // (totalLines === 1) and a huge LAST line. The isTail/scrollTop pair is
    // asserted in both scroll regimes; compressed-regime bottom blanks remain
    // the documented limitation (README) and are not asserted either way. ----
    {
      const prevWrap = await setGlobalSetting('wordWrap', true);
      try {
        for (const spec of [
          { name: 'solo-30m', file: fx.soloBig, len: fx.soloBigLen, last: 0 },
          { name: 'last-long-30m', file: fx.lastBig, len: fx.lastBigLen, last: fx.lastBigLines - 1 },
        ]) {
          const expTail = t12bExpectedFileRange(spec.file, spec.len - 64, 64);
          const h = await openT12bPanel(spec.file);
          try {
            h.p.reveal();
            // Coverage gate is off: a 60MB line can cross the 8M px wrap
            // spacer cap on narrow test viewports (compressed regime blanks
            // the bottom band — documented limitation); the assertions here
            // are the P0-3 pair (isTail kept + scrollTop not pulled back),
            // which hold in both regimes.
            const wp = (await h.probe.send('waitPainted', { timeoutMs: 8000, minCoveragePct: 0, requireNoText: false, requireLine: spec.last })) as Record<string, any>;
            if (!wp.ok) failures.push(`${spec.name} first paint: last line never rendered`);
            // Jump to the very bottom; the tail slice request lands and the
            // measured correction rewrites the row height right here.
            await h.probe.send('textScrollTo', { scrollTop: Number.MAX_SAFE_INTEGER, scrollLeft: 0, render: true });
            const w1 = (await h.probe.send('waitPainted', { timeoutMs: 8000, minCoveragePct: 0, requireNoText: false, requireLine: spec.last })) as Record<string, any>;
            const row1 = ((w1.audit as Record<string, any>).rows as any[]).find((r) => r.line === spec.last);
            // Let any delayed measured correction land, then re-check position.
            await h.probe.send('visibleAudit', {});
            const w2 = (await h.probe.send('waitPainted', { timeoutMs: 8000, minCoveragePct: 0, requireNoText: false, requireLine: spec.last })) as Record<string, any>;
            const a2 = w2.audit as Record<string, any>;
            const row2 = (a2.rows as any[]).find((r) => r.line === spec.last);
            const snap = (await h.p.probeTextForTest({ op: 'snapshot' })) as unknown as Record<string, any>;
            const srow = (snap.rows as any[] | undefined)?.find((r) => r.line === spec.last);
            const spacerH = Number(snap.spacerH ?? 0);
            const vpH = Number((a2.viewport as any)?.height ?? 0);
            const top2 = Number((a2.viewport as any)?.scrollTop ?? -1);
            const maxScroll = Math.max(0, spacerH - vpH);
            const tailOk = typeof srow?.textTail === 'string' && srow.textTail.includes(expTail.slice(-24));
            console.log(
              `T12b-MEASURE|full-line|tail-anchor|${spec.name}|lastLine=${spec.last}|spacerH=${Math.round(spacerH)}|scrollTop=${Math.round(top2)}|maxScroll=${Math.round(maxScroll)}|isTail=${String(row2?.isTail ?? row1?.isTail)}|tailGapPx=${row2?.tailGapPx ?? row1?.tailGapPx}|tailTextOk=${String(tailOk)}`,
            );
            // Non-compressed premise, made hard (T12b P1-13): these bottom
            // anchors only assert meaningfully in the native regime — a
            // narrower test viewport must fail loudly here, not silently
            // exercise the compressed limitation.
            if (!(spacerH > 0 && spacerH < 8 << 20)) {
              failures.push(`${spec.name} fixture crossed the 8M px wrap spacer cap (spacerH=${Math.round(spacerH)}) — bottom-anchor assertions are only valid non-compressed`);
            }
            if (!row2 && !row1) failures.push(`${spec.name} last-line row missing at the bottom`);
            else if (!((row2 ?? row1).isTail === true)) failures.push(`${spec.name} bottom slice is not the tail slice (isTail=${(row2 ?? row1).isTail})`);
            if (!(top2 >= maxScroll * 0.9)) failures.push(`${spec.name} scrollTop pulled back from the bottom: ${Math.round(top2)} vs maxScroll ${Math.round(maxScroll)}`);
            if (!tailOk) failures.push(`${spec.name} tail text not visible at the bottom`);
          } finally {
            await closeT12b(h);
          }
        }
      } finally {
        await restoreGlobalSetting('wordWrap', prevWrap);
      }
    }

    // ---- T12b P0-2 / P1-10: nowrap compressed regime. The 16MB line's natural
    // width (~134M px) exceeds the 32M px cap; the slice TEXT must scale with
    // the offset (previously slRight=6123px vs viewport right=846px — tail
    // unreachable), before and after a zoom (font metrics must refresh with
    // wrap off). Single 19px row → coverage never reaches 95%: probe without
    // the coverage gate and assert the tail on screen directly. ----
    {
      const prevWrap = await setGlobalSetting('wordWrap', false);
      const h = await openT12bPanel(fx.full16m);
      try {
        h.p.reveal();
        const wp = (await h.probe.send('waitPainted', { timeoutMs: 8000, minCoveragePct: 0, requireNoText: false, requireLine: 0 })) as Record<string, any>;
        if (!wp.ok) failures.push('nowrap-16m first paint: line 0 never rendered');
        const expTail = t12bExpectedFileRange(fx.full16m, fx.full16mLen - 64, 64);
        for (const zoomPx of [0, 20]) {
          const zf = (await h.probe.send('setFontPx', { px: zoomPx })) as Record<string, any>;
          await h.probe.send('textScrollTo', { scrollTop: 0, scrollLeft: Number.MAX_SAFE_INTEGER, render: true });
          const w = (await h.probe.send('waitPainted', { timeoutMs: 8000, minCoveragePct: 0, requireNoText: false, requireLine: 0 })) as Record<string, any>;
          const a = w.audit as Record<string, any>;
          const row = (a.rows as any[]).find((r) => r.line === 0);
          const vp = a.viewport as Record<string, any>;
          const snap = (await h.p.probeTextForTest({ op: 'snapshot' })) as unknown as Record<string, any>;
          const srow = (snap.rows as any[] | undefined)?.find((r) => r.line === 0);
          const tailOk = typeof srow?.textTail === 'string' && srow.textTail.includes(expTail.slice(-24));
          const slLeft = Number(row?.slLeft ?? -1);
          const slRight = Number(row?.slRight ?? -1);
          const onScreen = slRight >= Number(vp.left) && slRight <= Number(vp.right) + 2 && slRight > slLeft;
          console.log(
            `T12b-MEASURE|full-line|nowrap-tail|zoom=${zoomPx}|fontPx=${zf?.applied}|rowFontSize=${srow?.fontSize}|scrollLeft=${Math.round(Number(vp.scrollLeft))}|slLeft=${Math.round(slLeft)}|slRight=${Math.round(slRight)}|viewRight=${Math.round(Number(vp.right))}|isTail=${String(row?.isTail)}|onScreen=${String(onScreen)}|tailTextOk=${String(tailOk)}`,
          );
          if (!row || row.isTail !== true) failures.push(`nowrap-16m zoom=${zoomPx}: right edge does not hold the tail slice (isTail=${row?.isTail})`);
          if (!onScreen) failures.push(`nowrap-16m zoom=${zoomPx}: tail slice off-screen (slLeft=${slLeft}, slRight=${slRight}, viewRight=${vp.right}) — text must scale with the offset (P0-2)`);
          if (!tailOk) failures.push(`nowrap-16m zoom=${zoomPx}: tail text mismatch at the right edge`);
        }
        await h.probe.send('setFontPx', { px: 0 });
      } finally {
        await closeT12b(h);
        await restoreGlobalSetting('wordWrap', prevWrap);
      }
    }

    // ---- Search hit in the undisplayed tail segment of a sliced line (item 8) ----
    {
      const h = await openT12bPanel(fx.full1m);
      try {
        h.p.reveal();
        await h.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 });
        const priv = rawModePrivates(h.p);
        await priv.runSearch!(fx.full1mNeedle, true);
        assert.ok(h.p.getState().hits > 0, 'hit fixture search must find the needle');
        await (h.p as unknown as { requestNextHit?: () => void }).requestNextHit?.();
        const hw = (await h.probe.send('waitPainted', {
          timeoutMs: 6000,
          minCoveragePct: 95,
          requireLine: 0,
          requireSliceChar: fx.full1mNeedlePos,
          requireMark: true,
        })) as Record<string, any>;
        const ha = hw.audit as Record<string, any>;
        const hrow = (ha.rows as any[]).find((r) => r.line === 0);
        console.log(
          `T12b-MEASURE|full-line|hit|ok=${String(hw.ok)}|sliceStart=${hrow?.sliceStart}|sliceEnd=${hrow?.sliceEnd}|hitChar=${fx.full1mNeedlePos}|markCount=${hrow?.markCount}|markOk=${hrow?.markText === fx.full1mNeedle}|markVisible=${String(hrow?.markVisible)}|coverage=${ha.coveragePct}|gaps=${(ha.gaps as any[]).length}|diag=${JSON.stringify({ hitReveal: ha.pendingHitReveal, mark: ha.pendingMark, topVis: hrow?.sliceTopVis, cpv: hrow?.sliceCharsPerVis, lines: hrow?.sliceMeasuredLines, eff: ha.effectiveChars, vp: ha.viewport, scrollTop: ha.viewport?.scrollTop })}`,
        );
        if (!hw.ok) failures.push(`hit reveal not filled/visible: coverage=${ha.coveragePct} gaps=${JSON.stringify(ha.gaps)} blank=${JSON.stringify(ha.blankPoints)}`);
        if (!hrow || !(Number(hrow.sliceStart) <= fx.full1mNeedlePos && Number(hrow.sliceEnd) >= fx.full1mNeedlePos + fx.full1mNeedle.length)) {
          failures.push(`hit slice window does not include the hit range (${JSON.stringify(hrow && { s: hrow.sliceStart, e: hrow.sliceEnd })})`);
        }
        if (!hrow || hrow.markCount !== 1 || hrow.markText !== fx.full1mNeedle) {
          failures.push(`hit highlight missing (markCount=${hrow?.markCount}, text=${hrow?.markText})`);
        }
        if (!hrow || hrow.markVisible !== true) failures.push('hit mark not visible in viewport');
      } finally {
        await closeT12b(h);
      }
    }

    // ---- Sliced row keeps syntax highlighting (item 8) ----
    {
      const h = await openT12bPanel(fx.syntax);
      try {
        h.p.reveal();
        await h.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 });
        const a = (await h.probe.send('visibleAudit', {})) as Record<string, any>;
        const r0 = (a.rows as any[]).find((r) => r.line === 0);
        console.log(`T12b-MEASURE|full-line|syntax|sliced=${String(r0?.sliced)}|tokens=${r0?.tokens}|sliceStart=${r0?.sliceStart}|sliceEnd=${r0?.sliceEnd}`);
        if (!r0 || r0.sliced !== true) failures.push('syntax fixture row0 not sliced');
        if (!r0 || !(Number(r0.tokens) > 0)) failures.push(`sliced row lost syntax highlighting (tokens=${r0?.tokens})`);
      } finally {
        await closeT12b(h);
      }
    }

    // ---- UTF-8 mixed CJK/ASCII long line: exact total correction + layout ratio ----
    {
      const h = await openT12bPanel(fx.utf8);
      try {
        h.p.reveal();
        const wp = await h.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 });
        const a0 = (await h.probe.send('visibleAudit', {})) as Record<string, any>;
        const r0i = (a0.rows as any[]).find((r) => r.line === 0);
        const initialH = Number(r0i?.boxH ?? 0);
        let finalAudit: Record<string, any> = a0;
        let tailExact = false;
        for (let iter = 0; iter < 8; iter++) {
          finalAudit = (await h.probe.send('visibleAudit', {})) as Record<string, any>;
          const r = (finalAudit.rows as any[]).find((x) => x.line === 0);
          if (r?.isTail === true && r?.totalEstimated === false && Number(r?.sliceEnd) === fx.utf8Chars) {
            tailExact = true;
            break;
          }
          const curScroll = Number((finalAudit.viewport as any).scrollTop ?? 0);
          const boxH = Number(r?.boxH ?? 0);
          const nextTop = iter === 0 ? Math.max(0, boxH - 120) : Math.max(0, curScroll + (Number(r?.bottom ?? 0) - Number((finalAudit.viewport as any).bottom ?? 0)) - 60);
          await h.probe.send('textScrollTo', { scrollTop: nextTop, scrollLeft: 0, render: true });
          const w = await h.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 });
          if (!w.ok) failures.push(`utf8 mixed tail not filled: coverage=${(w.audit as any).coveragePct}`);
          finalAudit = (await h.probe.send('visibleAudit', {})) as Record<string, any>;
          const r2 = (finalAudit.rows as any[]).find((x) => x.line === 0);
          if (r2?.isTail === true && r2?.totalEstimated === false && Number(r2?.sliceEnd) === fx.utf8Chars) {
            tailExact = true;
            break;
          }
        }
        const r0f = (finalAudit.rows as any[]).find((r) => r.line === 0);
        const finalH = Number(r0f?.boxH ?? 0);
        const ratio = initialH > 0 ? finalH / initialH : -1;
        const snap = (await h.p.probeTextForTest({ op: 'snapshot' })) as unknown as Record<string, any>;
        const srow = (snap.rows as any[] | undefined)?.find((r) => r.line === 0);
        const tailTextOk = typeof srow?.textTail === 'string' && srow.textTail.includes(fx.utf8Tail.slice(-24));
        console.log(
          `T12b-MEASURE|full-line|utf8|firstOk=${String(wp.ok)}|initialH=${Math.round(initialH)}|finalH=${Math.round(finalH)}|ratio=${ratio.toFixed(3)}|tailExact=${String(tailExact)}|entryTotal=${r0f?.total}|expectedChars=${fx.utf8Chars}|tailTextOk=${String(tailTextOk)}`,
        );
        if (!wp.ok) failures.push('utf8 mixed first screen not filled');
        if (!tailExact) failures.push(`utf8 mixed tail slice never became exact (isTail=${r0f?.isTail}, estimated=${r0f?.totalEstimated}, total=${r0f?.total}, expected=${fx.utf8Chars})`);
        if (Number(r0f?.total) !== fx.utf8Chars) failures.push(`utf8 mixed exact total=${r0f?.total} (expected ${fx.utf8Chars})`);
        if (!tailTextOk) failures.push('utf8 mixed tail decoded text mismatch');
        if (!(ratio >= 0.8 && ratio <= 1.25)) failures.push(`utf8 mixed height ratio ${ratio.toFixed(3)} outside [0.8,1.25] (height/scroll mapping skew)`);
      } finally {
        await closeT12b(h);
      }
    }

    // ---- Fixed wrapLines>0: sliced rows keep full virtual height, tail reachable ----
    {
      const prevWrap = await setGlobalSetting('wordWrap', true);
      const prevWrapLines = await setGlobalSetting('wrapLines', 2);
      const h = await openT12bPanel(fx.wrap);
      try {
        h.p.reveal();
        await h.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 });
        const a0 = (await h.probe.send('visibleAudit', {})) as Record<string, any>;
        const r0 = (a0.rows as any[]).find((r) => r.line === 0);
        const unitH = Number(a0.unitRowH ?? 17);
        const viewportH = Number((a0.viewport as any)?.height ?? 0);
        const rowH = Number(r0?.boxH ?? 0);
        let finalAudit = a0;
        let tailSeen = false;
        let tailTextOk = false;
        const expTail = t12bExpectedFileRange(fx.wrap, fx.wrapLineLen - 64, 64);
        for (let iter = 0; iter < 8; iter++) {
          const r = (finalAudit.rows as any[]).find((x) => x.line === 0);
          if (r?.isTail === true && Number(r?.sliceEnd) === fx.wrapLineLen) {
            const snap = (await h.p.probeTextForTest({ op: 'snapshot' })) as unknown as Record<string, any>;
            const srow = (snap.rows as any[] | undefined)?.find((x) => x.line === 0);
            tailTextOk = typeof srow?.textTail === 'string' && srow.textTail.includes(expTail.slice(-24));
            tailSeen = true;
            break;
          }
          const curScroll = Number((finalAudit.viewport as any).scrollTop ?? 0);
          const boxH = Number(r?.boxH ?? 0);
          const nextTop = iter === 0 ? Math.max(0, boxH - Math.max(80, Math.floor(viewportH * 0.3))) : Math.max(0, curScroll + (Number(r?.bottom ?? 0) - Number((finalAudit.viewport as any).bottom ?? 0)) - 60);
          await h.probe.send('textScrollTo', { scrollTop: nextTop, scrollLeft: 0, render: true });
          const w = await h.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 });
          if (!w.ok) failures.push(`wrapLines tail not filled: coverage=${(w.audit as any).coveragePct} gaps=${JSON.stringify((w.audit as any).gaps)}`);
          finalAudit = (await h.probe.send('visibleAudit', {})) as Record<string, any>;
        }
        const r0f = (finalAudit.rows as any[]).find((x) => x.line === 0);
        const r1f = (finalAudit.rows as any[]).find((x) => x.line === 1);
        console.log(
          `T12b-MEASURE|full-line|wrapLines2|row0BoxH=${Math.round(rowH)}|unitH=${unitH}|tailSeen=${String(tailSeen)}|tailTextOk=${String(tailTextOk)}|row0Tail=${String(r0f?.isTail)}|sliceEnd=${r0f?.sliceEnd}|row1Visible=${String(!!r1f)}|row1H=${r1f?.boxH}|row1Sliced=${String(r1f?.sliced)}`,
        );
        if (!(tailSeen && tailTextOk)) failures.push('wrapLines>0: sliced long row tail not reachable/content dropped');
        if (!(rowH > unitH * 2 + 1)) failures.push(`wrapLines>0: sliced row box height ${rowH}px was clamped to fixed ${2} lines`);
        if (r1f && r1f.sliced === false && Number(r1f.boxH) > unitH * 2 + 2) {
          failures.push(`wrapLines>0: ordinary short row height ${r1f.boxH}px exceeded fixed 2 lines`);
        }
      } finally {
        await closeT12b(h);
        await restoreGlobalSetting('wrapLines', prevWrapLines);
        await restoreGlobalSetting('wordWrap', prevWrap);
      }
    }

    // ---- Failure paths: lines retry, slice retry, stale gen guard ----
    {
      // lines serve fails once -> error reply releases in-flight and retries.
      const h = await openT12bPanel(fx.full1m, (ctl) => {
        ctl.failLines = 1;
      });
      try {
        h.p.reveal();
        const wp = await h.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 });
        console.log(
          `T12b-MEASURE|full-line|linesRetry|ok=${String(wp.ok)}|serveCalls=${h.ctl.calls.lines}|coverage=${(wp.audit as any).coveragePct}`,
        );
        if (!wp.ok) failures.push('lines failure path: viewport stayed blank after retry');
        if (!(h.ctl.calls.lines >= 2)) failures.push(`lines failure path: expected retry (serve calls=${h.ctl.calls.lines})`);
      } finally {
        await closeT12b(h);
      }
      // slice serve fails once -> webview clears in-flight and retries.
      const hs = await openT12bPanel(fx.full1m);
      try {
        hs.p.reveal();
        await hs.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 });
        const a0 = (await hs.probe.send('visibleAudit', {})) as Record<string, any>;
        const rowH = Number(((a0.rows as any[]).find((r) => r.line === 0) as any)?.boxH ?? 0);
        hs.ctl.failSlice = 1;
        await hs.probe.send('textScrollTo', { scrollTop: Math.max(0, rowH * 0.5), scrollLeft: 0, render: true });
        const wp = (await hs.probe.send('waitPainted', { timeoutMs: 8000, minCoveragePct: 95, requireLine: 0 })) as Record<string, any>;
        console.log(
          `T12b-MEASURE|full-line|sliceRetry|ok=${String(wp.ok)}|sliceCalls=${hs.ctl.calls.slice}|failLeft=${hs.ctl.failSlice}|coverage=${(wp.audit as any).coveragePct}|gaps=${((wp.audit as any).gaps as any[]).length}`,
        );
        if (!wp.ok) failures.push('slice failure path: viewport stayed blank after retry');
        if (!(hs.ctl.calls.slice >= 2)) failures.push(`slice failure path: expected retry (slice calls=${hs.ctl.calls.slice})`);
      } finally {
        await closeT12b(hs);
      }
      // stale gen guard: delayed slice from before resetCache must not overwrite.
      const hg = await openT12bPanel(fx.full1m);
      try {
        hg.p.reveal();
        await hg.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 });
        const a0 = (await hg.probe.send('visibleAudit', {})) as Record<string, any>;
        const rowH = Number(((a0.rows as any[]).find((r) => r.line === 0) as any)?.boxH ?? 0);
        hg.ctl.sliceDelayMs = 700;
        hg.ctl.sliceDelayOnce = true;
        await hg.probe.send('textScrollTo', { scrollTop: Math.max(0, rowH * 0.5), scrollLeft: 0, render: true });
        const reqDeadline = Date.now() + 2000;
        while (hg.ctl.calls.slice < 1 && Date.now() < reqDeadline) await sleep(20);
        const sliceCallsBefore = hg.ctl.calls.slice;
        hg.p.setWordWrap(false);
        await hg.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 });
        // Wait for the delayed old slice serve to finish (if started).
        const doneDeadline = Date.now() + 3000;
        while (Date.now() < doneDeadline && hg.ctl.calls.slice > 0) {
          const evs = t12bServeEvents.filter((e) => samePath(e.file, fx.full1m) && e.kind === 'slice' && e.doneAt > 0);
          if (evs.length >= 1) break;
          await sleep(30);
        }
        await sleep(120);
        const audit = (await hg.probe.send('visibleAudit', {})) as Record<string, any>;
        const r0 = (audit.rows as any[]).find((r) => r.line === 0);
        console.log(
          `T12b-MEASURE|full-line|genGuard|sliceCallsBefore=${sliceCallsBefore}|sliceStartAfter=${r0?.sliceStart}|sliceEndAfter=${r0?.sliceEnd}|wrap=${String(audit.wrap)}|coverage=${audit.coveragePct}`,
        );
        if (!(Number(r0?.sliceStart) === 0)) failures.push(`stale slice overwrote new epoch (sliceStart=${r0?.sliceStart}, expected 0)`);
      } finally {
        await closeT12b(hg);
      }
    }
  } finally {
    try {
      await vscode.env.clipboard.writeText(origClip);
    } catch {
      /* ignore */
    }
  }
  return { failures };
}

/** D6-c: explicit positive maxLineDisplayChars (R6 cap half) — truncation hint
 * appears at the limit, restoring 0 returns to full sliced display + no hint. */
async function runT12bLineLimit(fx: T12bFixtures): Promise<{ failures: string[] }> {
  const failures: string[] = [];
  const prev = await setGlobalSetting('maxLineDisplayChars', 2000);
  let h: Awaited<ReturnType<typeof openT12bPanel>> | undefined;
  try {
    h = await openT12bPanel(fx.full1m);
    h.p.reveal();
    const wp = (await h.probe.send('waitPainted', { timeoutMs: 6000, minCoveragePct: 95, requireLine: 0 })) as Record<string, any>;
    if (!wp.ok) failures.push('line-limit open not filled');
    let snap = (await h.p.probeTextForTest({ op: 'snapshot' })) as unknown as Record<string, any>;
    let r0 = (snap.rows as any[] | undefined)?.find((r) => r.line === 0);
    const sufText = String(r0?.suffixText ?? '');
    const contentLen = Number(r0?.textLen ?? 0) - sufText.length;
    const hintMatch = /^…\(\+(\d+) more\)$|^…（还有 (\d+) 字符）$/.exec(sufText);
    const hintN = hintMatch ? Number(hintMatch[1] ?? hintMatch[2]) : -1;
    console.log(
      `T12b-MEASURE|line-limit|truncated|maxChars=${snap.maxChars}|row0TextLen=${r0?.textLen}|row0ContentLen=${contentLen}|suffixCount=${snap.suffixCount}|suffixText=${JSON.stringify(sufText)}|hintN=${hintN}|entryTotal=${r0?.entryTotal}`,
    );
    if (!(snap.maxChars === 2000)) failures.push(`line-limit maxChars=${snap.maxChars} (expected 2000)`);
    if (!(Number.isFinite(contentLen) && contentLen > 0 && contentLen <= 2000)) {
      failures.push(`line-limit row0 visible content ${contentLen} not capped at <=2000 (textLen=${r0?.textLen}, suffix=${JSON.stringify(sufText)})`);
    }
    if (!(Number(snap.suffixCount) >= 1)) failures.push('line-limit truncation hint span missing');
    if (sufText === '…') {
      // Documented ellipsis marker (package.nls): the host returns totals=-1 for
      // a capped fetch (lineIndex.ts contract, unit-tested), so no N is known.
      if (!(Number(r0?.entryTotal) < 0)) {
        failures.push(`line-limit bare ellipsis hint with known total=${r0?.entryTotal} (expected -1 for capped fetch)`);
      }
    } else if (hintMatch) {
      const expN = fx.full1mLen - Number(contentLen);
      if (hintN !== expN) failures.push(`line-limit hint count mismatch: ${JSON.stringify(sufText)} (expected N=${expN})`);
    } else {
      failures.push(`line-limit truncation hint missing/unexpected: ${JSON.stringify(sufText)} (expected a truncation hint)`);
    }
    // Restore unlimited display while the panel is open.
    await setGlobalSetting('maxLineDisplayChars', 0);
    let r0b: any = r0;
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      await sleep(80);
      snap = (await h.p.probeTextForTest({ op: 'snapshot' })) as unknown as Record<string, any>;
      r0b = (snap.rows as any[] | undefined)?.find((r) => r.line === 0);
      if (snap.maxChars === 0 && snap.suffixCount === 0 && r0b?.sliced === true && r0b?.entryTotal === fx.full1mLen) break;
    }
    console.log(
      `T12b-MEASURE|line-limit|restored|maxChars=${snap.maxChars}|row0TextLen=${r0b?.textLen}|sliced=${String(r0b?.sliced)}|suffixCount=${snap.suffixCount}|entryTotal=${r0b?.entryTotal}`,
    );
    if (!(snap.maxChars === 0)) failures.push(`line-limit maxChars after restore=${snap.maxChars} (expected 0)`);
    if (!(snap.suffixCount === 0)) failures.push(`line-limit hint spans after restore=${snap.suffixCount} (expected 0)`);
    if (!r0b || r0b.sliced !== true) failures.push(`line-limit restored row0 not sliced (${JSON.stringify(r0b)})`);
    if (r0b && !(r0b.entryTotal === fx.full1mLen)) failures.push(`line-limit restored entryTotal=${r0b.entryTotal} (expected ${fx.full1mLen})`);
  } finally {
    if (h) await closeT12b(h);
    await restoreGlobalSetting('maxLineDisplayChars', prev);
  }
  return { failures };
}

async function runT12bChecks(): Promise<void> {
  const all: string[] = [];
  const fh = makeT12bFixturesHandle();
  try {
    // Let OS writeback from the multi-GB fixture creation settle before the
    // first timed open (fixture generation is explicitly outside the metric).
    await sleep(1200);
    // Warm up the webview creation/V8 compilation once (a user's second open
    // in the same session is the measured steady state; even the first cold
    // webview is covered by the UTF-16 measurement below).
    {
      const wh = await openT12bPanel(fh.fx.warm);
      console.log(
        `T12b-MEASURE|warmup|cmdMs=${wh.timing.cmdMs}|readyMs=${wh.timing.readyMs}`,
      );
      try {
        wh.p.reveal();
        await wh.probe.send('waitPainted', { timeoutMs: 4000, minCoveragePct: 95 });
      } finally {
        await closeT12b(wh);
      }
      await sleep(400);
    }
    // ---- iso-load group + D6-a separate ISO / UTF-16 markers ----
    try {
      const lr = await runT12bNewIsoLoad(fh.fx);
      if (lr.isoFailures.length === 0) {
        console.log(
          `iso-load PASS: 2.14GB ISO-class first screen single request (0,55); paint-based open <=200ms, jump50 <=100ms, jump-to-end <=100ms (1 lines serve each, <=16 MiB read, 0 long tasks, landing correct); landing viewport coverage ${lr.isoJumpEndCoverage ?? -1}%`,
        );
      } else {
        console.log(`T12b-FAIL|iso-load|${lr.isoFailures.slice(0, 12).join(' ; ')}`);
        all.push(...lr.isoFailures.map((f) => `iso-load: ${f}`));
      }
      if (lr.isoScrollFailures.length === 0 && lr.isoScrollLine) {
        console.log(lr.isoScrollLine);
      } else {
        console.log(`T12b-FAIL|iso-scroll|${lr.isoScrollFailures.slice(0, 12).join(' ; ')}`);
        all.push(...lr.isoScrollFailures.map((f) => `iso-scroll: ${f}`));
      }
      if (lr.utf16Failures.length > 0) {
        console.log(`T12b-FAIL|utf16-load|${lr.utf16Failures.slice(0, 12).join(' ; ')}`);
        all.push(...lr.utf16Failures.map((f) => `utf16-load: ${f}`));
      } else if (lr.utf16Partial) {
        console.log(lr.utf16PartialLine ?? 'utf16-load PARTIAL: utf16 first-paint/jump above target (target 200/150, unmet)');
      } else {
        console.log(
          'utf16-load PASS: 512MB UTF-16LE wide-char first paint <=200ms and jump50 <=150ms, <=16 MiB read, 0 long tasks before paint',
        );
      }
      if (lr.utf16cFailures.length > 0) {
        console.log(`T12b-FAIL|utf16c|${lr.utf16cFailures.slice(0, 12).join(' ; ')}`);
        all.push(...lr.utf16cFailures.map((f) => `utf16c: ${f}`));
      } else if (lr.utf16cLine) {
        console.log(lr.utf16cLine);
      }
    } catch (e) {
      const msg = `iso-load check threw: ${e instanceof Error ? e.stack ?? e.message : String(e)}`;
      console.log(`T12b-FAIL|iso-load|${msg}`);
      all.push(msg);
    }

    const groups: {
      name: string;
      fn: (fx: T12bFixtures) => Promise<{ failures: string[]; renderRef?: { p95: number; met: boolean } }>;
    }[] = [
      { name: 'iso-select', fn: runT12bNewIsoSelect },
      { name: 'full-line', fn: runT12bNewFullLine },
      { name: 'line-limit', fn: runT12bLineLimit },
    ];
    for (const g of groups) {
      let failures: string[] = [];
      let renderRef: { p95: number; met: boolean } | undefined;
      try {
        const r = await g.fn(fh.fx);
        failures = r.failures;
        renderRef = r.renderRef;
      } catch (e) {
        failures = [`${g.name} check threw: ${e instanceof Error ? e.stack ?? e.message : String(e)}`];
      }
      if (failures.length === 0) {
        if (g.name === 'iso-select') {
          const refTxt = renderRef
            ? `render p95 ${renderRef.p95} ms (reference; 8ms budget ${renderRef.met ? 'met' : 'unmet'})`
            : 'render p95 n/a (reference; 8ms budget unmet)';
          console.log(
            `iso-select PASS: 30-row drag on sliced rows — ${refTxt}, renderCore-only caliber / 0 forced layout reads / frame work p95 <=16ms / frame interval p95 <=${FRAME_INTERVAL_P95_BUDGET_MS}ms / 0 long tasks / 0 non-blur interruptions; selection survives slice rebuild; copy prefix/copy guard/toasts; viewport move refresh; edge drag independent of DOM rows`,
          );
        } else if (g.name === 'full-line') {
          console.log(
            'full-line PASS: 1MB/16MB sliced rows paint <=300ms, tail visible/aligned, scroll+drag frame work p95 <=16ms/0 long tasks, drag selection >=19000 chars without non-blur interruption, nowrap 16MB compressed tail on screen before/after zoom, 30MB single-line/last-line bottom anchor kept, copy full head+tail, hit tail reveal, syntax tokens, UTF-8 exact total, wrapLines tail, failure retry/gen guard',
          );
        } else {
          console.log(
            'line-limit PASS: maxLineDisplayChars=2000 caps inline text at the limit with a truncation hint; restoring 0 returns to full sliced display with no hint',
          );
        }
      } else {
        console.log(`T12b-FAIL|${g.name}|${failures.slice(0, 12).join(' ; ')}`);
        all.push(...failures.map((f) => `${g.name}: ${f}`));
      }
    }
  } finally {
    await fh.cleanup();
  }
  assert.equal(all.length, 0, `T12b checks failed (${all.length}): ${all.slice(0, 20).join(' ; ')}`);
}

export async function main(): Promise<void> {
  await run();
}
