import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  MIN_COMPRESS_BYTES,
  isCompressibleContentType,
  negotiateEncoding,
  parseAcceptEncoding,
} from '../apps/daemon/src/server/compression.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import type { Adapter, Message, NativeChange, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';

interface RawHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function rawRequest(
  baseUrl: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = http.request(
      url,
      {
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function createCompressionFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-compression-'));
  const now = new Date().toISOString();
  const sessions: NativeSession[] = Array.from({ length: 48 }, (_, i) => ({
    nativeId: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`,
    title: `Compression test session #${i} with realistic title payload for JSON catalog`,
    cwd: join(dir, 'workspace', `project-${i % 6}`),
    updatedAt: now,
    activity: { state: 'idle' },
  }));
  const messages: Message[] = Array.from({ length: 24 }, (_, i) => ({
    id: `m-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Turn message #${i}: `.padEnd(180, 'abcdef0123456789 '),
    at: now,
  }));

  let publish: ((change: NativeChange) => void) | undefined;
  let createCalls = 0;
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return sessions;
    },
    async lookup(nativeId) {
      const found = sessions.find((item) => item.nativeId === nativeId);
      if (!found) throw new Error('not found');
      return found;
    },
    async read(nativeId) {
      const found = sessions.find((item) => item.nativeId === nativeId);
      if (!found) throw new Error('not found');
      return { session: found, messages: [...messages], access: { mode: 'reply' } };
    },
    async observe(listener) {
      publish = listener;
      return () => {
        publish = undefined;
      };
    },
    async create(_cwd, _text) {
      createCalls += 1;
      return { nativeId: `22222222-2222-4222-8222-${String(createCalls).padStart(12, '0')}` };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };

  const entryFile = join(dir, 'plugin-entry.js');
  const cssFile = join(dir, 'plugin-style.css');
  const pluginJs =
    'export function register(host) {\n' +
    Array.from({ length: 120 }, (_, i) => `  const item_${i} = "plugin-asset-line-${i}";`).join(
      '\n',
    ) +
    '\n  return () => {};\n}\n';
  const pluginCss = Array.from(
    { length: 120 },
    (_, i) => `.compression-test-rule-${i} { padding: ${i % 8}px; color: var(--ink-primary); }`,
  ).join('\n');
  await writeFile(entryFile, pluginJs, 'utf8');
  await writeFile(cssFile, pluginCss, 'utf8');

  const service = new PierService([{ adapter, source: 'compression-test' }], () => true);
  const journal = new SendJournal(dir);
  const server = buildServer({
    service,
    journal,
    policy: { allowedOrigins: ['https://console.example.test'] },
    plugins: [
      {
        id: 'compress-demo',
        name: 'Compress Demo',
        protocolVersion: 1,
        web: { entryFile, cssFile },
      },
    ],
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const firstId = (await service.list()).sessions[0]!.id;
  return {
    baseUrl,
    dir,
    token: journal.token,
    firstId,
    pluginJs,
    pluginCss,
    getCreateCalls: () => createCalls,
    emitSessionChange() {
      publish?.({ nativeId: sessions[0]!.nativeId, scope: 'messages' });
    },
  };
}

test('negotiateEncoding and isCompressibleContentType enforce RFC 9110 weights and exclusions', () => {
  assert.equal(negotiateEncoding('br, gzip, deflate'), 'br');
  assert.equal(negotiateEncoding('gzip, br'), 'br');
  assert.equal(negotiateEncoding('gzip;q=1.0, br;q=0.5'), 'gzip');
  assert.equal(negotiateEncoding('br;q=0, gzip'), 'gzip');
  assert.equal(negotiateEncoding('br;q=0, x-gzip;q=0.8'), 'gzip');
  assert.equal(negotiateEncoding('br;q=0, *'), 'gzip');
  assert.equal(negotiateEncoding('gzip;q=0, *'), 'br');
  assert.equal(negotiateEncoding('br;q=0, gzip;q=0'), null);
  assert.equal(negotiateEncoding('identity'), null);
  assert.equal(negotiateEncoding('*;q=0'), null);
  assert.equal(negotiateEncoding(undefined), null);
  assert.equal(negotiateEncoding(''), null);

  assert.deepEqual(parseAcceptEncoding('*;q=0'), { accepted: [], identityAcceptable: false });
  assert.deepEqual(parseAcceptEncoding('br;q=0, gzip;q=0, identity;q=0'), {
    accepted: [],
    identityAcceptable: false,
  });
  assert.deepEqual(parseAcceptEncoding('*;q=0, identity;q=1'), {
    accepted: [],
    identityAcceptable: true,
  });
  assert.deepEqual(parseAcceptEncoding('*;q=0, br;q=1'), {
    accepted: ['br'],
    identityAcceptable: false,
  });
  assert.deepEqual(parseAcceptEncoding('br;q=0, gzip;q=0'), {
    accepted: [],
    identityAcceptable: true,
  });
  assert.deepEqual(parseAcceptEncoding(undefined), { accepted: [], identityAcceptable: true });

  assert.equal(isCompressibleContentType('application/json; charset=utf-8'), true);
  assert.equal(isCompressibleContentType('text/javascript; charset=utf-8'), true);
  assert.equal(isCompressibleContentType('application/javascript'), true);
  assert.equal(isCompressibleContentType('text/css; charset=utf-8'), true);
  assert.equal(isCompressibleContentType('text/html; charset=utf-8'), true);
  assert.equal(isCompressibleContentType('text/plain'), true);
  assert.equal(isCompressibleContentType('image/svg+xml'), true);
  assert.equal(isCompressibleContentType('application/manifest+json'), true);
  assert.equal(isCompressibleContentType('text/event-stream'), false);
  assert.equal(isCompressibleContentType('text/event-stream; charset=utf-8'), false);
  assert.equal(isCompressibleContentType('image/png'), false);
  assert.equal(isCompressibleContentType('application/octet-stream'), false);
});

test('large JSON responses compress with br and gzip, set Vary, and preserve ETag 304 flow', async (t) => {
  const { baseUrl, token, firstId } = await createCompressionFixture(t);
  const auth = { authorization: `Bearer ${token}` };

  const identityRes = await rawRequest(baseUrl, '/api/sessions', {
    headers: { ...auth, 'accept-encoding': 'identity' },
  });
  assert.equal(identityRes.status, 200);
  assert.equal(identityRes.headers['content-encoding'], undefined);
  assert.match(String(identityRes.headers.vary ?? ''), /Accept-Encoding/i);
  assert.ok(identityRes.body.byteLength >= MIN_COMPRESS_BYTES);
  const rawJsonText = identityRes.body.toString('utf8');

  // Brotli
  const brRes = await rawRequest(baseUrl, '/api/sessions', {
    headers: { ...auth, 'accept-encoding': 'gzip, deflate, br' },
  });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.headers['content-encoding'], 'br');
  assert.match(String(brRes.headers.vary ?? ''), /Accept-Encoding/i);
  assert.ok(
    brRes.body.byteLength < identityRes.body.byteLength * 0.4,
    `expected strong br compression, got ${brRes.body.byteLength} vs ${identityRes.body.byteLength}`,
  );
  assert.equal(brotliDecompressSync(brRes.body).toString('utf8'), rawJsonText);
  const brEtag = String(brRes.headers.etag ?? '');
  assert.ok(brEtag.startsWith('W/"'), `compressed response must weaken strong ETag, got ${brEtag}`);

  // Conditional 304 with the weak ETag returned by compressed 200
  const notModified = await rawRequest(baseUrl, '/api/sessions', {
    headers: { ...auth, 'accept-encoding': 'br', 'if-none-match': brEtag },
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers['content-encoding'], undefined);
  assert.equal(notModified.headers.etag, brEtag);

  // Gzip
  const gzipRes = await rawRequest(baseUrl, '/api/sessions', {
    headers: { ...auth, 'accept-encoding': 'gzip' },
  });
  assert.equal(gzipRes.status, 200);
  assert.equal(gzipRes.headers['content-encoding'], 'gzip');
  assert.match(String(gzipRes.headers.vary ?? ''), /Accept-Encoding/i);
  assert.ok(gzipRes.body.byteLength < identityRes.body.byteLength * 0.4);
  assert.equal(gunzipSync(gzipRes.body).toString('utf8'), rawJsonText);

  // Explicit q=0 disables compression while keeping identity acceptable
  const disabledRes = await rawRequest(baseUrl, '/api/sessions', {
    headers: { ...auth, 'accept-encoding': 'br;q=0, gzip;q=0' },
  });
  assert.equal(disabledRes.status, 200);
  assert.equal(disabledRes.headers['content-encoding'], undefined);
  assert.equal(disabledRes.body.toString('utf8'), rawJsonText);

  // Explicit exclusion of all encodings including identity (*;q=0 / identity;q=0) returns 406
  for (const rejectHeader of ['*;q=0', 'br;q=0, gzip;q=0, identity;q=0']) {
    const rejected = await rawRequest(baseUrl, '/api/sessions', {
      headers: { ...auth, 'accept-encoding': rejectHeader },
    });
    assert.equal(rejected.status, 406, `expected 406 for ${rejectHeader}`);
    assert.match(String(rejected.headers.vary ?? ''), /Accept-Encoding/i);
  }
});

test('406 for unacceptable Accept-Encoding rejects in onRequest before POST /api/sessions executes side effects', async (t) => {
  const { baseUrl, dir, token, getCreateCalls } = await createCompressionFixture(t);
  const auth = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };

  const rejectCases: Array<Record<string, string>> = [
    { 'accept-encoding': '*;q=0' },
    { 'accept-encoding': 'br;q=0, gzip;q=0, identity;q=0' },
    { 'accept-encoding': '*;q=0', upgrade: 'h2c', connection: 'close' },
  ];
  for (const extraHeaders of rejectCases) {
    const res = await rawRequest(baseUrl, '/api/sessions', {
      method: 'POST',
      headers: { ...auth, ...extraHeaders },
      body: JSON.stringify({
        agent: 'codex',
        cwd: dir,
        text: 'must not execute',
        requestId: '33333333-3333-4333-8333-333333333333',
      }),
    });
    assert.equal(
      res.status,
      406,
      `POST /api/sessions must reject with 406 for ${JSON.stringify(extraHeaders)}`,
    );
    assert.equal(
      getCreateCalls(),
      0,
      'adapter.create must NEVER run when request is rejected with 406',
    );
  }

  // *;q=0, br;q=1 accepts br so POST executes once and compresses the small JSON receipt with br
  const brOnly = await rawRequest(baseUrl, '/api/sessions', {
    method: 'POST',
    headers: { ...auth, 'accept-encoding': '*;q=0, br;q=1' },
    body: JSON.stringify({
      agent: 'codex',
      cwd: dir,
      text: 'allowed with br',
      requestId: '44444444-4444-4444-8444-444444444444',
    }),
  });
  assert.equal(brOnly.status, 200);
  assert.equal(getCreateCalls(), 1);
  assert.equal(brOnly.headers['content-encoding'], 'br');
  const receipt = JSON.parse(brotliDecompressSync(brOnly.body).toString('utf8')) as {
    sessionId?: string;
  };
  assert.ok(receipt.sessionId);
});

test('large JSON responses preserve CORS Vary and PierClient round-trip', async (t) => {
  const { baseUrl, token, firstId } = await createCompressionFixture(t);
  const auth = { authorization: `Bearer ${token}` };

  // Existing Vary: Origin header is preserved alongside Accept-Encoding
  const corsRes = await rawRequest(baseUrl, '/api/sessions', {
    headers: {
      ...auth,
      origin: 'https://console.example.test',
      'accept-encoding': 'br',
    },
  });
  assert.equal(corsRes.status, 200);
  assert.equal(corsRes.headers['content-encoding'], 'br');
  const varyHeader = String(corsRes.headers.vary ?? '');
  assert.match(varyHeader, /Origin/i);
  assert.match(varyHeader, /Accept-Encoding/i);

  // PierClient end-to-end (Node fetch negotiates br/gzip automatically + caches ETag for 304)
  const client = new PierClient({ baseUrl, token });
  const firstList = await client.list();
  assert.equal(firstList.sessions.length, 48);
  const secondList = await client.list();
  assert.equal(secondList.sessions.length, 48);
  const conv1 = await client.readConversation(firstId);
  assert.equal(conv1.changed, true);
  const conv2 = await client.readConversation(firstId, { ifRevision: conv1.revision });
  assert.equal(conv2.changed, false);
  assert.equal(conv2.revision, conv1.revision);
});

test('small responses (<2 KiB) skip compression and plugin web assets compress cleanly', async (t) => {
  const { baseUrl, token, pluginJs, pluginCss } = await createCompressionFixture(t);
  const auth = { authorization: `Bearer ${token}` };

  const smallRes = await rawRequest(baseUrl, '/healthz', {
    headers: { 'accept-encoding': 'br, gzip' },
  });
  assert.equal(smallRes.status, 200);
  assert.equal(smallRes.headers['content-encoding'], undefined);
  assert.ok(smallRes.body.byteLength < MIN_COMPRESS_BYTES);

  const jsRes = await rawRequest(baseUrl, '/api/plugins/compress-demo/web/entry.js', {
    headers: { ...auth, 'accept-encoding': 'br, gzip' },
  });
  assert.equal(jsRes.status, 200);
  assert.equal(jsRes.headers['content-encoding'], 'br');
  assert.match(String(jsRes.headers.vary ?? ''), /Accept-Encoding/i);
  assert.equal(brotliDecompressSync(jsRes.body).toString('utf8'), pluginJs);

  const cssRes = await rawRequest(baseUrl, '/api/plugins/compress-demo/web/style.css', {
    headers: { ...auth, 'accept-encoding': 'gzip' },
  });
  assert.equal(cssRes.status, 200);
  assert.equal(cssRes.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(cssRes.body).toString('utf8'), pluginCss);
});

test('SSE text/event-stream is never buffered or compressed even when client accepts br/gzip', async (t) => {
  const { baseUrl, token, emitSessionChange } = await createCompressionFixture(t);

  await new Promise<void>((resolve, reject) => {
    const url = new URL('/api/events', baseUrl);
    let buffer = '';
    let triggered = false;
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`SSE stream timed out; received so far: ${JSON.stringify(buffer)}`));
    }, 5000);

    const req = http.request(
      url,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'text/event-stream',
          'accept-encoding': 'br, gzip',
        },
      },
      (res) => {
        try {
          assert.equal(res.statusCode, 200);
          assert.match(String(res.headers['content-type'] ?? ''), /^text\/event-stream/i);
          assert.equal(res.headers['content-encoding'], undefined);
        } catch (err) {
          clearTimeout(timer);
          req.destroy();
          reject(err);
          return;
        }
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          if (!triggered && buffer.includes('event: ready')) {
            triggered = true;
            emitSessionChange();
          }
          if (buffer.includes('event: pier')) {
            clearTimeout(timer);
            req.destroy();
            resolve();
          }
        });
        res.on('error', (err) => {
          if (!buffer.includes('event: pier')) {
            clearTimeout(timer);
            reject(err);
          }
        });
      },
    );
    req.on('error', (err) => {
      if (!buffer.includes('event: pier')) {
        clearTimeout(timer);
        reject(err);
      }
    });
    req.end();
  });
});

