/**
 * Big File Viewer — activation: command registration, the big-file open
 * prompt, and hot config reload (VSCode exposes no live config object, so the
 * config snapshot must be re-read and pushed to open panels on change).
 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import { createOrShow, activeViewerPanel, forEachPanel, ViewerConfig } from './viewerPanel.js';
import { loadStrings } from './i18n.js';
import { parseBytesPerGroup } from './binaryProtocol.js';

/** Fail-closed saveBackup parsing: anything but 'always'/'never' falls back to 'ask'. */
function parseSaveBackup(v: unknown): 'ask' | 'always' | 'never' {
  return v === 'always' || v === 'never' ? v : 'ask';
}

/** Fail-closed binary.bytesPerRow parsing: only 8/16/32 are legal, else 16. */
function parseBytesPerRow(v: unknown): number {
  return v === 8 || v === 16 || v === 32 ? v : 16;
}

/** 0 = unlimited display (default); an explicit positive value still truncates
 * (floored to the legacy 16-char minimum). Invalid/negative values fall back to
 * the default unlimited display. */
function parseMaxLineDisplayChars(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(16, Math.floor(n));
}

export function activate(context: vscode.ExtensionContext): void {
  const S = loadStrings(vscode.env.language);

  const readConfig = (): ViewerConfig => {
    const cfg = vscode.workspace.getConfiguration('viewbigfile');
    return {
      autoOpenThresholdMB: Number(cfg.get('autoOpenThresholdMB', 100)) || 0,
      maxLineDisplayChars: parseMaxLineDisplayChars(cfg.get('maxLineDisplayChars', 0)),
      encoding: String(cfg.get('encoding', 'auto')),
      syntaxHighlight: cfg.get<boolean>('syntaxHighlight', true) !== false,
      wordWrap: cfg.get<boolean>('wordWrap', true) !== false,
      wrapLines: Math.max(0, Math.min(100, Math.floor(Number(cfg.get('wrapLines', 0)) || 0))),
      saveBackup: parseSaveBackup(cfg.get('saveBackup', 'ask')),
      binaryBytesPerRow: parseBytesPerRow(cfg.get('binary.bytesPerRow', 16)),
      binaryBytesPerGroup: parseBytesPerGroup(cfg.get('binary.bytesPerGroup', 1)),
    };
  };
  let config = readConfig();

  const openFromUri = (uri: vscode.Uri | undefined, binary = false): unknown => {
    const target = uri && uri.scheme === 'file' ? uri : vscode.window.activeTextEditor?.document.uri;
    if (!target || target.scheme !== 'file') {
      void vscode.window.showErrorMessage(S.noFile);
      return undefined;
    }
    try {
      return createOrShow(target, context, config, binary);
    } catch (e) {
      void vscode.window.showErrorMessage(S.openFailed(String(e)));
      return undefined;
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('viewbigfile.openFile', (uri?: vscode.Uri) => openFromUri(uri)),
    vscode.commands.registerCommand('viewbigfile.openAsBinary', (uri?: vscode.Uri) => openFromUri(uri, true)),
    vscode.commands.registerCommand('viewbigfile.toggleEdit', () => {
      void activeViewerPanel()?.toggleEdit();
    }),
    vscode.commands.registerCommand('viewbigfile.save', () => {
      activeViewerPanel()?.saveFromCommand();
    }),
    vscode.commands.registerCommand('viewbigfile.copyHex', () => {
      activeViewerPanel()?.copyFromCommand('hex');
    }),
    vscode.commands.registerCommand('viewbigfile.copyText', () => {
      activeViewerPanel()?.copyFromCommand('text');
    }),
    vscode.commands.registerCommand('viewbigfile.search', () => {
      activeViewerPanel()?.focusSearch();
    }),
    vscode.commands.registerCommand('viewbigfile.searchNext', () => {
      activeViewerPanel()?.requestNextHit();
    }),
    vscode.commands.registerCommand('viewbigfile.searchPrev', () => {
      activeViewerPanel()?.requestPrevHit();
    }),
    vscode.commands.registerCommand('viewbigfile.gotoLine', () => {
      // The viewer owns a centered, draggable dialog (native input box would
      // float over the whole window and lose the panel context).
      activeViewerPanel()?.focusGoto();
    }),
    // Zoom lives in the viewer: a webview cannot intercept Ctrl+= (the key is
    // forwarded to the workbench as a keybinding), so the host owns the keys.
    vscode.commands.registerCommand('viewbigfile.zoomIn', () => {
      activeViewerPanel()?.zoomBy(1);
    }),
    vscode.commands.registerCommand('viewbigfile.zoomOut', () => {
      activeViewerPanel()?.zoomBy(-1);
    }),
    vscode.commands.registerCommand('viewbigfile.zoomReset', () => {
      activeViewerPanel()?.zoomBy(0);
    }),
    // T12a: mode-switch commands act on the active bigfile panel only; the
    // webview reports its top byte offset and dirty flag via toggleMode.
    vscode.commands.registerCommand('viewbigfile.toggleMode', () => {
      activeViewerPanel()?.requestModeSwitch();
    }),
    vscode.commands.registerCommand('viewbigfile.switchToText', () => {
      activeViewerPanel()?.requestModeSwitch('text');
    }),
    vscode.commands.registerCommand('viewbigfile.switchToBinary', () => {
      activeViewerPanel()?.requestModeSwitch('binary');
    }),
  );

  // Offer the viewer when a huge text document gets opened in the built-in
  // editor. One prompt per uri per session.
  const prompted = new Set<string>();
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (doc.uri.scheme !== 'file' || config.autoOpenThresholdMB <= 0) return;
      const key = doc.uri.toString();
      if (prompted.has(key)) return;
      let size = 0;
      try {
        size = fs.statSync(doc.uri.fsPath).size;
      } catch {
        return;
      }
      if (size <= config.autoOpenThresholdMB * 1e6) return;
      prompted.add(key);
      const mb = String(Math.round(size / 1e6));
      void vscode.window
        .showInformationMessage(S.bigFilePrompt(mb), S.openInViewer)
        .then((pick) => {
          if (pick === S.openInViewer) openFromUri(doc.uri);
        });
    }),
  );

  // Hot config swap — push the fresh values into every open viewer panel.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('viewbigfile')) {
        config = readConfig();
        forEachPanel((p) => p.updateConfig(config));
      }
      // Tab width is display-only (CSS tab-size) and follows the editor.
      if (e.affectsConfiguration('editor.tabSize')) {
        forEachPanel((p) => p.updateTabSize());
      }
    }),
  );
}

export function deactivate(): void {
  /* nothing held outside subscriptions */
}
