/**
 * Activation smoke test: loads the compiled extension with a stubbed 'vscode'
 * module and verifies the wiring — all 10 commands, the document-open
 * subscription, the big-file prompt (incl. uri dedup) and panel creation with
 * a nonce-CSP webview. No real VSCode needed; runs under plain node:test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as nodeModule from 'node:module';

/** Module._load is internal and untyped in recent @types/node — cast to reach it. */
type ModuleLoad = (request: string, parent: unknown, isMain: boolean) => unknown;
const moduleLoad = (): ModuleLoad =>
  (nodeModule.Module as unknown as { _load: ModuleLoad })._load;

function installVscodeStub(): Record<string, unknown> {
  const origLoad = moduleLoad();

  class Disposable {
    constructor(private readonly fn?: () => void) {}
    dispose(): void {
      this.fn?.();
    }
  }

  const calls = {
    commands: [] as string[],
    infoMessages: [] as { text: string; pick: string | undefined }[],
    errorMessages: [] as string[],
    inputBoxes: 0,
    warnings: 0,
    panels: [] as { viewType: string; title: string; html: string }[],
    docOpenHandler: undefined as ((doc: { uri: { scheme: string; fsPath: string } }) => void) | undefined,
    configHandler: undefined as ((e: { affectsConfiguration(section: string): boolean }) => void) | undefined,
  };

  const stub = {
    commands: {
      registerCommand: (id: string) => {
        calls.commands.push(id);
        return new Disposable();
      },
      executeCommand: async () => undefined,
    },
    workspace: {
      workspaceFolders: [] as unknown[],
      getConfiguration: () => ({
        get: (key: string, def: unknown) => (key === 'autoOpenThresholdMB' ? 0.001 : def),
      }),
      onDidOpenTextDocument: (f: (doc: { uri: { scheme: string; fsPath: string } }) => void) => {
        calls.docOpenHandler = f;
        return new Disposable();
      },
      onDidChangeConfiguration: (f: (e: { affectsConfiguration(section: string): boolean }) => void) => {
        calls.configHandler = f;
        return new Disposable();
      },
    },
    window: {
      showInformationMessage: (text: string, ...items: string[]) => {
        const entry = { text, pick: undefined as string | undefined };
        calls.infoMessages.push(entry);
        return new Promise<string | undefined>((resolve) => {
          // tests flip entry.pick then the promise resolves on the next tick
          setTimeout(() => resolve(entry.pick ?? (items.length ? items[items.length - 1] : undefined)), 5);
        });
      },
      showWarningMessage: () => {
        calls.warnings++;
        return Promise.resolve(undefined);
      },
      showErrorMessage: (text: string) => {
        calls.errorMessages.push(text);
        return Promise.resolve(undefined);
      },
      showInputBox: () => {
        calls.inputBoxes++;
        return Promise.resolve(undefined);
      },
      createWebviewPanel: (viewType: string, title: string) => {
        const panel = {
          viewType,
          title,
          webview: {
            html: '',
            cspSource: 'https://stub.csp',
            onDidReceiveMessage: () => new Disposable(),
            postMessage: async () => true,
          },
          onDidChangeViewState: () => new Disposable(),
          onDidDispose: () => new Disposable(),
          reveal: () => undefined,
          dispose: () => undefined,
        };
        Object.defineProperty(panel.webview, 'html', {
          get: () => (panel as { webview: { html: string } }).webview.html,
          set: (v: string) => {
            (panel as unknown as { html: string }).html = v;
          },
        });
        calls.panels.push(panel as unknown as { viewType: string; title: string; html: string });
        return panel;
      },
    },
    ViewColumn: { Active: 1, Beside: 2 },
    env: {
      language: 'en',
      clipboard: { writeText: async () => undefined },
    },
    Disposable,
    __calls: calls,
  };

  const patched = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
    if (request === 'vscode') return stub;
    return origLoad(request, parent, isMain);
  };
  (nodeModule.Module as unknown as { _load: ModuleLoad })._load = patched;
  return stub;
}