test('pre-compressed responses with existing Content-Encoding and HEAD requests are left untouched', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-precomp-'));
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [];
    },
    async lookup() {
      throw new Error('not found');
    },
    async read() {
      throw new Error('not found');
    },
    async send(nativeId) {
      return { nativeId };
    },
  };
  const service = new PierService([{ adapter, source: 'precomp-test' }], () => true);
  const journal = new SendJournal(dir);
  const app = buildServer({ service, journal });

  const original = JSON.stringify({ data: 'repeat-'.repeat(1200) });
  const preGzipped = gzipSync(Buffer.from(original, 'utf8'));

  app.get('/test-precompressed', async (_req, reply) =>
    reply
      .type('application/json; charset=utf-8')
      .header('content-encoding', 'gzip')
      .send(preGzipped),
  );
  app.get('/test-plain', async (_req, reply) =>
    reply.type('application/json; charset=utf-8').send(original),
  );

  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const preRes = await rawRequest(baseUrl, '/test-precompressed', {
    headers: { 'accept-encoding': 'br, gzip' },
  });
  assert.equal(preRes.status, 200);
  assert.equal(preRes.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(preRes.body).toString('utf8'), original);

  const headRes = await rawRequest(baseUrl, '/test-plain', {
    method: 'HEAD',
    headers: { 'accept-encoding': 'br, gzip' },
  });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers['content-encoding'], undefined);
  assert.equal(headRes.body.byteLength, 0);
});
