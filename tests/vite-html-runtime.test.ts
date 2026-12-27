import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { buildHtmlRuntime } from '../packages/react/build-html-runtime.mjs';
import {
  drawnAttr,
  Sanitizer,
} from '../packages/react/src/flow/rich-content/html-runtime/sanitize.ts';
import {
  VIRTUAL_PIER_RUNTIME_ID,
  VIRTUAL_PIER_STYLES_ID,
  createPierProxyConfig,
  pierHtmlRuntime as sdkPlugin,
  pierHtmlRuntimePlugin as sdkPluginAlias,
  resolveHtmlRuntimeAssetsUrl,
} from '../packages/sdk/src/vite.ts';
import {
  pierHtmlRuntime as reactHtmlRuntime,
  pierHtmlRuntimePlugin as reactPlugin,
} from '../packages/react/vite.mjs';
import {
  pierHtmlRuntime as vueHtmlRuntime,
  pierHtmlRuntimePlugin as vuePlugin,
} from '../packages/vue/vite.mjs';

type Middleware = (
  req: IncomingMessage,
  res: ServerResponse,
  next: (err?: unknown) => void,
) => void;

async function startMiddlewareServer(t: test.TestContext, middleware: Middleware): Promise<string> {
  const server = createServer((req, res) => {
    middleware(req, res, (err) => {
      if (err) {
        res.statusCode = 500;
        res.end(String(err));
        return;
      }
      res.statusCode = 404;
      res.end('fallthrough');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('pierHtmlRuntime from @ai-pier/sdk/vite, react/vite, and vue/vite serves QuickJS assets with strict CSP and emits on build', async (t) => {
  assert.equal(sdkPlugin, sdkPluginAlias);
  assert.equal(sdkPlugin, reactPlugin);
  assert.equal(sdkPlugin, reactHtmlRuntime);
  assert.equal(sdkPlugin, vuePlugin);
  assert.equal(sdkPlugin, vueHtmlRuntime);

  const plugin = sdkPlugin();
  assert.equal(plugin.name, 'pier-html-runtime');

  // Verify build emission via Rollup/Vite generateBundle hook with default outDir ('pier-html').
  const emitted = new Map<string, Uint8Array | string>();
  await plugin.generateBundle!.call({
    emitFile(asset) {
      emitted.set(asset.fileName, asset.source);
      return asset.fileName;
    },
  });
  assert.deepEqual([...emitted.keys()].sort(), [
    'pier-html/frame.html',
    'pier-html/frame.js',
    'pier-html/quickjs.wasm',
    'pier-html/worker.js',
  ]);
  const wasm = emitted.get('pier-html/quickjs.wasm');
  assert.ok(wasm instanceof Uint8Array);
  assert.deepEqual([...wasm.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);

  // Verify dev middleware with default base ('/') and path traversal rejection.
  let devMiddleware: Middleware | undefined;
  plugin.configResolved?.({ base: '/' });
  plugin.configureServer?.({
    middlewares: {
      use(fn) {
        devMiddleware = fn;
      },
    },
  });
  assert.ok(devMiddleware);
  const origin = await startMiddlewareServer(t, devMiddleware);

  const workerRes = await fetch(`${origin}/pier-html/worker.js?t=123`);
  assert.equal(workerRes.status, 200);
  assert.match(workerRes.headers.get('content-type') ?? '', /text\/javascript/);
  assert.equal(workerRes.headers.get('cache-control'), 'no-store');
  assert.equal(workerRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    workerRes.headers.get('content-security-policy'),
    "default-src 'none'; script-src 'wasm-unsafe-eval'",
  );
  assert.ok((await workerRes.text()).length > 100);

  const frameRes = await fetch(`${origin}/pier-html/frame.html`);
  assert.equal(frameRes.status, 200);
  assert.match(frameRes.headers.get('content-type') ?? '', /text\/html/);
  assert.match(frameRes.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'/);

  const headRes = await fetch(`${origin}/pier-html/quickjs.wasm`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('content-type'), 'application/wasm');
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);

  // Unknown files & traversal fall through to next().
  assert.equal((await fetch(`${origin}/pier-html/unknown.js`)).status, 404);
  assert.equal((await fetch(`${origin}/pier-html/../package.json`)).status, 404);
  assert.equal((await fetch(`${origin}/other/worker.js`)).status, 404);
});

test('pierHtmlRuntime adapts reverse-proxy base prefixes, dev/preview proxy rules, and virtual runtime/styles modules', async (t) => {
  assert.equal(resolveHtmlRuntimeAssetsUrl(), '/pier-html/');
  assert.equal(
    resolveHtmlRuntimeAssetsUrl({ base: '/console', outDir: '/assets/pier-html/' }),
    '/console/assets/pier-html/',
  );
  assert.equal(resolveHtmlRuntimeAssetsUrl({ base: './', outDir: 'pier-html' }), '/pier-html/');

  // 1. Direct /api proxy shorthand
  const directProxy = createPierProxyConfig('http://127.0.0.1:4477');
  assert.ok(directProxy['/api']);
  assert.equal(directProxy['/api'].target, 'http://127.0.0.1:4477');
  assert.equal(directProxy['/api'].changeOrigin, true);
  assert.equal(directProxy['/api'].ws, true);
  assert.equal(directProxy['/api'].rewrite, undefined);
  assert.equal(directProxy['/api'].headers, undefined);

  // 2. Subpath reverse-proxy prefix + upstream subpath target + custom headers + preview proxy
  const plugin = sdkPlugin({
    outDir: '/assets/pier-html/',
    base: '/console',
    proxy: {
      target: 'https://staging.example.com/upstream-hub/',
      prefix: '/console/pier-hub/',
      headers: { Authorization: 'Bearer dev-token' },
      preview: true,
    },
    styles: 'vue',
    themeTokens: {
      '--pier-accent': '#2563eb',
      '--pier-radius-md': '10px',
    },
    darkThemeTokens: {
      '--pier-surface': '#10141c',
    },
  });

  const userConfig = plugin.config?.({ base: './' });
  assert.ok(userConfig);
  assert.equal(
    userConfig.define?.__PIER_HTML_RUNTIME_ASSETS__,
    JSON.stringify('/console/assets/pier-html/'),
  );
  assert.deepEqual(userConfig.optimizeDeps?.exclude, ['@jitl/quickjs-wasmfile-release-sync']);
  const rule = userConfig.server?.proxy?.['/console/pier-hub'];
  assert.ok(rule);
  assert.equal(rule.target, 'https://staging.example.com');
  assert.equal(rule.ws, true);
  assert.equal(rule.changeOrigin, true);
  assert.deepEqual(rule.headers, {
    'X-Forwarded-Prefix': '/console/pier-hub',
    Authorization: 'Bearer dev-token',
  });
  assert.equal(
    rule.rewrite?.('/console/pier-hub/api/events?after=10'),
    '/upstream-hub/api/events?after=10',
  );
  assert.equal(rule.rewrite?.('/console/pier-hub'), '/upstream-hub/');
  assert.deepEqual(userConfig.preview?.proxy?.['/console/pier-hub'], rule);

  // Virtual modules resolve and load cleanly
  const runtimeId = plugin.resolveId?.(VIRTUAL_PIER_RUNTIME_ID);
  assert.equal(runtimeId, '\0' + VIRTUAL_PIER_RUNTIME_ID);
  const runtimeCode = plugin.load?.(runtimeId!);
  assert.ok(runtimeCode);
  assert.match(runtimeCode, /export const htmlRuntimeAssets = "\/console\/assets\/pier-html\/"/);
  assert.match(runtimeCode, /export const hubBaseUrl = "\/console\/pier-hub"/);
  assert.match(runtimeCode, /export const apiPrefix = "\/console\/pier-hub"/);

  const stylesId = plugin.resolveId?.(VIRTUAL_PIER_STYLES_ID);
  assert.equal(stylesId, '\0' + VIRTUAL_PIER_STYLES_ID);
  const stylesCode = plugin.load?.(stylesId!);
  assert.ok(stylesCode);
  assert.match(stylesCode, /@import '@ai-pier\/vue\/styles\.css';/);
  assert.match(stylesCode, /--pier-accent: #2563eb;/);
  assert.match(stylesCode, /--pier-surface: #10141c;/);

  // Preview server honors resolved base + custom outDir
  plugin.configResolved?.({ base: './' });
  let previewMiddleware: Middleware | undefined;
  plugin.configurePreviewServer?.({
    middlewares: {
      use(fn) {
        previewMiddleware = fn;
      },
    },
  });
  assert.ok(previewMiddleware);
  const origin = await startMiddlewareServer(t, previewMiddleware);
  const res = await fetch(`${origin}/console/assets/pier-html/frame.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/javascript/);
  assert.equal((await fetch(`${origin}/assets/pier-html/frame.js`)).status, 404);

  // Input validation rejects unsafe outDir, proxy target/prefix, and CSS tokens upfront
  assert.throws(() => sdkPlugin({ outDir: '' }), RangeError);
  assert.throws(() => sdkPlugin({ outDir: '../escape' }), RangeError);
  assert.throws(() => sdkPlugin({ proxy: 'ftp://127.0.0.1:4477' }), RangeError);
  assert.throws(() => sdkPlugin({ proxy: 'http://user:pass@127.0.0.1:4477' }), RangeError);
  assert.throws(
    () => sdkPlugin({ proxy: { target: 'http://127.0.0.1:4477', prefix: '/' } }),
    RangeError,
  );
  assert.throws(
    () => sdkPlugin({ proxy: { target: 'http://127.0.0.1:4477', prefix: '/a/../b' } }),
    RangeError,
  );
  assert.throws(() => sdkPlugin({ themeTokens: { color: 'red' } }), RangeError);
  assert.throws(() => sdkPlugin({ themeTokens: { '--pier-accent': 'red; }' } }), RangeError);
});

test('packaged standalone vite.js serves prebuilt ./assets/pier-html/* and explicit assetsDir without workspace fallback', async (t) => {
  const pkgDir = await mkdtemp(join(tmpdir(), 'pier-vite-packaged-'));
  t.after(() => rm(pkgDir, { recursive: true, force: true }));
  await buildHtmlRuntime(pkgDir);
  await build({
    entryPoints: [fileURLToPath(new URL('../packages/sdk/src/vite.ts', import.meta.url))],
    outfile: join(pkgDir, 'vite.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    external: ['node:*'],
  });
  // Deliberately do NOT copy build-html-runtime.mjs — packaged mode must read sibling ./assets/pier-html/.
  const mod = (await import(pathToFileURL(join(pkgDir, 'vite.mjs')).href)) as {
    pierHtmlRuntime: typeof sdkPlugin;
    pierHtmlRuntimePlugin: typeof sdkPlugin;
  };
  assert.equal(mod.pierHtmlRuntime, mod.pierHtmlRuntimePlugin);
  const plugin = mod.pierHtmlRuntime();
  const emitted = new Map<string, Uint8Array | string>();
  await plugin.generateBundle!.call({
    emitFile(asset) {
      emitted.set(asset.fileName, asset.source);
      return asset.fileName;
    },
  });
  assert.equal(emitted.size, 4);
  assert.ok(emitted.has('pier-html/worker.js'));
  assert.ok(emitted.has('pier-html/quickjs.wasm'));

  // Explicit assetsDir override works identically
  const customPlugin = sdkPlugin({ assetsDir: join(pkgDir, 'assets', 'pier-html') });
  const customEmitted = new Map<string, Uint8Array | string>();
  await customPlugin.generateBundle!.call({
    emitFile(asset) {
      customEmitted.set(asset.fileName, asset.source);
      return asset.fileName;
    },
  });
  assert.equal(customEmitted.size, 4);
});

test('HTML visualization sanitizer permits bounded local SVG <use href="#id"> and blocks external, nested-defs, and excessive <use>', async (t) => {
  assert.equal(drawnAttr('use', 'svg', 'href', '#tcb-normal'), '#tcb-normal');
  assert.equal(drawnAttr('use', 'svg', 'xlink:href', '#curb_1'), '#curb_1');
  assert.equal(drawnAttr('use', 'svg', 'href', 'https://evil.example/x.svg#a'), null);
  assert.equal(drawnAttr('use', 'svg', 'href', 'data:image/svg+xml,<svg/>'), null);
  assert.equal(drawnAttr('use', 'svg', 'href', 'javascript:alert(1)'), null);
  assert.equal(drawnAttr('a', 'svg', 'href', '#local'), null);

  // Local <use> outside <defs> passes; <use> inside <defs> is dropped to prevent billion-laughs recursion.
  const sanitizer = new Sanitizer();
  const clean = sanitizer.clean([
    [
      't',
      3,
      0,
      [
        10,
        'svg',
        [],
        [
          [
            11,
            'defs',
            [],
            [
              [
                12,
                'path',
                [
                  ['id', 'p1'],
                  ['d', 'M0 0 L10 10'],
                ],
                [],
                'svg',
              ],
              [13, 'use', [['href', '#p1']], [], 'svg'],
            ],
            'svg',
          ],
          [14, 'use', [['href', '#p1']], [], 'svg'],
        ],
        'svg',
      ],
    ],
  ]);
  assert.equal(clean.length, 1);
  assert.equal(sanitizer.has(12), true);
  assert.equal(sanitizer.has(13), false, '<use> inside <defs> must be blocked');
  assert.equal(sanitizer.has(14), true, 'local <use> outside <defs> must pass');

  // More than 64 <use> elements in one card are dropped cleanly.
  const capSanitizer = new Sanitizer();
  const uses = Array.from({ length: 70 }, (_, i) => [100 + i, 'use', [['href', '#p1']], [], 'svg']);
  capSanitizer.clean([['t', 3, 0, [50, 'svg', [], uses, 'svg']]]);
  assert.equal(capSanitizer.has(163), true);
  assert.equal(capSanitizer.has(164), false);

  // Built frame.html includes visualize theme tokens and light/dark rules with strict CSP intact.
  const outDir = await mkdtemp(join(tmpdir(), 'pier-frame-tokens-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  await buildHtmlRuntime(outDir);
  const frameHtml = await readFile(join(outDir, 'assets', 'pier-html', 'frame.html'), 'utf8');
  assert.match(frameHtml, /--viz-series-1:/);
  assert.match(frameHtml, /:root\[data-theme="dark"\]/);
  assert.match(frameHtml, /default-src 'none'; script-src 'self'/);
});
