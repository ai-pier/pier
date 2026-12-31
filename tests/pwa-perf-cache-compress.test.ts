import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  negotiateCompressionEncoding,
  resolveStaticCacheControl,
} from '../apps/daemon/src/server/web-static.ts';
import { PierService } from '../packages/core/src/service.ts';

interface MockResponse {
  ok: boolean;
  status: number;
  type: string;
  url: string;
  redirected: boolean;
  body: string;
  headers: Headers;
  clone(): MockResponse;
}

function defaultContentTypeForUrl(url: string): string {
  const lower = url.toLowerCase();
  if (lower.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  if (lower.endsWith('.woff')) return 'font/woff';
  return 'application/octet-stream';
}

function makeResponse(
  body: string,
  {
    status = 200,
    type = 'basic',
    url = 'https://pier.example.com/assets/main-J3YNEOLK.js',
    redirected = false,
    headers = {},
  }: {
    status?: number;
    type?: string;
    url?: string;
    redirected?: boolean;
    headers?: Record<string, string>;
  } = {},
): MockResponse {
  const headerBag = new Headers(headers);
  const res: MockResponse = {
    ok: status >= 200 && status < 300,
    status,
    type,
    url,
    redirected,
    body,
    headers: headerBag,
    clone() {
      return makeResponse(body, {
        status,
        type,
        url,
        redirected,
        headers: Object.fromEntries(headerBag.entries()),
      });
    },
  };
  return res;
}

function createSwHarness(swSource: string, scope = 'https://pier.example.com/') {
  const listeners = new Map<string, (event: unknown) => void>();
  const cacheBuckets = new Map<string, Map<string, MockResponse>>();
  const deletedCaches: string[] = [];
  let claimed = false;
  let skippedWaiting = false;

  const cachesMock = {
    async keys() {
      return [...cacheBuckets.keys()];
    },
    async delete(name: string) {
      deletedCaches.push(name);
      return cacheBuckets.delete(name);
    },
    async open(name: string) {
      let bucket = cacheBuckets.get(name);
      if (!bucket) {
        bucket = new Map<string, MockResponse>();
        cacheBuckets.set(name, bucket);
      }
      return {
        async match(request: { url: string }) {
          return bucket!.get(request.url);
        },
        async put(request: { url: string }, response: MockResponse) {
          bucket!.set(request.url, response);
        },
      };
    },
  };

  let fetchHandler: (request: { url: string }) => Promise<MockResponse> = async (req) =>
    makeResponse(`network:${req.url}`, {
      url: req.url,
      headers: {
        'content-type': defaultContentTypeForUrl(req.url),
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });

  const sandbox = {
    URL,
    URLSearchParams,
    Headers,
    caches: cachesMock,
    fetch: (req: { url: string }) => fetchHandler(req),
    self: {
      registration: {
        scope,
        showNotification: async () => {},
      },
      skipWaiting: () => {
        skippedWaiting = true;
      },
      clients: {
        claim: async () => {
          claimed = true;
        },
        matchAll: async () => [],
        openWindow: async () => undefined,
      },
      addEventListener(type: string, fn: (event: unknown) => void) {
        listeners.set(type, fn);
      },
    },
  };

  vm.runInNewContext(swSource, sandbox);

  return {
    listeners,
    cacheBuckets,
    deletedCaches,
    get claimed() {
      return claimed;
    },
    get skippedWaiting() {
      return skippedWaiting;
    },
    setFetchHandler(fn: (request: { url: string }) => Promise<MockResponse>) {
      fetchHandler = fn;
    },
  };
}

test('daemon static serving supports preCompressed br/gzip negotiation, per-asset Cache-Control, and preserves no-store on API & errors', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-pwa-static-'));
  const webDist = resolve('apps/web/dist');
  const pluginEntryFile = join(dir, 'plugin-entry.js');
  const pluginCssFile = join(dir, 'plugin-style.css');
  const pluginJsSource = `export function mount() { return ${JSON.stringify('pier-plugin-'.repeat(240))}; }\n`;
  const pluginCssSource = `.pier-plugin-panel { color: #112233; }\n`.repeat(120);
  await writeFile(pluginEntryFile, pluginJsSource, 'utf8');
  await writeFile(pluginCssFile, pluginCssSource, 'utf8');

  const journal = new SendJournal(dir);
  const server = buildServer({
    service: new PierService([], () => true),
    journal,
    webRoot: webDist,
    plugins: [
      {
        id: 'perf-sample',
        name: 'Perf Sample',
        protocolVersion: 1,
        version: '0.1.0',
        web: { entryFile: pluginEntryFile, cssFile: pluginCssFile },
      },
    ],
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const indexHtmlRaw = await readFile(join(webDist, 'index.html'));
  const indexHtmlText = indexHtmlRaw.toString('utf8');
  const mainAssetUrl = indexHtmlText.match(/src="(\/assets\/main-[^"]+\.js)"/)?.[1];
  const appCssUrl = indexHtmlText.match(/href="(\/assets\/app-[^"]+\.css)"/)?.[1];
  assert.ok(mainAssetUrl, 'built index.html must reference hashed main JS');
  assert.ok(appCssUrl, 'built index.html must reference hashed app CSS');

  const mainRaw = await readFile(join(webDist, mainAssetUrl.slice(1)));
  const appCssRaw = await readFile(join(webDist, appCssUrl.slice(1)));
  const swRaw = await readFile(join(webDist, 'sw.js'));
  const fontFile = (await readdir(join(webDist, 'assets'))).find((f) => f.endsWith('.woff2'));
  assert.ok(fontFile, 'built assets must include a hashed woff2 font');

  // 1. Accept-Encoding negotiation on hashed JS & CSS (br, gzip, none)
  const mainBr = await server.inject({
    url: mainAssetUrl,
    headers: { 'accept-encoding': 'br, gzip' },
  });
  assert.equal(mainBr.statusCode, 200);
  assert.equal(mainBr.headers['content-encoding'], 'br');
  assert.equal(mainBr.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.match(String(mainBr.headers['vary'] ?? ''), /\bAccept-Encoding\b/i);
  assert.match(String(mainBr.headers['content-type']), /^(?:text|application)\/javascript\b/);
  assert.ok(mainBr.rawPayload.byteLength < mainRaw.byteLength);
  assert.deepEqual(brotliDecompressSync(mainBr.rawPayload), mainRaw);

  const mainGz = await server.inject({
    url: mainAssetUrl,
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(mainGz.statusCode, 200);
  assert.equal(mainGz.headers['content-encoding'], 'gzip');
  assert.equal(mainGz.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.ok(mainGz.rawPayload.byteLength < mainRaw.byteLength);
  assert.deepEqual(gunzipSync(mainGz.rawPayload), mainRaw);

  const mainPlain = await server.inject({ url: mainAssetUrl });
  assert.equal(mainPlain.statusCode, 200);
  assert.equal(mainPlain.headers['content-encoding'], undefined);
  assert.equal(mainPlain.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.match(String(mainPlain.headers['vary'] ?? ''), /\bAccept-Encoding\b/i);
  assert.deepEqual(mainPlain.rawPayload, mainRaw);

  const cssBr = await server.inject({
    url: appCssUrl,
    headers: { 'accept-encoding': 'br' },
  });
  assert.equal(cssBr.statusCode, 200);
  assert.equal(cssBr.headers['content-encoding'], 'br');
  assert.equal(cssBr.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.deepEqual(brotliDecompressSync(cssBr.rawPayload), appCssRaw);

  const fontRes = await server.inject({
    url: `/assets/${fontFile}`,
    headers: { 'accept-encoding': 'br, gzip' },
  });
  assert.equal(fontRes.statusCode, 200);
  assert.equal(fontRes.headers['content-encoding'], undefined);
  assert.equal(fontRes.headers['cache-control'], 'public, max-age=31536000, immutable');

  // RFC 9110 q=0 exclusion on precompressed static assets: gzip;q=0, *;q=1 must NEVER return gzip
  const mainNoGzipWildcard = await server.inject({
    url: mainAssetUrl,
    headers: { 'accept-encoding': 'gzip;q=0, *;q=1' },
  });
  assert.equal(mainNoGzipWildcard.statusCode, 200);
  assert.notEqual(mainNoGzipWildcard.headers['content-encoding'], 'gzip');
  assert.equal(mainNoGzipWildcard.headers['content-encoding'], 'br');
  assert.deepEqual(brotliDecompressSync(mainNoGzipWildcard.rawPayload), mainRaw);

  const mainExcludeBoth = await server.inject({
    url: mainAssetUrl,
    headers: { 'accept-encoding': 'br;q=0, gzip;q=0, *;q=1' },
  });
  assert.equal(mainExcludeBoth.statusCode, 200);
  assert.equal(mainExcludeBoth.headers['content-encoding'], undefined);
  assert.deepEqual(mainExcludeBoth.rawPayload, mainRaw);

  const mainPreferGzip = await server.inject({
    url: mainAssetUrl,
    headers: { 'accept-encoding': 'br;q=0.5, gzip;q=0.9' },
  });
  assert.equal(mainPreferGzip.statusCode, 200);
  assert.equal(mainPreferGzip.headers['content-encoding'], 'gzip');
  assert.deepEqual(gunzipSync(mainPreferGzip.rawPayload), mainRaw);

  // RFC 9110 §12.5.3: explicit rejection of all codings including identity (*;q=0 / identity;q=0) returns 406
  for (const rejectHeader of ['*;q=0', 'br;q=0, gzip;q=0, identity;q=0', 'identity;q=0']) {
    const rejectedRes: Awaited<ReturnType<typeof server.inject>> = await server.inject({
      url: mainAssetUrl,
      headers: { 'accept-encoding': rejectHeader },
    });
    assert.equal(rejectedRes.statusCode, 406, `expected 406 for Accept-Encoding: ${rejectHeader}`);
    assert.equal(rejectedRes.headers['cache-control'], 'no-store');
    assert.match(String(rejectedRes.headers['vary'] ?? ''), /\bAccept-Encoding\b/i);
  }
  const allowIdentityExplicit = await server.inject({
    url: mainAssetUrl,
    headers: { 'accept-encoding': '*;q=0, identity;q=1' },
  });
  assert.equal(allowIdentityExplicit.statusCode, 200);
  assert.equal(allowIdentityExplicit.headers['content-encoding'], undefined);
  assert.deepEqual(allowIdentityExplicit.rawPayload, mainRaw);

  // *;q=0, br;q=1 succeeds with br when .br exists, and returns 406 when only uncompressed identity exists
  const brOnlyJs = await server.inject({
    url: mainAssetUrl,
    headers: { 'accept-encoding': '*;q=0, br;q=1' },
  });
  assert.equal(brOnlyJs.statusCode, 200);
  assert.equal(brOnlyJs.headers['content-encoding'], 'br');
  const brOnlyPng = await server.inject({
    url: '/icons/icon-192.png',
    headers: { 'accept-encoding': '*;q=0, br;q=1' },
  });
  assert.equal(
    brOnlyPng.statusCode,
    406,
    'uncompressed icon must return 406 when identity is excluded',
  );

  // 2. Unhashed icons use public, no-cache (with ETag 304 validation) so icon updates take effect immediately
  for (const iconPath of ['/icons/icon-192.png', '/icons/icon.svg']) {
    const iconRes = await server.inject({ url: iconPath });
    assert.equal(iconRes.statusCode, 200);
    assert.equal(iconRes.headers['cache-control'], 'public, no-cache');
    const iconEtag = String(iconRes.headers['etag'] ?? '');
    assert.ok(iconEtag.length > 0, `${iconPath} must emit ETag`);
    const icon304 = await server.inject({
      url: iconPath,
      headers: { 'if-none-match': iconEtag },
    });
    assert.equal(icon304.statusCode, 304);
    assert.equal(icon304.headers['cache-control'], 'public, no-cache');
  }

  // 3. Entry shell, SW, manifest, and unhashed runtime assets must use no-cache
  for (const entryPath of [
    '/',
    '/index.html',
    '/sw.js',
    '/manifest.webmanifest',
    '/assets/pier-artifact-sandbox.html',
    '/assets/pier-html/worker.js',
  ]) {
    const res = await server.inject({ url: entryPath });
    assert.equal(res.statusCode, 200, `${entryPath} must return 200`);
    assert.equal(res.headers['cache-control'], 'no-cache', `${entryPath} must use no-cache`);
  }

  const rootBr = await server.inject({ url: '/', headers: { 'accept-encoding': 'br' } });
  assert.equal(rootBr.statusCode, 200);
  assert.equal(rootBr.headers['content-encoding'], 'br');
  assert.equal(rootBr.headers['cache-control'], 'no-cache');
  assert.match(String(rootBr.headers['content-type']), /^text\/html\b/);
  assert.deepEqual(brotliDecompressSync(rootBr.rawPayload), indexHtmlRaw);

  const manifestRes = await server.inject({
    url: '/manifest.webmanifest',
    headers: {
      host: '10.37.192.228:4477',
      'x-forwarded-proto': 'https',
      'accept-encoding': 'br',
    },
  });
  assert.equal(manifestRes.statusCode, 200);
  assert.equal(manifestRes.headers['cache-control'], 'no-cache');
  assert.equal(manifestRes.headers['content-encoding'], 'br');
  assert.match(String(manifestRes.headers['content-type']), /^application\/manifest\+json\b/);
  assert.match(String(manifestRes.headers['vary'] ?? ''), /\bAccept-Encoding\b/i);
  const manifestPayload = JSON.parse(
    brotliDecompressSync(manifestRes.rawPayload).toString('utf8'),
  ) as {
    related_applications?: Array<{ platform: string; url?: string; id?: string }>;
  };
  assert.deepEqual(manifestPayload.related_applications, [
    {
      platform: 'webapp',
      url: './manifest.webmanifest',
      id: 'https://10.37.192.228:4477/',
    },
  ]);
  const manifestEtag = String(manifestRes.headers['etag'] ?? '');
  assert.ok(manifestEtag.length > 0, 'manifest response must emit ETag');
  const manifest304 = await server.inject({
    url: '/manifest.webmanifest',
    headers: {
      host: '10.37.192.228:4477',
      'x-forwarded-proto': 'https',
      'accept-encoding': 'br',
      'if-none-match': manifestEtag,
    },
  });
  assert.equal(manifest304.statusCode, 304);
  assert.equal(manifest304.headers['cache-control'], 'no-cache');
  const manifest406 = await server.inject({
    url: '/manifest.webmanifest',
    headers: { 'accept-encoding': '*;q=0' },
  });
  assert.equal(manifest406.statusCode, 406);
  assert.equal(manifest406.headers['cache-control'], 'no-store');

  const swBr = await server.inject({ url: '/sw.js', headers: { 'accept-encoding': 'br' } });
  assert.equal(swBr.statusCode, 200);
  assert.equal(swBr.headers['content-encoding'], 'br');
  assert.equal(swBr.headers['cache-control'], 'no-cache');
  assert.deepEqual(brotliDecompressSync(swBr.rawPayload), swRaw);

  // Conditional ETag 304 keeps the exact Cache-Control policy
  const etag = String(swBr.headers['etag'] ?? '');
  assert.ok(etag.length > 0, 'static responses must emit ETag');
  const swNotModified = await server.inject({
    url: '/sw.js',
    headers: { 'accept-encoding': 'br', 'if-none-match': etag },
  });
  assert.equal(swNotModified.statusCode, 304);
  assert.equal(swNotModified.headers['cache-control'], 'no-cache');

  // 4. API, health probes, and 404 errors must strictly retain Cache-Control: no-store
  for (const [url, expectedStatus] of [
    ['/healthz', 200],
    ['/readyz', 200],
    ['/api/sessions', 401],
    ['/does-not-exist-static.js', 404],
  ] as const) {
    const res = await server.inject({ url });
    assert.equal(res.statusCode, expectedStatus, `${url} status`);
    assert.equal(res.headers['cache-control'], 'no-store', `${url} must stay no-store`);
  }

  // 5. Authenticated plugin web bundles support br/gzip transfer while keeping no-store and auth checks
  assert.equal(
    (await server.inject({ url: '/api/plugins/perf-sample/web/entry.js' })).statusCode,
    401,
  );
  const auth = { authorization: `Bearer ${journal.token}` };
  const pluginJsBr = await server.inject({
    url: '/api/plugins/perf-sample/web/entry.js',
    headers: { ...auth, 'accept-encoding': 'br, gzip' },
  });
  assert.equal(pluginJsBr.statusCode, 200);
  assert.equal(pluginJsBr.headers['cache-control'], 'no-store');
  assert.equal(pluginJsBr.headers['content-encoding'], 'br');
  assert.match(String(pluginJsBr.headers['vary'] ?? ''), /\bAccept-Encoding\b/i);
  assert.equal(brotliDecompressSync(pluginJsBr.rawPayload).toString('utf8'), pluginJsSource);

  const pluginCssGz = await server.inject({
    url: '/api/plugins/perf-sample/web/style.css',
    headers: { ...auth, 'accept-encoding': 'gzip' },
  });
  assert.equal(pluginCssGz.statusCode, 200);
  assert.equal(pluginCssGz.headers['cache-control'], 'no-store');
  assert.equal(pluginCssGz.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(pluginCssGz.rawPayload).toString('utf8'), pluginCssSource);

  const pluginJsPlain = await server.inject({
    url: '/api/plugins/perf-sample/web/entry.js',
    headers: auth,
  });
  assert.equal(pluginJsPlain.statusCode, 200);
  assert.equal(pluginJsPlain.headers['cache-control'], 'no-store');
  assert.equal(pluginJsPlain.headers['content-encoding'], undefined);
  assert.equal(pluginJsPlain.payload, pluginJsSource);

  const pluginRejectAll = await server.inject({
    url: '/api/plugins/perf-sample/web/entry.js',
    headers: { ...auth, 'accept-encoding': '*;q=0' },
  });
  assert.equal(pluginRejectAll.statusCode, 406);
});

test('precompressed static serving never returns gzip when Accept-Encoding has gzip;q=0, *;q=1 even if only .gz exists', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-static-gz-only-'));
  const webRoot = join(dir, 'web');
  const assetsDir = join(webRoot, 'assets');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(assetsDir, { recursive: true });
  await writeFile(join(webRoot, 'index.html'), '<!doctype html><html></html>\n', 'utf8');
  const jsBody = Buffer.from(`export const value = ${JSON.stringify('x'.repeat(4096))};\n`, 'utf8');
  await writeFile(join(assetsDir, 'onlygz-12345678.js'), jsBody);
  await writeFile(join(assetsDir, 'onlygz-12345678.js.gz'), gzipSync(jsBody));

  const journal = new SendJournal(dir);
  const server = buildServer({
    service: new PierService([], () => true),
    journal,
    webRoot,
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const excluded = await server.inject({
    url: '/assets/onlygz-12345678.js',
    headers: { 'accept-encoding': 'gzip;q=0, *;q=1' },
  });
  assert.equal(excluded.statusCode, 200);
  assert.equal(
    excluded.headers['content-encoding'],
    undefined,
    'gzip;q=0 must fall back to identity',
  );
  assert.deepEqual(excluded.rawPayload, jsBody);
});

test('compression negotiation and static cache-control helpers handle edge cases cleanly', () => {
  assert.equal(negotiateCompressionEncoding(undefined), undefined);
  assert.equal(negotiateCompressionEncoding('identity'), undefined);
  assert.equal(negotiateCompressionEncoding('br;q=0, gzip;q=0'), undefined);
  assert.equal(negotiateCompressionEncoding('br;q=0, gzip;q=0, *;q=1'), undefined);
  assert.equal(negotiateCompressionEncoding('gzip;q=0, *;q=1'), 'br');
  assert.equal(negotiateCompressionEncoding('gzip, br'), 'br');
  assert.equal(negotiateCompressionEncoding('br;q=0.5, gzip;q=0.9'), 'gzip');
  assert.equal(negotiateCompressionEncoding('br;q=0, *'), 'gzip');

  assert.equal(
    resolveStaticCacheControl('assets/main-J3YNEOLK.js'),
    'public, max-age=31536000, immutable',
  );
  assert.equal(resolveStaticCacheControl('assets/pier-artifact-sandbox.html'), 'no-cache');
  assert.equal(resolveStaticCacheControl('assets/pier-html/worker.js'), 'no-cache');
  assert.equal(resolveStaticCacheControl('icons/icon-192.png'), 'public, no-cache');
  assert.equal(resolveStaticCacheControl('index.html'), 'no-cache');
  assert.equal(resolveStaticCacheControl('sw.js'), 'no-cache');
  assert.equal(resolveStaticCacheControl('manifest.webmanifest'), 'no-cache');
});

test('built sw.js enforces strict static-asset allowlist, Cache-First hits, response safety guards, and activate cleanup', async () => {
  const swSource = await readFile(resolve('apps/web/dist/sw.js'), 'utf8');
  const cacheMatch = swSource.match(/const CACHE_NAME = '(pier-static-[0-9a-f]{12})';/);
  assert.ok(cacheMatch, 'built sw.js must embed a fingerprinted CACHE_NAME');
  const activeCacheName = cacheMatch[1];

  const harness = createSwHarness(swSource, 'https://pier.example.com/');
  const onInstall = harness.listeners.get('install');
  const onActivate = harness.listeners.get('activate');
  const onFetch = harness.listeners.get('fetch');
  assert.ok(onInstall && onActivate && onFetch, 'sw.js must register install, activate, and fetch');

  // install calls skipWaiting()
  onInstall({});
  assert.equal(harness.skippedWaiting, true);

  // activate deletes old pier-static-* caches, keeps active cache & unrelated caches, and claims clients
  harness.cacheBuckets.set('pier-static-old000000000', new Map());
  harness.cacheBuckets.set('pier-static-legacy', new Map());
  harness.cacheBuckets.set(activeCacheName, new Map());
  harness.cacheBuckets.set('unrelated-app-v1', new Map());
  let activateWait: Promise<unknown> | undefined;
  onActivate({
    waitUntil(p: Promise<unknown>) {
      activateWait = p;
    },
  });
  await activateWait;
  assert.equal(harness.claimed, true);
  assert.equal(harness.cacheBuckets.has('pier-static-old000000000'), false);
  assert.equal(harness.cacheBuckets.has('pier-static-legacy'), false);
  assert.equal(harness.cacheBuckets.has(activeCacheName), true);
  assert.equal(harness.cacheBuckets.has('unrelated-app-v1'), true);

  // Helper to dispatch fetch event and report whether SW intercepted it
  async function dispatchFetch(request: {
    url: string;
    method?: string;
    mode?: string;
    headers?: Headers;
  }) {
    let responsePromise: Promise<MockResponse> | undefined;
    const waits: Promise<unknown>[] = [];
    onFetch!({
      request: {
        method: request.method ?? 'GET',
        mode: request.mode ?? 'cors',
        url: request.url,
        headers: request.headers ?? new Headers(),
      },
      respondWith(p: Promise<MockResponse>) {
        responsePromise = p;
      },
      waitUntil(p: Promise<unknown>) {
        waits.push(p);
      },
    });
    if (!responsePromise) return { intercepted: false as const };
    const response = await responsePromise;
    await Promise.all(waits);
    return { intercepted: true as const, response };
  }

  // Strictly forbidden requests must NEVER be intercepted
  const forbiddenRequests = [
    { url: 'https://pier.example.com/api/sessions' },
    { url: 'https://pier.example.com/api/plugins/matters/web/entry.js' },
    { url: 'https://pier.example.com/healthz' },
    { url: 'https://pier.example.com/readyz' },
    { url: 'https://pier.example.com/' },
    { url: 'https://pier.example.com/index.html' },
    { url: 'https://pier.example.com/vue/' },
    { url: 'https://pier.example.com/sw.js' },
    { url: 'https://pier.example.com/manifest.webmanifest' },
    { url: 'https://pier.example.com/assets/pier-artifact-sandbox.html' },
    { url: 'https://pier.example.com/assets/pier-html/worker.js' },
    { url: 'https://pier.example.com/assets/unhashed.js' },
    { url: 'https://pier.example.com/assets/main-J3YNEOLK.js.map' },
    { url: 'https://pier.example.com/assets/main-J3YNEOLK.js', mode: 'navigate' },
    { url: 'https://pier.example.com/assets/main-J3YNEOLK.js', method: 'POST' },
    {
      url: 'https://pier.example.com/assets/main-J3YNEOLK.js',
      headers: new Headers({ Authorization: 'Bearer secret' }),
    },
    { url: 'https://pier.example.com/assets/main-J3YNEOLK.js?token=secret' },
    { url: 'https://other-origin.example/assets/main-J3YNEOLK.js' },
    { url: 'https://pier.example.com/assets/foo%2f..%2fapi-12345678.js' },
    { url: 'https://pier.example.com/icons/icon-192.png' },
    { url: 'https://pier.example.com/icons/icon.svg' },
  ];

  let networkCalls = 0;
  harness.setFetchHandler(async (req) => {
    networkCalls += 1;
    return makeResponse(`net#${networkCalls}:${req.url}`, {
      url: req.url,
      headers: {
        'content-type': defaultContentTypeForUrl(req.url),
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });
  });

  for (const req of forbiddenRequests) {
    const result = await dispatchFetch(req);
    assert.equal(result.intercepted, false, `must not intercept ${req.method ?? 'GET'} ${req.url}`);
  }
  assert.equal(networkCalls, 0);
  assert.equal(harness.cacheBuckets.get(activeCacheName)!.size, 0);

  // Allowlisted hashed immutable assets use Cache-First (never unhashed /icons/*)
  for (const url of [
    'https://pier.example.com/assets/main-J3YNEOLK.js',
    'https://pier.example.com/assets/app-MGQC6LG4.css',
    'https://pier.example.com/assets/inter-latin-NRMW37G5.woff2',
    'https://pier.example.com/assets/logo-ABCDEF12.svg',
    'https://pier.example.com/assets/preview-ABCDEF12.png',
  ]) {
    const before: number = networkCalls;
    const first = await dispatchFetch({ url });
    assert.equal(first.intercepted, true, `must intercept ${url}`);
    assert.equal(networkCalls, before + 1);
    const second = await dispatchFetch({ url });
    assert.equal(second.intercepted, true);
    assert.equal(networkCalls, before + 1, `second fetch for ${url} must hit SW cache`);
    assert.equal(second.response.body, first.response.body);
  }

  // Non-200, non-basic, redirected, URL-mismatched, private/no-cache/no-store, and
  // wrong Content-Type (e.g. text/html login page) responses must NEVER be cached.
  const uncacheableCases: Array<{
    url: string;
    status: number;
    type: string;
    responseUrl?: string;
    redirected?: boolean;
    headers?: Record<string, string>;
  }> = [
    {
      url: 'https://pier.example.com/assets/chunk-ERR40400.js',
      status: 404,
      type: 'basic',
      headers: { 'content-type': 'text/javascript' },
    },
    {
      url: 'https://pier.example.com/assets/chunk-OPAQUE00.js',
      status: 200,
      type: 'opaque',
      headers: { 'content-type': 'text/javascript' },
    },
    {
      url: 'https://pier.example.com/assets/chunk-NOSTORE0.js',
      status: 200,
      type: 'basic',
      headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store' },
    },
    {
      url: 'https://pier.example.com/assets/chunk-PRIVATE0.js',
      status: 200,
      type: 'basic',
      headers: { 'content-type': 'text/javascript', 'cache-control': 'private, max-age=3600' },
    },
    {
      url: 'https://pier.example.com/assets/chunk-NOCACHE0.js',
      status: 200,
      type: 'basic',
      headers: { 'content-type': 'text/javascript', 'cache-control': 'no-cache' },
    },
    {
      url: 'https://pier.example.com/assets/chunk-REDIRECT.js',
      status: 200,
      type: 'basic',
      redirected: true,
      responseUrl: 'https://pier.example.com/login',
      headers: { 'content-type': 'text/html; charset=utf-8' },
    },
    {
      url: 'https://pier.example.com/assets/chunk-LOGINHTM.js',
      status: 200,
      type: 'basic',
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      },
    },
    {
      url: 'https://pier.example.com/assets/chunk-URLMISMA.js',
      status: 200,
      type: 'basic',
      redirected: false,
      responseUrl: 'https://pier.example.com/assets/other-12345678.js',
      headers: { 'content-type': 'text/javascript' },
    },
    {
      url: 'https://pier.example.com/assets/chunk-WRONGMIM.css',
      status: 200,
      type: 'basic',
      headers: { 'content-type': 'text/javascript' },
    },
    {
      url: 'https://pier.example.com/assets/chunk-NOMIME00.js',
      status: 200,
      type: 'basic',
      headers: {},
    },
  ];
  for (const scenario of uncacheableCases) {
    harness.setFetchHandler(async () =>
      makeResponse('<html>login</html>', {
        status: scenario.status,
        type: scenario.type,
        url: scenario.responseUrl ?? scenario.url,
        redirected: scenario.redirected ?? false,
        headers: scenario.headers,
      }),
    );
    const res = await dispatchFetch({ url: scenario.url });
    assert.equal(res.intercepted, true);
    assert.equal(
      harness.cacheBuckets.get(activeCacheName)!.has(scenario.url),
      false,
      `must not cache response for ${scenario.url}`,
    );
  }

  // Subpath deployment scope (/pier-hub/) isolates allowlist to its own prefix
  const subpathHarness = createSwHarness(swSource, 'https://pier.example.com/pier-hub/');
  const subpathFetch = subpathHarness.listeners.get('fetch')!;
  let subpathIntercepted = false;
  subpathFetch({
    request: {
      method: 'GET',
      mode: 'cors',
      url: 'https://pier.example.com/assets/main-J3YNEOLK.js',
      headers: new Headers(),
    },
    respondWith() {
      subpathIntercepted = true;
    },
  });
  assert.equal(subpathIntercepted, false, 'subpath SW must not intercept root-level /assets/*');

  let subpathAssetPromise: Promise<MockResponse> | undefined;
  subpathFetch({
    request: {
      method: 'GET',
      mode: 'cors',
      url: 'https://pier.example.com/pier-hub/assets/main-J3YNEOLK.js',
      headers: new Headers(),
    },
    respondWith(p: Promise<MockResponse>) {
      subpathAssetPromise = p;
    },
  });
  assert.ok(subpathAssetPromise, 'subpath SW must intercept /pier-hub/assets/<hashed>.js');
  await subpathAssetPromise;
});

test('built sw.js clones responses synchronously and serializes follow-up reads behind in-flight cache.put writes', async () => {
  const swSource = await readFile(resolve('apps/web/dist/sw.js'), 'utf8');
  const cacheMatch = swSource.match(/const CACHE_NAME = '(pier-static-[0-9a-f]{12})';/);
  assert.ok(cacheMatch, 'built sw.js must embed a fingerprinted CACHE_NAME');
  const activeCacheName = cacheMatch[1];

  const listeners = new Map<string, (event: unknown) => void>();
  const cacheBuckets = new Map<string, Map<string, MockResponse>>();
  let putGate: Promise<void> | undefined;
  let putFailNext = false;
  let putStarted = 0;

  const cachesMock = {
    async keys() {
      return [...cacheBuckets.keys()];
    },
    async delete(name: string) {
      return cacheBuckets.delete(name);
    },
    async open(name: string) {
      let bucket = cacheBuckets.get(name);
      if (!bucket) {
        bucket = new Map<string, MockResponse>();
        cacheBuckets.set(name, bucket);
      }
      return {
        async match(request: { url: string }) {
          return bucket!.get(request.url);
        },
        async put(request: { url: string }, response: MockResponse) {
          putStarted += 1;
          if (putGate) await putGate;
          if (putFailNext) {
            putFailNext = false;
            throw new Error('QuotaExceededError');
          }
          bucket!.set(request.url, response);
        },
      };
    },
  };

  let networkCalls = 0;
  let cloneFailNext = false;
  const sandbox = {
    URL,
    URLSearchParams,
    Headers,
    caches: cachesMock,
    fetch: async (req: { url: string }) => {
      networkCalls += 1;
      let consumed = false;
      const failClone = cloneFailNext;
      cloneFailNext = false;
      const headers = new Headers({
        'content-type': defaultContentTypeForUrl(req.url),
        'cache-control': 'public, max-age=31536000, immutable',
      });
      const live: MockResponse & { markConsumed(): void } = {
        ok: true,
        status: 200,
        type: 'basic',
        url: req.url,
        redirected: false,
        body: `net#${networkCalls}:${req.url}`,
        headers,
        markConsumed() {
          consumed = true;
        },
        clone() {
          if (consumed || failClone) {
            throw new TypeError("Failed to execute 'clone' on 'Response': body is already used");
          }
          return makeResponse(live.body, {
            url: live.url,
            headers: Object.fromEntries(headers.entries()),
          });
        },
      };
      return live;
    },
    self: {
      registration: {
        scope: 'https://pier.example.com/',
        showNotification: async () => {},
      },
      skipWaiting: () => {},
      clients: {
        claim: async () => {},
        matchAll: async () => [],
        openWindow: async () => undefined,
      },
      addEventListener(type: string, fn: (event: unknown) => void) {
        listeners.set(type, fn);
      },
    },
  };

  vm.runInNewContext(swSource, sandbox);
  const onFetch = listeners.get('fetch');
  assert.ok(onFetch, 'sw.js must register fetch');

  function startFetch(url: string) {
    let responsePromise: Promise<MockResponse & { markConsumed?: () => void }> | undefined;
    const waits: Promise<unknown>[] = [];
    onFetch!({
      request: {
        method: 'GET',
        mode: 'cors',
        url,
        headers: new Headers(),
      },
      respondWith(p: Promise<MockResponse & { markConsumed?: () => void }>) {
        responsePromise = p;
      },
      waitUntil(p: Promise<unknown>) {
        waits.push(p);
      },
    });
    assert.ok(responsePromise, `must intercept ${url}`);
    return { responsePromise, waits };
  }

  // 1. Slow disk cache.put() must NOT block r1 from streaming to the page, must clone synchronously
  //    before r1's body is consumed, and must prevent an immediate follow-up r2 from missing cache.
  let releasePut!: () => void;
  putGate = new Promise<void>((resolve) => {
    releasePut = resolve;
  });
  const targetUrl = 'https://pier.example.com/assets/slow-put-AAAA1111.js';
  const r1 = startFetch(targetUrl);
  const r1Res = await r1.responsePromise;
  // Simulate browser immediately consuming r1's body stream on return; any post-return clone() would throw.
  r1Res.markConsumed?.();
  assert.throws(() => r1Res.clone(), /already used/);
  assert.equal(networkCalls, 1, 'r1 must fetch once from network');
  assert.equal(putStarted, 1, 'r1 must start cache.put synchronously before returning response');
  assert.equal(
    cacheBuckets.get(activeCacheName)?.has(targetUrl) ?? false,
    false,
    'r1 must return before slow cache.put finishes committing',
  );

  // Immediately fire r2 while r1's cache.put is still committing
  const r2 = startFetch(targetUrl);
  let r2SettledBeforeCommit = false;
  void r2.responsePromise.then(() => {
    r2SettledBeforeCommit = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(r2SettledBeforeCommit, false, 'r2 must wait on in-flight write for same URL');

  // Commit r1's write -> r2 must resolve directly from cache with 0 extra network requests
  releasePut();
  const r2Res = await r2.responsePromise;
  await Promise.all([...r1.waits, ...r2.waits]);
  assert.equal(networkCalls, 1, 'r2 must hit SW cache instead of issuing a second network request');
  assert.equal(r2Res.body, r1Res.body);
  assert.equal(cacheBuckets.get(activeCacheName)?.has(targetUrl), true);

  // 2. A rejected cache.put() (e.g., quota exceeded) must resolve cleanly without poisoning future fetches
  let releaseFailPut!: () => void;
  putGate = new Promise<void>((resolve) => {
    releaseFailPut = resolve;
  });
  putFailNext = true;
  const failUrl = 'https://pier.example.com/assets/quota-fail-BBBB2222.js';
  const f1 = startFetch(failUrl);
  const f1Res = await f1.responsePromise;
  assert.equal(networkCalls, 2);
  const f2 = startFetch(failUrl);
  releaseFailPut();
  putGate = undefined;
  const f2Res = await f2.responsePromise;
  await Promise.all([...f1.waits, ...f2.waits]);
  assert.equal(networkCalls, 3, 'after failed cache write, follow-up fetch falls back cleanly');
  assert.equal(f1Res.status, 200);
  assert.equal(f2Res.status, 200);
  assert.equal(cacheBuckets.get(activeCacheName)?.has(failUrl), true);

  // 3. Uncloneable response body must still deliver the live response cleanly without caching
  cloneFailNext = true;
  const uncloneableUrl = 'https://pier.example.com/assets/uncloneable-CCCC3333.js';
  const u1 = startFetch(uncloneableUrl);
  const u1Res = await u1.responsePromise;
  await Promise.all(u1.waits);
  assert.equal(u1Res.status, 200);
  assert.equal(cacheBuckets.get(activeCacheName)?.has(uncloneableUrl), false);
});

test('manifest.webmanifest declares stable id, desktop launch/shortcuts metadata, and separated icon purposes', async () => {
  const manifest = JSON.parse(
    await readFile(resolve('apps/web/dist/manifest.webmanifest'), 'utf8'),
  ) as {
    id?: string;
    start_url?: string;
    scope?: string;
    prefer_related_applications?: boolean;
    related_applications?: Array<{ platform: string; url?: string; id?: string }>;
    launch_handler?: { client_mode?: string[] };
    shortcuts?: Array<{ name: string; url: string }>;
    icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
  };
  assert.equal(manifest.id, './');
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.prefer_related_applications, false);
  assert.deepEqual(manifest.related_applications, [
    { platform: 'webapp', url: './manifest.webmanifest' },
  ]);
  assert.deepEqual(manifest.launch_handler?.client_mode, ['focus-existing', 'auto']);
  assert.deepEqual(
    manifest.shortcuts?.map((s) => s.url),
    ['./#compose=1', './?view=plugins', './?view=settings'],
  );
  for (const icon of manifest.icons) {
    assert.notEqual(icon.purpose, 'any maskable');
  }
  for (const size of ['192x192', '512x512']) {
    const matching = manifest.icons.filter((icon) => icon.sizes === size);
    const purposes = matching.map((icon) => icon.purpose).sort();
    assert.deepEqual(purposes, ['any', 'maskable'], `icon ${size} must separate any and maskable`);
  }
});

test('content-hashed plugin assets support private no-cache + ETag 304, Vary on all sizes/HEAD, same-size mtime replacement, and strict multi-tenant auth-first no-store', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-plugin-hash-cache-'));
  const userEntryFile = join(dir, 'user-entry.js');
  const userCssFile = join(dir, 'user-style.css');
  const tinyCssFile = join(dir, 'tiny-style.css');
  const adminEntryFile = join(dir, 'admin-entry.js');
  const userJsV1 = `export function register() { return ${JSON.stringify('u1-'.repeat(600))}; }\n`;
  const userCssV1 = `.user-plugin { content: ${JSON.stringify('c1-'.repeat(600))}; }\n`;
  const tinyCss = `.t{color:red}\n`;
  const adminJsV1 = `export function register() { return ${JSON.stringify('a1-'.repeat(600))}; }\n`;
  await writeFile(userEntryFile, userJsV1, 'utf8');
  await writeFile(userCssFile, userCssV1, 'utf8');
  await writeFile(tinyCssFile, tinyCss, 'utf8');
  await writeFile(adminEntryFile, adminJsV1, 'utf8');

  const journal = new SendJournal(dir);
  const server = buildServer({
    service: new PierService([], () => true),
    journal,
    webRoot: resolve('apps/web/dist'),
    policy: {
      resolvePrincipal(req) {
        const auth = req.headers.authorization;
        if (auth === 'Bearer tenant-user-tok') {
          return { id: 'tenant-alice', role: 'user' as const };
        }
        return undefined;
      },
    },
    plugins: [
      {
        protocolVersion: 1,
        id: 'user-cached',
        name: 'User Cached Plugin',
        version: '1.0.0',
        server(host) {
          host.registerRoutes(() => {}, { allowUserPrincipals: true });
        },
        web: { entryFile: userEntryFile, cssFile: userCssFile },
      },
      {
        protocolVersion: 1,
        id: 'tiny-cached',
        name: 'Tiny CSS Plugin',
        version: '1.0.0',
        server(host) {
          host.registerRoutes(() => {}, { allowUserPrincipals: true });
        },
        web: { entryFile: userEntryFile, cssFile: tinyCssFile },
      },
      {
        protocolVersion: 1,
        id: 'admin-only-cached',
        name: 'Admin Only Cached Plugin',
        version: '1.0.0',
        web: { entryFile: adminEntryFile },
      },
    ],
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const adminAuth = { authorization: `Bearer ${journal.token}` };
  const userAuth = { authorization: 'Bearer tenant-user-tok' };

  // 1. Admin discovery returns content hashes & byte sizes for all plugins
  const adminListRes = await server.inject({ url: '/api/plugins', headers: adminAuth });
  assert.equal(adminListRes.statusCode, 200);
  const adminPlugins = adminListRes.json<
    Array<{
      id: string;
      web?: {
        entryUrl: string;
        cssUrl?: string;
        entryHash?: string;
        cssHash?: string;
        entryBytes?: number;
      };
    }>
  >();
  const userPluginMeta = adminPlugins.find((p) => p.id === 'user-cached')?.web;
  const tinyPluginMeta = adminPlugins.find((p) => p.id === 'tiny-cached')?.web;
  const adminPluginMeta = adminPlugins.find((p) => p.id === 'admin-only-cached')?.web;
  assert.ok(userPluginMeta?.entryHash && /^[0-9a-f]{16}$/.test(userPluginMeta.entryHash));
  assert.ok(userPluginMeta?.cssHash && /^[0-9a-f]{16}$/.test(userPluginMeta.cssHash));
  assert.equal(userPluginMeta?.entryBytes, Buffer.byteLength(userJsV1, 'utf8'));
  assert.ok(tinyPluginMeta?.cssHash && /^[0-9a-f]{16}$/.test(tinyPluginMeta.cssHash));
  assert.ok(adminPluginMeta?.entryHash && /^[0-9a-f]{16}$/.test(adminPluginMeta.entryHash));

  // 2. Non-admin discovery only reveals user-enabled plugins and never leaks admin plugin hash
  const userListRes = await server.inject({ url: '/api/plugins', headers: userAuth });
  assert.equal(userListRes.statusCode, 200);
  const userPlugins = userListRes.json<Array<{ id: string }>>();
  assert.deepEqual(
    userPlugins.map((p) => p.id),
    ['user-cached', 'tiny-cached'],
  );

  // 3. Matching ?v=<entryHash> returns private, no-cache + ETag + br compression + Vary + 304 + HEAD
  const hashedJsRes = await server.inject({
    url: `${userPluginMeta.entryUrl}?v=${userPluginMeta.entryHash}`,
    headers: { ...userAuth, 'accept-encoding': 'br, gzip' },
  });
  assert.equal(hashedJsRes.statusCode, 200);
  assert.equal(hashedJsRes.headers['cache-control'], 'private, no-cache');
  assert.equal(hashedJsRes.headers['content-encoding'], 'br');
  assert.match(String(hashedJsRes.headers['vary'] ?? ''), /\bAccept-Encoding\b/i);
  const jsEtag = String(hashedJsRes.headers['etag'] ?? '');
  assert.equal(jsEtag, `"${userPluginMeta.entryHash}-br"`);
  assert.equal(brotliDecompressSync(hashedJsRes.rawPayload).toString('utf8'), userJsV1);

  const notModifiedRes = await server.inject({
    url: `${userPluginMeta.entryUrl}?v=${userPluginMeta.entryHash}`,
    headers: { ...userAuth, 'accept-encoding': 'br, gzip', 'if-none-match': jsEtag },
  });
  assert.equal(notModifiedRes.statusCode, 304);
  assert.equal(notModifiedRes.headers['cache-control'], 'private, no-cache');
  assert.equal(notModifiedRes.headers['etag'], jsEtag);
  assert.match(String(notModifiedRes.headers['vary'] ?? ''), /\bAccept-Encoding\b/i);
  assert.equal(notModifiedRes.rawPayload.byteLength, 0);

  // Tiny <= 20B file and HEAD still emit Vary: Accept-Encoding
  const tinyRes = await server.inject({
    url: `${tinyPluginMeta.cssUrl}?v=${tinyPluginMeta.cssHash}`,
    headers: { ...userAuth, 'accept-encoding': 'br, gzip' },
  });
  assert.equal(tinyRes.statusCode, 200);
  assert.equal(tinyRes.headers['cache-control'], 'private, no-cache');
  assert.match(String(tinyRes.headers['vary'] ?? ''), /\bAccept-Encoding\b/i);

  const headRes = await server.inject({
    method: 'HEAD',
    url: `${userPluginMeta.entryUrl}?v=${userPluginMeta.entryHash}`,
    headers: { ...userAuth, 'accept-encoding': 'br, gzip' },
  });
  assert.equal(headRes.statusCode, 200);
  assert.equal(headRes.headers['cache-control'], 'private, no-cache');
  assert.match(String(headRes.headers['vary'] ?? ''), /\bAccept-Encoding\b/i);

  // 4. Stale / mismatched ?v= and unversioned requests strictly stay no-store
  for (const staleUrl of [
    userPluginMeta.entryUrl,
    `${userPluginMeta.entryUrl}?v=deadbeef00000000`,
  ]) {
    const staleRes = await server.inject({
      url: staleUrl,
      headers: { ...userAuth, 'accept-encoding': 'br' },
    });
    assert.equal(staleRes.statusCode, 200);
    assert.equal(staleRes.headers['cache-control'], 'no-store');
    assert.equal(staleRes.headers['etag'], jsEtag);
  }

  // 5. Security redline: auth precedes conditional 304 — 401/403 MUST remain no-store even with valid ?v= & If-None-Match
  const adminJsRes = await server.inject({
    url: `${adminPluginMeta.entryUrl}?v=${adminPluginMeta.entryHash}`,
    headers: { ...adminAuth, 'accept-encoding': 'br' },
  });
  assert.equal(adminJsRes.statusCode, 200);
  const adminEtag = String(adminJsRes.headers['etag'] ?? '');
  assert.ok(adminEtag.length > 0);

  const unauthHashed = await server.inject({
    url: `${adminPluginMeta.entryUrl}?v=${adminPluginMeta.entryHash}`,
    headers: { 'accept-encoding': 'br', 'if-none-match': adminEtag },
  });
  assert.equal(unauthHashed.statusCode, 401);
  assert.equal(unauthHashed.headers['cache-control'], 'no-store');

  const forbiddenHashed = await server.inject({
    url: `${adminPluginMeta.entryUrl}?v=${adminPluginMeta.entryHash}`,
    headers: { ...userAuth, 'accept-encoding': 'br', 'if-none-match': adminEtag },
  });
  assert.equal(forbiddenHashed.statusCode, 403);
  assert.equal(forbiddenHashed.headers['cache-control'], 'no-store');

  // 6. Adversarial: same-size, same-mtimeMs atomic replacement invalidates identity, gzip, br, and 304
  const v1Stat = await stat(userEntryFile);
  const userJsV1Gzip = await server.inject({
    url: `${userPluginMeta.entryUrl}?v=${userPluginMeta.entryHash}`,
    headers: { ...userAuth, 'accept-encoding': 'gzip' },
  });
  const v1GzipEtag = String(userJsV1Gzip.headers['etag'] ?? '');
  const userJsV1Id = await server.inject({
    url: `${userPluginMeta.entryUrl}?v=${userPluginMeta.entryHash}`,
    headers: { ...userAuth, 'accept-encoding': 'identity' },
  });
  const v1IdEtag = String(userJsV1Id.headers['etag'] ?? '');

  const userJsV2SameSize = `export function register() { return ${JSON.stringify('u2-'.repeat(600))}; }\n`;
  assert.equal(Buffer.byteLength(userJsV2SameSize, 'utf8'), Buffer.byteLength(userJsV1, 'utf8'));
  const stagedFile = join(dir, 'user-entry-v2.tmp');
  await writeFile(stagedFile, userJsV2SameSize, 'utf8');
  await utimes(stagedFile, v1Stat.atime, v1Stat.mtime);
  await rename(stagedFile, userEntryFile);

  const afterReplaceList = (await server.inject({ url: '/api/plugins', headers: userAuth })).json<
    Array<{ id: string; web?: { entryHash?: string } }>
  >();
  const newHash = afterReplaceList.find((p) => p.id === 'user-cached')?.web?.entryHash;
  assert.ok(
    newHash && newHash !== userPluginMeta.entryHash,
    '5-tuple stat must detect same-size/same-mtime atomic replace',
  );

  const replaceCases: ReadonlyArray<readonly [string, string, (b: Buffer) => string]> = [
    ['br', jsEtag, (b) => brotliDecompressSync(b).toString('utf8')],
    ['gzip', v1GzipEtag, (b) => gunzipSync(b).toString('utf8')],
    ['identity', v1IdEtag, (b) => b.toString('utf8')],
  ];
  for (const [enc, oldEtag, decode] of replaceCases) {
    const replacedRes: Awaited<ReturnType<typeof server.inject>> = await server.inject({
      url: `${userPluginMeta.entryUrl}?v=${newHash}`,
      headers: { ...userAuth, 'accept-encoding': enc, 'if-none-match': oldEtag },
    });
    assert.equal(
      replacedRes.statusCode,
      200,
      `${enc}: stale V1 ETag must return 200 after same-size replace`,
    );
    assert.equal(replacedRes.headers['cache-control'], 'private, no-cache');
    assert.notEqual(replacedRes.headers['etag'], oldEtag);
    assert.equal(
      decode(replacedRes.rawPayload),
      userJsV2SameSize,
      `${enc}: must serve V2 bytes, never stale V1`,
    );
  }

  const oldHashAfterUpgrade = await server.inject({
    url: `${userPluginMeta.entryUrl}?v=${userPluginMeta.entryHash}`,
    headers: { ...userAuth, 'accept-encoding': 'identity' },
  });
  assert.equal(oldHashAfterUpgrade.statusCode, 200);
  assert.equal(oldHashAfterUpgrade.headers['cache-control'], 'no-store');
  assert.equal(oldHashAfterUpgrade.payload, userJsV2SameSize);
});
