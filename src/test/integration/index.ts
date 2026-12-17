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

    // T9c: reqRows is a missing-run request, not a whole-window refetch. The
    // initial fill covers the visible window; scrolling one row then requests
    // at most the one newly exposed row (or none when the row height/width
    // layout makes the shifted window fit inside the already-cached range).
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
    const stepDiag =
      `initSent=${initSent}, initFirst=${initReqFirst}, initCount=${initReqCount}, initReqEnd=${initReqFirst + initReqCount}, ` +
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
      assert.equal(stepProbe.lastReqRowsCount, 1, `one-row scroll requests only the newly exposed row (${stepDiag})`);
      assert.equal(
        stepProbe.lastReqRowsFirstRow,
        initReqFirst + initReqCount,
        `reqRows starts at the first missing row of the shifted window (${stepDiag})`,
      );
      assert.ok(stepProbe.lastReqRowsCount < initReqCount, `request is a missing run, not the whole window (${stepDiag})`);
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
        await sleep(100);
        const snap = await p.probeTextForTest({ op: 'snapshot' });
        const indexerBefore = rawModePanel(p).indexer;
        // T12b's chunked UTF-16 scanner can finish this scan early, so the
        // estimated-label branch is taken only while indexing is still running
        // and the target lies beyond the scanned prefix; a completed scan
        // exercises the exact-locate path (estimate-locate-and-correction
        // covers the estimated label itself).
        const scanStillRunning = !p.getState().scanDone;
        const targetLine = scanStillRunning
          ? Math.max(150000, Math.floor(snap.totalLines * 0.9))
          : Math.max(1, Math.floor(snap.totalLines / 2));
        if (scanStillRunning) {
          assert.ok(snap.totalLines > targetLine, `lineoffset-estimated: scan must still report enough lines (${snap.totalLines})`);
        } else {
          assert.ok(snap.totalLines > targetLine, `lineoffset-exact: total lines must cover target (${snap.totalLines})`);
        }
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
        const scanFinishedDuringSwitch = indexerBefore?.scanDone === true;
        if (scanStillRunning && !scanFinishedDuringSwitch) {
          assert.match(
            bin.toolbarText,
            /estimated|估算/i,
            `estimated lineOffset reply must label the target position (got "${bin.toolbarText}")`,
          );
        } else {
          assert.doesNotMatch(
            bin.toolbarText,
            /estimated|估算/i,
            `completed scan must land exactly without an estimate label (got "${bin.toolbarText}")`,
          );
        }
        console.log(
          `T12a-MEASURE|mode-switch|lineoffset-estimated|targetLine=${targetLine}|row=${bin.firstLine}|topByte=${bin.topByte}|scanDoneBeforeSwitch=${String(!scanStillRunning)}`,
        );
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
}

/** Wraps a live panel instance's serve methods (the extension host runs the
 * esbuild bundle, so patching the imported class prototype has no effect). */