const stub = installVscodeStub();
type StubGlobalState = {
  get<T>(key: string, def: T): T;
  update(key: string, value: unknown): Promise<void>;
};

const ext = require('../extension.js') as {
  activate(ctx: {
    subscriptions: { push(d: unknown): void }[];
    extensionPath: string;
    globalState: StubGlobalState;
  }): void;
  deactivate(): void;
};

const COMMAND_IDS = [
  'viewbigfile.openFile',
  'viewbigfile.openAsBinary',
  'viewbigfile.toggleEdit',
  'viewbigfile.save',
  'viewbigfile.copyHex',
  'viewbigfile.copyText',
  'viewbigfile.search',
  'viewbigfile.searchNext',
  'viewbigfile.searchPrev',
  'viewbigfile.gotoLine',
  'viewbigfile.zoomIn',
  'viewbigfile.zoomOut',
  'viewbigfile.zoomReset',
  'viewbigfile.toggleMode',
  'viewbigfile.switchToText',
  'viewbigfile.switchToBinary',
];

const mkCtx = (): {
  subscriptions: { push(d: unknown): void }[];
  extensionPath: string;
  globalState: StubGlobalState;
} => ({
  subscriptions: [],
  extensionPath: __dirname,
  globalState: {
    get: <T>(_key: string, def: T): T => def,
    update: async () => undefined,
  },
});

test('activate registers all 16 viewbigfile commands and subscribes to document opens', () => {
  ext.activate(mkCtx());
  const calls = stub.__calls as { commands: string[]; docOpenHandler?: (doc: { uri: { scheme: string; fsPath: string } }) => void };
  const unique = [...new Set(calls.commands)];
  assert.deepEqual(unique, COMMAND_IDS, `registered: ${JSON.stringify(calls.commands)}`);
  assert.ok(calls.docOpenHandler, 'onDidOpenTextDocument must be subscribed');
});

test('activate is repeat-safe (second activation registers again without throwing)', () => {
  assert.doesNotThrow(() => ext.activate(mkCtx()));
  const calls = stub.__calls as { commands: string[] };
  assert.equal(calls.commands.filter((c) => c === 'viewbigfile.openFile').length, 2);
});

test('big-file prompt fires once per uri and opens a nonce-CSP viewer panel', async () => {
  const calls = stub.__calls as {
    docOpenHandler?: (doc: { uri: { scheme: string; fsPath: string } }) => void;
    infoMessages: { text: string; pick: string | undefined }[];
    panels: { viewType: string; title: string; html: string }[];
    errorMessages: string[];
  };
  assert.ok(calls.docOpenHandler);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bigfile-smoke-'));
  const file = path.join(dir, 'huge.log');
  fs.writeFileSync(file, Buffer.alloc(1500, 0x61)); // > 0.001 MB threshold (1000 B)
  try {
    const doc = { uri: { scheme: 'file', fsPath: file } };
    calls.docOpenHandler(doc);
    calls.docOpenHandler(doc); // second open of the same uri must not re-prompt
    await new Promise((r) => setTimeout(r, 80)); // prompt promise resolves
    assert.equal(calls.infoMessages.length, 1, 'exactly one prompt (uri dedup)');
    assert.ok(calls.infoMessages[0].text.includes('Big File Viewer'), calls.infoMessages[0].text);
    // auto-pick the "Open in Big File Viewer" action (stub resolves with the item)
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.panels.length, 1, 'openFile creates a webview panel');
    assert.equal(calls.panels[0].viewType, 'viewbigfile.viewer');
    assert.equal(calls.panels[0].title, 'huge.log');
    const html = calls.panels[0].html;
    assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]*script-src 'nonce-[0-9a-f-]+'/);
    assert.ok(html.includes('<script nonce="'), 'inlined script carries the nonce');
    assert.equal(calls.errorMessages.length, 0, `no error dialogs expected: ${JSON.stringify(calls.errorMessages)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deactivate is a no-op', () => {
  ext.deactivate();
});
