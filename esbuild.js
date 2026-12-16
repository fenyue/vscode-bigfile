const esbuild = require('esbuild');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

async function main() {
  // Two entries: extension-host bundle (CJS, vscode external) + webview bundle
  // (browser IIFE; read at runtime by viewerPanel and inlined with a CSP nonce).
  const extCtx = await esbuild.context({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node16', // match engines.vscode ^1.75 (Electron 22 / Node 16 host)
    outdir: 'out',
    external: ['vscode'],
    define: { __BIGFILE_PROBE__: production ? 'false' : 'true' },
    minify: production,
    sourcemap: !production,
    logLevel: 'info',
  });
  const wvCtx = await esbuild.context({
    entryPoints: ['src/webview/main.ts'],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    outfile: 'out/webview.bundle.js',
    // Test probes (T11a/T11c) compile to `if (true)` in dev/test builds and are
    // dead-code eliminated from production bundles (`if (false)`).
    define: { __BIGFILE_PROBE__: production ? 'false' : 'true' },
    minify: production,
    sourcemap: false, // never ship sourcemaps inside the injected webview HTML
    logLevel: 'info',
  });
  if (watch) {
    await extCtx.watch();
    await wvCtx.watch();
  } else {
    await extCtx.rebuild();
    await wvCtx.rebuild();
    await extCtx.dispose();
    await wvCtx.dispose();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