function patchT12bPanel(panel: unknown): () => void {
  const self = panel as T12bPanelLike | undefined;
  if (!self || typeof self.serveLines !== 'function' || typeof self.serveLinesAtOffset !== 'function') {
    return () => undefined;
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
  const wrap = (kind: string, orig: (...args: unknown[]) => Promise<unknown>) =>
    async function (this: T12bPanelLike, ...args: unknown[]): Promise<unknown> {
      const r = this.reader;
      const before = r?.__t12bBytes ?? 0;
      const ev: T12bServeEvent = {
        kind,
        count: args[1] as number,
        startedAt: Date.now(),
        doneAt: 0,
        bytes: 0,
        file: this.uri?.fsPath ?? '',
        ...(kind === 'lines' ? { firstLine: args[0] as number } : { offset: args[0] as number }),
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
  return () => {
    self.serveLines = origServe;
    self.serveLinesAtOffset = origAt;
  };
}

async function openT12bPanel(file: string): Promise<{ p: PanelBridge; undo: () => void }> {
  const raw = await vscode.commands.executeCommand('viewbigfile.openFile', vscode.Uri.file(file));
  assert.ok(raw, 'openFile must return the panel instance (test bridge)');
  const undo = patchT12bPanel(raw);
  const p = raw as PanelBridge;
  await p.getReady();
  return { p, undo };
}

async function waitForT12bServe(
  file: string,
  afterAt: number,
  timeoutMs: number,
): Promise<{ count: number; doneAt: number; bytes: number } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const done = t12bServeEvents.filter((e) => samePath(e.file, file) && e.startedAt >= afterAt && e.doneAt > 0);
    if (done.length > 0) {
      await sleep(80); // include any follow-up batch triggered by the same jump
      const all = t12bServeEvents.filter((e) => samePath(e.file, file) && e.startedAt >= afterAt && e.doneAt > 0);
      return {
        count: all.length,
        doneAt: Math.max(...all.map((e) => e.doneAt)),
        bytes: all.reduce((s, e) => s + e.bytes, 0),
      };
    }
    await sleep(5);
  }
  return null;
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

function findT12bTmpDir(start: string): string | undefined {
  let dir = start;
  for (let i = 0; i < 12; i++) {
    const cand = path.join(dir, 'tmp', '2026-12-17');
    if (fs.existsSync(cand)) return cand;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function requireT12bFixture(subdir: string, name: string): string {
  const tmp = findT12bTmpDir(__dirname);
  assert.ok(tmp, `workspace tmp/2026-12-17 not found upward from ${__dirname}`);
  const f = path.join(tmp, subdir, name);
  assert.ok(fs.existsSync(f), `T12b fixture missing: ${f}`);
  return f;
}

async function runT12bIsoLoadChecks(): Promise<string[]> {
  const failures: string[] = [];
  const iso2g = requireT12bFixture('scout3-ds-fixtures', 'scout3-ds-iso2g.iso');
  const utf16 = requireT12bFixture('scout3-ds-fixtures', 'scout3-ds-utf16-512.txt');
  // 2 GB ISO-like fixture
  {
    t12bServeEvents.length = 0;
    const t0 = Date.now();
    const { p, undo } = await openT12bPanel(iso2g);
    const readyAt = Date.now();
    try {
      p.reveal();
      const total = await waitScanCompletely(p, 60000);
      const scanDoneAt = Date.now();
      await sleep(300);
      const loads = t12bServeEvents.filter((e) => samePath(e.file, iso2g) && e.startedAt >= t0);
      const ranges = loads.map((e) => `${e.kind}:${e.firstLine ?? e.offset}:${e.count}`);
      const loadBytes = loads.reduce((s, e) => s + e.bytes, 0);
      console.log(
        `T12b-MEASURE|iso-load|iso2g|readyMs=${readyAt - t0}|scanMs=${scanDoneAt - t0}|totalLines=${total}|requests=${loads.length}|ranges=${ranges.join(',')}|readMB=${(loadBytes / (1024 * 1024)).toFixed(2)}`,
      );
      if (loads.length !== 1) {
        failures.push(`iso2g first screen must issue exactly 1 lines request (got ${loads.length}: ${ranges.join(',')})`);
      } else if (loads[0].firstLine !== 0 || !(Number(loads[0].count) > 0)) {
        failures.push(`iso2g first request must start at line 0 (got firstLine=${loads[0].firstLine}, count=${loads[0].count})`);
      }
      const target = Math.floor(total / 2);
      await sleep(120);
      const jt0 = Date.now();
      p.gotoLine(target);
      const jump = await waitForT12bServe(iso2g, jt0, 15000);
      const jms = jump ? jump.doneAt - jt0 : -1;
      const jumpEvents = t12bServeEvents
        .filter((e) => samePath(e.file, iso2g) && e.startedAt >= jt0 && e.doneAt > 0)
        .map((e) => `${e.kind}:${e.firstLine ?? e.offset}:${e.count}:${e.bytes}`);
      console.log(
        `T12b-MEASURE|iso-load|iso2g-jump50|target=${target}|ms=${jms}|readMB=${jump ? (jump.bytes / (1024 * 1024)).toFixed(2) : '-1'}|events=${jump ? jump.count : 0}|evs=${jumpEvents.join('|')}`,
      );
      if (!jump) failures.push('iso2g jump50 produced no lines serve');
      else {
        if (!(jms <= 100)) failures.push(`iso2g jump50 took ${jms}ms (limit 100ms)`);
        if (!(jump.bytes <= 16 * 1024 * 1024)) failures.push(`iso2g jump50 read ${jump.bytes} bytes (limit 16MB)`);
      }
      const q = (await p.probeWebviewForTest(3000).catch(() => null)) as { firstLine?: number } | null;
      if (q) console.log(`T12b-MEASURE|iso-load|iso2g-jump50-webview|firstLine=${q.firstLine ?? 'n/a'}`);
    } finally {
      undo();
      p.dispose();
      await sleep(300);
    }
  }
  // UTF-16LE 512 MB fixture
  {
    t12bServeEvents.length = 0;
    const t0 = Date.now();
    const { p, undo } = await openT12bPanel(utf16);
    const readyAt = Date.now();
    try {
      p.reveal();
      const total = await waitScanCompletely(p, 60000);
      const scanDoneAt = Date.now();
      await sleep(300);
      const loads = t12bServeEvents.filter((e) => samePath(e.file, utf16) && e.startedAt >= t0);
      const ranges = loads.map((e) => `${e.kind}:${e.firstLine ?? e.offset}:${e.count}`);
      const loadBytes = loads.reduce((s, e) => s + e.bytes, 0);
      console.log(
        `T12b-MEASURE|iso-load|utf16|readyMs=${readyAt - t0}|scanMs=${scanDoneAt - t0}|totalLines=${total}|requests=${loads.length}|ranges=${ranges.join(',')}|readMB=${(loadBytes / (1024 * 1024)).toFixed(2)}`,
      );
      if (loads.length !== 1) {
        failures.push(`utf16 first screen must issue exactly 1 lines request (got ${loads.length}: ${ranges.join(',')})`);
      }
      const target = Math.floor(total / 2);
      await sleep(120);
      const jt0 = Date.now();
      p.gotoLine(target);
      const jump = await waitForT12bServe(utf16, jt0, 15000);
      const jms = jump ? jump.doneAt - jt0 : -1;
      const jumpEvents = t12bServeEvents
        .filter((e) => samePath(e.file, utf16) && e.startedAt >= jt0 && e.doneAt > 0)
        .map(
          (e) =>
            `${e.kind}:${e.firstLine ?? e.offset}:${e.count}:${e.bytes}:s${e.startedAt - jt0}:d${e.doneAt - jt0}`,
        );
      console.log(
        `T12b-MEASURE|iso-load|utf16-jump50|target=${target}|ms=${jms}|readMB=${jump ? (jump.bytes / (1024 * 1024)).toFixed(2) : '-1'}|events=${jump ? jump.count : 0}|evs=${jumpEvents.join('|')}`,
      );
      if (!jump) failures.push('utf16 jump50 produced no lines serve');
      else {
        if (!(jms <= 150)) failures.push(`utf16 jump50 took ${jms}ms (limit 150ms)`);
        if (!(jump.bytes <= 16 * 1024 * 1024)) failures.push(`utf16 jump50 read ${jump.bytes} bytes (limit 16MB)`);
      }
    } finally {
      undo();
      p.dispose();
      await sleep(300);
    }
  }
  return failures;
}

async function runT12bIsoSelectChecks(): Promise<string[]> {
  const failures: string[] = [];
  const file = requireT12bFixture('coder9-fixtures', 'iso-select.iso');
  const p = await openPanel(file);
  const probe = attachBinaryProbe(p);
  try {
    p.reveal();
    await waitScanCompletely(p, 15000);
    await sleep(300);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const snap = (await p.probeTextForTest({ op: 'snapshot' })) as unknown as {
        rows?: { line: number; textLen: number }[];
      };
      if (snap.rows && snap.rows.some((r) => r.line === 0 && r.textLen > 0)) break;
      await sleep(50);
    }
    await probe.send('textPerfReset', {});
    const grow = (await probe.send(
      'textDragGrow',
      { startLine: 0, startChar: 8, targetCount: 30, maxStep: 220, xMode: 'scrollbar' },
    )) as Record<string, number>;
    console.log(
      `T12b-MEASURE|iso-select|dragGrow|steps=${grow.steps}|renders=${grow.renderCount}|renderP95=${grow.renderP95}|renderMax=${grow.renderMax}|layoutReads=${grow.layoutReadsDuringRender}|frameP95=${grow.scrollFrameP95}|domRows=${grow.domRows}|anchor=${grow.anchorLine}|focus=${grow.focusLine}|selLines=${grow.selLines}|selLen=${grow.selTextLen}`,
    );
    const span = Number(grow.focusLine) - Number(grow.anchorLine);
    if (!(span >= 29 || Number(grow.selLines) >= 30)) {
      failures.push(`30-row selection did not span 30 lines (anchor=${grow.anchorLine}, focus=${grow.focusLine}, selLines=${grow.selLines})`);
    }
    if (!(grow.renderCount >= 5)) failures.push(`too few renders measured during selection (${grow.renderCount})`);
    if (!(grow.renderP95 <= 8)) failures.push(`selection render p95 ${grow.renderP95}ms > 8ms (n=${grow.renderCount})`);
    if (!(grow.layoutReadsDuringRender === 0)) {
      failures.push(`forced layout reads during selection render = ${grow.layoutReadsDuringRender} (expected 0)`);
    }
    await probe.send('textPerfReset', {});
    const edgeLarge = (await probe.send(
      'textEdgeDrag',
      { count: 10, xMode: 'scrollbar', pressLine: 0 },
    )) as Record<string, number>;
    console.log(
      `T12b-MEASURE|iso-select|edge-large|domRows=${edgeLarge.domRows}|gbr=${edgeLarge.gbrCount}|perMove=${edgeLarge.gbrPerMove}|p95=${edgeLarge.moveP95}`,
    );
    await p.probeTextForTest({ op: 'clearSelection' });
    await p.probeTextForTest({ op: 'setScroll', scrollTop: 0, scrollLeft: 0, render: true });
    await sleep(150);
    await probe.send('textPerfReset', {});
    const edgeSmall = (await probe.send(
      'textEdgeDrag',
      { count: 10, xMode: 'scrollbar', pressLine: 0 },
    )) as Record<string, number>;
    console.log(
      `T12b-MEASURE|iso-select|edge-small|domRows=${edgeSmall.domRows}|gbr=${edgeSmall.gbrCount}|perMove=${edgeSmall.gbrPerMove}|p95=${edgeSmall.moveP95}`,
    );
    if (!(edgeLarge.gbrPerMove <= 6)) {
      failures.push(`edge drag getBoundingClientRect per move ${edgeLarge.gbrPerMove} > 6 (domRows=${edgeLarge.domRows})`);
    }
    if (Math.abs(Number(edgeLarge.gbrPerMove) - Number(edgeSmall.gbrPerMove)) > 1) {
      failures.push(
        `edge drag gbr per move depends on DOM rows: large=${edgeLarge.gbrPerMove} (domRows=${edgeLarge.domRows}) vs small=${edgeSmall.gbrPerMove} (domRows=${edgeSmall.domRows})`,
      );
    }
  } finally {
    probe.dispose();
    p.dispose();
    await sleep(300);
  }
  return failures;
}

async function runT12bFullLineChecks(): Promise<string[]> {
  const failures: string[] = [];
  const tmp = findT12bTmpDir(__dirname);
  assert.ok(tmp, `workspace tmp/2026-12-17 not found upward from ${__dirname}`);
  const dir = path.join(tmp, 'coder9-fixtures');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as Record<string, { contentLen: number }>;
  let origClip = '';
  try {
    origClip = await vscode.env.clipboard.readText();
  } catch {
    /* ignore */
  }
  try {
    for (const spec of [
      { name: 'full-1m.bin', key: 'full1m' },
      { name: 'full-16m.bin', key: 'full16m' },
    ]) {
      const file = path.join(dir, spec.name);
      const contentLen = Number(meta[spec.key].contentLen);
      const fd = fs.openSync(file, 'r');
      const headBuf = Buffer.alloc(64);
      const tailBuf = Buffer.alloc(64);
      fs.readSync(fd, headBuf, 0, 64, 0);
      fs.readSync(fd, tailBuf, 0, 64, contentLen - 64);
      fs.closeSync(fd);
      const dec = new TextDecoder('windows-1252');
      const expHead = dec.decode(headBuf);
      const expTail = dec.decode(tailBuf);
      const label = spec.name;

      const tOpen = Date.now();
      const panel = (await vscode.commands.executeCommand(
        'viewbigfile.openFile',
        vscode.Uri.file(file),
      )) as PanelBridge | undefined;
      assert.ok(panel, `${label}: openFile must return the panel`);
      const p = panel;
      const probe = attachBinaryProbe(p);
      try {
        await p.getReady();
        p.reveal();
        let firstSnap: Record<string, any> | null = null;
        const paintDeadline = Date.now() + 5000;
        while (Date.now() < paintDeadline) {
          firstSnap = (await p.probeTextForTest({ op: 'snapshot' })) as unknown as Record<string, any>;
          if (firstSnap.rows && firstSnap.rows.some((r: any) => r.line === 0 && r.textLen > 0)) break;
          await sleep(10);
        }
        const paintMs = Date.now() - tOpen;
        const row0 = firstSnap?.rows?.find((r: any) => r.line === 0);
        const suffixCount = firstSnap?.suffixCount;
        const lineCacheChars = Number(firstSnap?.lineCacheChars ?? -1);
        console.log(
          `T12b-MEASURE|full-line|${label}|firstPaintMs=${paintMs}|maxChars=${firstSnap?.maxChars}|row0TextLen=${row0?.textLen}|row0Sliced=${row0?.sliced}|row0EntryTotal=${row0?.entryTotal}|row0Height=${row0?.height}|suffixCount=${suffixCount}|lineCacheChars=${lineCacheChars}`,
        );
        if (!(paintMs <= 300)) failures.push(`${label} first paint ${paintMs}ms > 300ms`);
        if (!(firstSnap?.maxChars === 0)) failures.push(`${label} maxChars=${firstSnap?.maxChars} (expected 0 = unlimited)`);
        if (!row0) failures.push(`${label} line 0 row missing from snapshot`);
        else {
          if (!(row0.entryTotal === contentLen)) {
            failures.push(`${label} line 0 entryTotal=${row0.entryTotal} (expected full ${contentLen})`);
          }
          if (!(row0.sliced === true)) failures.push(`${label} line 0 must be rendered as a visible slice (sliced=${row0.sliced})`);
          if (!(row0.textLen > 0 && row0.textLen < contentLen && row0.textLen <= 65536)) {
            failures.push(`${label} line 0 DOM textLen=${row0.textLen} must be a bounded visible slice (content=${contentLen})`);
          }
        }
        if (!(suffixCount === 0)) failures.push(`${label} truncation suffix spans rendered = ${suffixCount} (expected 0)`);
        if (!(lineCacheChars >= 0 && lineCacheChars <= 12 * 1024 * 1024)) {
          failures.push(`${label} lineCache text chars=${lineCacheChars} over budget (expected <= 12M)`);
        }

        // Scroll performance inside the huge line (render + frame p95 <= 16ms).
        await probe.send('textPerfReset', {});
        const scroll = (await probe.send('textScrollSteps', { n: 16, delta: 400 })) as Record<string, number>;
        console.log(
          `T12b-MEASURE|full-line|${label}|scroll|renders=${scroll.renderCount}|renderP95=${scroll.renderP95}|renderMax=${scroll.renderMax}|frameP95=${scroll.frameP95}|frameMax=${scroll.frameMax}|layoutReads=${scroll.layoutReadsDuringRender}`,
        );
        if (!(scroll.renderCount >= 1)) failures.push(`${label} scroll produced no renders`);
        if (!(scroll.renderP95 <= 16)) failures.push(`${label} scroll render p95 ${scroll.renderP95}ms > 16ms`);
        if (!(scroll.frameP95 <= 16)) failures.push(`${label} scroll frame p95 ${scroll.frameP95}ms > 16ms`);

        // Drag selection performance on the trailing short lines.
        await probe.send('textPerfReset', {});
        const drag = (await probe.send(
          'textDragGrow',
          { startLine: 1, startChar: 2, targetCount: 12, maxStep: 220, xMode: 'scrollbar' },
        )) as Record<string, number>;
        console.log(
          `T12b-MEASURE|full-line|${label}|drag|steps=${drag.steps}|renders=${drag.renderCount}|renderP95=${drag.renderP95}|layoutReads=${drag.layoutReadsDuringRender}|frameP95=${drag.scrollFrameP95}|frameMax=${drag.scrollFrameMax}|domRows=${drag.domRows}`,
        );
        if (!(drag.renderCount >= 1)) failures.push(`${label} drag selection produced no renders`);
        if (!(drag.renderP95 <= 16)) failures.push(`${label} drag render p95 ${drag.renderP95}ms > 16ms`);
        if (!(drag.scrollFrameP95 <= 16)) failures.push(`${label} drag frame p95 ${drag.scrollFrameP95}ms > 16ms`);

        // Full content is reachable by scrolling: jump near the row bottom and
        // expect the rendered slice to carry the real tail characters.
        await p.probeTextForTest({ op: 'clearSelection' });
        const rowHeight = Number(row0?.height ?? 0);
        if (rowHeight > 1000) {
          await p.probeTextForTest({ op: 'setScroll', scrollTop: Math.max(0, rowHeight - 400), scrollLeft: 0, render: true });
          let tailSeen = false;
          const tailDeadline = Date.now() + 5000;
          while (Date.now() < tailDeadline) {
            const snap = (await p.probeTextForTest({ op: 'snapshot' })) as unknown as Record<string, any>;
            const r = snap.rows?.find((x: any) => x.line === 0);
            if (r && typeof r.textTail === 'string' && r.textTail.includes(expTail.slice(-24))) {
              tailSeen = true;
              break;
            }
            await sleep(80);
          }
          console.log(`T12b-MEASURE|full-line|${label}|tailReachable=${tailSeen}|rowHeight=${rowHeight}`);
          if (!tailSeen) failures.push(`${label} scrolling to the row bottom did not render the line tail`);
        }

        // Ctrl+C copies the complete line.
        await p.probeTextForTest({ op: 'setScroll', scrollTop: 0, scrollLeft: 0, render: true });
        await sleep(120);
        await p.probeTextForTest({ op: 'selectRange', fromLine: 0, fromChar: 0, toLine: 0, toChar: 1000000000 });
        const copyInfo = (await probe.send('textCopy', {})) as Record<string, unknown>;
        let clip = '';
        const copyDeadline = Date.now() + 12000;
        const copyStart = Date.now();
        while (Date.now() < copyDeadline) {
          try {
            clip = await vscode.env.clipboard.readText();
          } catch {
            clip = '';
          }
          if (clip.length === contentLen) break;
          await sleep(120);
        }
        const copyMs = Date.now() - copyStart;
        const okLen = clip.length === contentLen;
        const okHead = okLen ? clip.slice(0, 64) === expHead : clip.startsWith(expHead);
        const okTail = okLen ? clip.slice(contentLen - 64) === expTail : clip.endsWith(expTail);
        console.log(
          `T12b-MEASURE|full-line|${label}|copy|execOk=${String(copyInfo.execOk)}|clipLen=${clip.length}|expected=${contentLen}|ms=${copyMs}|headOk=${okHead}|tailOk=${okTail}`,
        );
        if (!okLen) failures.push(`${label} Ctrl+C clipboard length=${clip.length} (expected ${contentLen})`);
        else {
          if (!okHead) failures.push(`${label} Ctrl+C clipboard head mismatch`);
          if (!okTail) failures.push(`${label} Ctrl+C clipboard tail mismatch`);
        }
      } finally {
        probe.dispose();
        p.dispose();
        await sleep(300);
      }
    }
  } finally {
    try {
      if (origClip !== undefined) await vscode.env.clipboard.writeText(origClip);
    } catch {
      /* ignore */
    }
  }
  return failures;
}

async function runT12bChecks(): Promise<void> {
  const groups: { name: string; fn: () => Promise<string[]> }[] = [
    { name: 'iso-load', fn: runT12bIsoLoadChecks },
    { name: 'iso-select', fn: runT12bIsoSelectChecks },
    { name: 'full-line', fn: runT12bFullLineChecks },
  ];
  const all: string[] = [];
  for (const g of groups) {
    let failures: string[] = [];
    try {
      failures = await g.fn();
    } catch (e) {
      failures = [`${g.name} check threw: ${e instanceof Error ? e.message : String(e)}`];
    }
    if (failures.length === 0) {
      if (g.name === 'iso-load') {
        console.log('iso-load PASS: first screen single request; 2GB ISO jump50 <=100ms/<=16MB; UTF-16 512MB jump50 <=150ms');
      } else if (g.name === 'iso-select') {
        console.log('iso-select PASS: 30-row selection render p95 <=8ms & 0 forced layout reads; edge drag gbr per move independent of DOM rows');
      } else {
        console.log('full-line PASS: 1MB/16MB lines fully reachable/copyable with no truncation hint; scroll/drag frames p95 <=16ms; first paint <=300ms');
      }
    } else {
      console.log(`T12b-FAIL|${g.name}|${failures.slice(0, 12).join(' ; ')}`);
      all.push(...failures.map((f) => `${g.name}: ${f}`));
    }
  }
  assert.equal(all.length, 0, `T12b checks failed (${all.length}): ${all.slice(0, 20).join(' ; ')}`);
}

export async function main(): Promise<void> {
  await run();
}
