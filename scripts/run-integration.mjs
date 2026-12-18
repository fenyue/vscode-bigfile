// Launches a real VSCode instance with the extension loaded and runs the
// integration suite (src/test/integration/index.ts compiled by pretest).
import { runTests } from '@vscode/test-electron';
import * as path from 'node:path';

// script directory (<extension>/scripts), without trailing-separator ambiguity
const root = import.meta.dirname;

// Extension under test: VIEWER_EXT_DIR lets an unpacked vsix directory stand
// in for the development tree; unset keeps the sibling-of-scripts root.
const extDir = process.env.VIEWER_EXT_DIR || path.resolve(root, '..');

async function main() {
  // Both launches request a locale, but the isolated test profile ships no
  // language pack, so vscode.env.language silently stays "en" for both. The
  // suite does not print any degraded-run warning; launch #2 is a repeated
  // English run, and differences between #1/#2 are run-to-run variance only.
  // zh paths stay covered by unit tests (i18n.test.ts) until a language pack
  // is bundled.
  const runs = [
    { index: 1, requestedLocale: 'en' },
    { index: 2, requestedLocale: 'zh-cn' },
  ];
  for (const run of runs) {
    console.log(
      `--- integration run #${run.index} (requested locale=${run.requestedLocale}; actual en) ---`,
    );
    console.log(
      `[integration] run #${run.index}: requested locale=${run.requestedLocale}, but the test profile has no language pack so vscode.env.language remains "en"; this launch is an English run.`,
    );
    await runTests({
      extensionDevelopmentPath: extDir,
      extensionTestsPath: path.resolve(root, '..', 'out-test', 'test', 'integration', 'index.js'),
      launchArgs: ['--disable-gpu', '--disable-workspace-trust', `--locale=${run.requestedLocale}`],
    });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
