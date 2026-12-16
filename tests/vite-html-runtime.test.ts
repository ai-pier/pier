import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildHtmlRuntime } from '../packages/react/build-html-runtime.mjs';
import { pierHtmlRuntimePlugin as vuePlugin } from '../packages/vue/vite.mjs';
import { pierHtmlRuntimePlugin as reactPlugin } from '../packages/react/vite.mjs';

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

test('pierHtmlRuntimePlugin serves QuickJS assets with strict CSP in Vite dev/preview and emits them on build', async (t) => {
  const plugin = vuePlugin();
  assert.equal(plugin.name, 'pier-html-runtime');
  assert.equal(typeof reactPlugin, 'function');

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

test('pierHtmlRuntimePlugin honors custom outDir, base option, and relative Vite base', async (t) => {
  const plugin = reactPlugin({ outDir: '/assets/pier-html/', base: '/console' });
  plugin.configResolved?.({ base: './' });

  const emitted: string[] = [];
  await plugin.generateBundle!.call({
    emitFile(asset) {
      emitted.push(asset.fileName);
      return asset.fileName;
    },
  });
  assert.deepEqual(emitted.sort(), [
    'assets/pier-html/frame.html',
    'assets/pier-html/frame.js',
    'assets/pier-html/quickjs.wasm',
    'assets/pier-html/worker.js',
  ]);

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

  // Reject empty or path-traversal outDir options up front.
  assert.throws(() => vuePlugin({ outDir: '' }), RangeError);
  assert.throws(() => vuePlugin({ outDir: '../escape' }), RangeError);
});

test('packaged vite.mjs serves prebuilt ./assets/pier-html/* without build-html-runtime fallback', async (t) => {
  const pkgDir = await mkdtemp(join(tmpdir(), 'pier-vite-packaged-'));
  t.after(() => rm(pkgDir, { recursive: true, force: true }));
  await buildHtmlRuntime(pkgDir);
  await copyFile(
    fileURLToPath(new URL('../packages/react/vite.mjs', import.meta.url)),
    join(pkgDir, 'vite.mjs'),
  );
  // Deliberately do NOT copy build-html-runtime.mjs — packaged mode must read sibling ./assets/pier-html/.
  const mod = (await import(pathToFileURL(join(pkgDir, 'vite.mjs')).href)) as {
    pierHtmlRuntimePlugin: typeof vuePlugin;
  };
  const plugin = mod.pierHtmlRuntimePlugin();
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
});
