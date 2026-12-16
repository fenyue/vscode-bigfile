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

  console.log(`INTEGRATION PASS: viewbigfile @${vscode.env.language}`);
}

export async function main(): Promise<void> {
  await run();
}
