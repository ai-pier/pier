import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyRequest } from 'fastify';
import type { NativeSession } from '../../../packages/core/src/index.ts';
import { pluginProtocolVersion, type PierPlugin } from '../../../packages/core/src/plugin.ts';
import { PierService } from '../../../packages/core/src/service.ts';
import { PierTransport } from '../../../packages/sdk/src/transport.ts';
import type { AutoUpdateScheduler } from '../src/auto-update-scheduler.ts';
import { checkRequestOrigin, evaluateBrowserAuthRequest } from '../src/hub-policy.ts';
import { SendJournal } from '../src/journal.ts';
import { resolveEffectiveProtocol, resolveSelfOrigin } from '../src/origin-policy.ts';
import { buildServer } from '../src/server.ts';
import { ShutdownPhases } from '../src/shutdown-phases.ts';
import { WEB_SESSION_REFRESH_GRACE_MS } from '../src/storage/web-session-logic.ts';

const daemonRequire = createRequire(new URL('../package.json', import.meta.url));
const { WebSocket } = daemonRequire('ws') as {
  WebSocket: new (
    url: string,
    options?: { headers?: Record<string, string> },
  ) => {
    readyState: number;
    OPEN: number;
    on(event: 'open', listener: () => void): void;
    on(event: 'close', listener: (code: number, reason: Buffer) => void): void;
    on(event: 'error', listener: (error: Error) => void): void;
    on(
      event: 'unexpected-response',
      listener: (req: unknown, res: { statusCode?: number }) => void,
    ): void;
    close(): void;
  };
};

function createFixtureService(session?: NativeSession): PierService {
  const activeSession: NativeSession = session ?? {
    nativeId: 'sess-1',
    cwd: '/tmp/pier-r1-f1',
    title: 'Fixture Session',
    updatedAt: new Date().toISOString(),
    activity: { state: 'running' },
  };
  return new PierService(
    [
      {
        source: 'fixture',
        adapter: {
          agent: 'codex' as const,
          list: async () => [activeSession],
          lookup: async (id) => {
            if (id === activeSession.nativeId) return activeSession;
            throw new Error('session not found');
          },
          read: async (id) => {
            if (id !== activeSession.nativeId) throw new Error('session not found');
            return {
              session: activeSession,
              access: { mode: 'reply' as const },
              messages: [],
            };
          },
          send: async (id) => ({ nativeId: id }),
        },
      },
    ],
    () => true,
  );
}

function extractRefreshCookie(header: string | string[] | undefined): string | undefined {
  const items = !header ? [] : Array.isArray(header) ? header : [header];
  for (const cookie of items) {
    const match = /^pier_refresh=([^;]+)/.exec(cookie.trim());
    if (match) return match[1];
  }
  return undefined;
}

function hasClearRefreshCookie(header: string | string[] | undefined): boolean {
  const items = !header ? [] : Array.isArray(header) ? header : [header];
  return items.some((cookie) => /pier_refresh=;.*Max-Age=0/i.test(cookie));
}

async function openSseUntilReady(
  baseUrl: string,
  token: string,
): Promise<{
  closed: Promise<void>;
  abort(): void;
}> {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/api/events`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'text/event-stream',
    },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body?.getReader();
  assert.ok(reader, 'SSE response must expose a readable stream');
  const decoder = new TextDecoder();
  let buffer = '';
  while (!buffer.includes('event: ready')) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error('SSE closed before ready frame');
    buffer += decoder.decode(chunk.value, { stream: true });
  }
  const closed = (async () => {
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        void error;
      }
    }
  })();
  return {
    closed,
    abort() {
      controller.abort();
    },
  };
}

test('P0-1: revoking web_session immediately disconnects SSE, plugin WebSockets, pending WS tickets, and /wait without affecting sibling sessions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r1-p01-'));
  const journal = new SendJournal(dir);

  const wsPlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'r1-ws-test',
    name: 'R1 WS Test',
    version: '1.0.0',
    server(host) {
      host.registerRoutes((api) => {
        const fastifyApi = api as {
          post(path: string, handler: (req: FastifyRequest) => unknown): void;
        };
        fastifyApi.post('/plugins/r1-ws-test/ticket', (req) =>
          host.issueStreamTicket({ request: req }),
        );
      });
      host.registerWebSocket('stream-ticket', () => undefined, { requireTicket: true });
      host.registerWebSocket('stream-bearer', () => undefined, { requireTicket: false });
    },
  };

  const service = createFixtureService();
  const app = buildServer({
    service,
    journal,
    plugins: [wsPlugin],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const wsBaseUrl = baseUrl.replace(/^http/, 'ws');
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const [listedSession] = (await service.list()).sessions;
  assert.ok(listedSession);
  const publicSessionId = listedSession.id;

  const sessionA = await journal.webSessions.issue('invite', 'Chrome · macOS');
  const sessionB = await journal.webSessions.issue('invite', 'Safari · iOS');

  // 1. Open SSE streams for both sessions A and B.
  const sseA = await openSseUntilReady(baseUrl, sessionA.accessToken);
  const sseB = await openSseUntilReady(baseUrl, sessionB.accessToken);
  t.after(() => {
    sseA.abort();
    sseB.abort();
  });

  // 2. Issue two WS tickets under session A (one connected immediately, one kept pending) + one under B.
  const ticketA1Res = await fetch(`${baseUrl}/api/plugins/r1-ws-test/ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${sessionA.accessToken}` },
  });
  assert.equal(ticketA1Res.status, 200);
  const ticketA1 = ((await ticketA1Res.json()) as { ticket: string }).ticket;

  const ticketAPendingRes = await fetch(`${baseUrl}/api/plugins/r1-ws-test/ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${sessionA.accessToken}` },
  });
  assert.equal(ticketAPendingRes.status, 200);
  const ticketAPending = ((await ticketAPendingRes.json()) as { ticket: string }).ticket;

  const ticketBRes = await fetch(`${baseUrl}/api/plugins/r1-ws-test/ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${sessionB.accessToken}` },
  });
  assert.equal(ticketBRes.status, 200);
  const ticketB = ((await ticketBRes.json()) as { ticket: string }).ticket;

  const openWs = (url: string, headers?: Record<string, string>) =>
    new Promise<{
      ws: InstanceType<typeof WebSocket>;
      closed: Promise<{ code: number; reason: string }>;
    }>((resolve, reject) => {
      const ws = new WebSocket(url, headers ? { headers } : undefined);
      const closed = new Promise<{ code: number; reason: string }>((resolveClose) => {
        ws.on('close', (code, reason) => resolveClose({ code, reason: reason.toString('utf8') }));
      });
      ws.on('open', () => resolve({ ws, closed }));
      ws.on('error', reject);
    });

  const wsATicket = await openWs(
    `${wsBaseUrl}/api/plugins/r1-ws-test/stream-ticket?ticket=${encodeURIComponent(ticketA1)}`,
  );
  const wsABearer = await openWs(`${wsBaseUrl}/api/plugins/r1-ws-test/stream-bearer`, {
    authorization: `Bearer ${sessionA.accessToken}`,
  });
  const wsBTicket = await openWs(
    `${wsBaseUrl}/api/plugins/r1-ws-test/stream-ticket?ticket=${encodeURIComponent(ticketB)}`,
  );
  t.after(() => {
    wsATicket.ws.close();
    wsABearer.ws.close();
    wsBTicket.ws.close();
  });

  // 3. Open long-poll POST /api/sessions/:id/wait under session A.
  const waitPromise = fetch(`${baseUrl}/api/sessions/${encodeURIComponent(publicSessionId)}/wait`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${sessionA.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ until: 'idle', timeoutSeconds: 30 }),
  }).then(async (res) => ({
    status: res.status,
    body: (await res.json()) as { matched: boolean; timedOut: boolean; reason: string },
  }));
  await delay(50);

  // 4. Revoke session A via DELETE /api/access/sessions/:id using session B.
  const revokeRes = await fetch(`${baseUrl}/api/access/sessions/${sessionA.sessionId}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${sessionB.accessToken}` },
  });
  assert.equal(revokeRes.status, 200);

  // 5. All long-lived connections for session A must close immediately (< 1500ms).
  const timeoutGuard = async <T>(label: string, promise: Promise<T>): Promise<T> =>
    Promise.race([
      promise,
      delay(1500).then(() => {
        throw new Error(`Timed out waiting for ${label}`);
      }),
    ]);

  await timeoutGuard('SSE A disconnect', sseA.closed);
  const closeTicketA = await timeoutGuard('WS A (ticket) close', wsATicket.closed);
  assert.equal(closeTicketA.code, 4001);
  assert.equal(closeTicketA.reason, 'session revoked');

  const closeBearerA = await timeoutGuard('WS A (bearer) close', wsABearer.closed);
  assert.equal(closeBearerA.code, 4001);
  assert.equal(closeBearerA.reason, 'session revoked');

  const waitResult = await timeoutGuard('/wait revoke return', waitPromise);
  assert.equal(waitResult.status, 200);
  assert.equal(waitResult.body.matched, false);
  assert.equal(waitResult.body.reason, 'revoked');

  // Pending WS ticket issued under revoked session A must be rejected with 401.
  const pendingStatus = await new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(
      `${wsBaseUrl}/api/plugins/r1-ws-test/stream-ticket?ticket=${encodeURIComponent(ticketAPending)}`,
    );
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('open', () => {
      ws.close();
      reject(new Error('Revoked pending WS ticket must not upgrade'));
    });
    ws.on('error', () => {
      /* unexpected-response already resolves */
    });
  });
  assert.equal(pendingStatus, 401);

  // Sibling session B's SSE & WS stay alive.
  let sseBClosed = false;
  void sseB.closed.then(() => {
    sseBClosed = true;
  });
  await delay(100);
  assert.equal(sseBClosed, false);
  assert.equal(wsBTicket.ws.readyState, wsBTicket.ws.OPEN);

  // 6. Logging out session B via /api/access/session/logout also terminates SSE B & WS B immediately.
  const logoutBRes = await fetch(`${baseUrl}/api/access/session/logout`, {
    method: 'POST',
    headers: {
      origin: baseUrl,
      'content-type': 'application/json',
      authorization: `Bearer ${sessionB.accessToken}`,
    },
    body: '{}',
  });
  assert.equal(logoutBRes.status, 200);
  await timeoutGuard('SSE B disconnect after logout', sseB.closed);
  const closeTicketB = await timeoutGuard('WS B close after logout', wsBTicket.closed);
  assert.equal(closeTicketB.code, 4001);
});

test('P0-6: client-aborted non-streaming HTTP requests release ShutdownLease and never block drain', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r1-p06-'));
  const journal = new SendJournal(dir);
  const phases = new ShutdownPhases({ drainTimeoutMs: 1_500, cancelGraceMs: 200 });
  const app = buildServer({
    service: createFixtureService(),
    journal,
    shutdownPhases: phases,
  });

  let releaseSlowJson!: () => void;
  let enteredSlowJson!: () => void;
  const slowJsonEntered = new Promise<void>((resolve) => {
    enteredSlowJson = resolve;
  });
  const slowJsonGate = new Promise<void>((resolve) => {
    releaseSlowJson = resolve;
  });

  let releaseVoidHandler!: () => void;
  let enteredVoidHandler!: () => void;
  const voidHandlerEntered = new Promise<void>((resolve) => {
    enteredVoidHandler = resolve;
  });
  const voidHandlerGate = new Promise<void>((resolve) => {
    releaseVoidHandler = resolve;
  });

  app.get('/test-slow-json', async () => {
    enteredSlowJson();
    await slowJsonGate;
    return { ok: true };
  });
  app.get('/test-abort-void', async () => {
    enteredVoidHandler();
    await voidHandlerGate;
    return undefined;
  });
  app.get('/test-slow-stream-body', async (_req, reply) => {
    const stream = new Readable({
      read() {
        this.push('chunk-1\n');
      },
    });
    return reply.type('text/plain').send(stream);
  });
  app.post('/test-body-upload', async () => ({ received: true }));

  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    releaseSlowJson();
    releaseVoidHandler();
    await app.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Mid-handler abort returning JSON: lease stays held until handler completes, then releases via onSend.
  const ctrl1 = new AbortController();
  const req1 = fetch(`${baseUrl}/test-slow-json`, { signal: ctrl1.signal }).catch(() => undefined);
  await slowJsonEntered;
  assert.equal(phases.barrier.activeCount(), 1);
  ctrl1.abort();
  await req1;
  await delay(40);
  // Handler is still running -> lease must still be held to protect active DB/service work.
  assert.equal(phases.barrier.activeCount(), 1);
  releaseSlowJson();
  await delay(50);
  assert.equal(phases.barrier.activeCount(), 0);

  // 2. Mid-handler abort where async handler returns `undefined` (Fastify skips reply.send/onSend).
  const ctrl2 = new AbortController();
  const req2 = fetch(`${baseUrl}/test-abort-void`, { signal: ctrl2.signal }).catch(() => undefined);
  await voidHandlerEntered;
  assert.equal(phases.barrier.activeCount(), 1);
  ctrl2.abort();
  await req2;
  await delay(40);
  releaseVoidHandler();
  await delay(50);
  assert.equal(phases.barrier.activeCount(), 0);

  // 3. Mid-stream non-SSE response abort: reply.raw 'close' releases lease.
  const ctrl3 = new AbortController();
  const res3 = await fetch(`${baseUrl}/test-slow-stream-body`, { signal: ctrl3.signal });
  const reader3 = res3.body?.getReader();
  assert.ok(reader3);
  await reader3.read();
  ctrl3.abort();
  await reader3.cancel().catch(() => undefined);
  await delay(60);
  assert.equal(phases.barrier.activeCount(), 0);

  // 4. Pre-handler abort during body upload: onRequestAbort releases lease immediately.
  const parsedUrl = new URL(`${baseUrl}/test-body-upload`);
  await new Promise<void>((resolve) => {
    const rawReq = httpRequest({
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      path: parsedUrl.pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': '4096',
      },
    });
    rawReq.on('error', () => resolve());
    rawReq.write('{"partial":');
    setTimeout(() => {
      rawReq.destroy();
      resolve();
    }, 40);
  });
  await delay(60);
  assert.equal(phases.barrier.activeCount(), 0);

  // 5. Graceful shutdown drains cleanly and fast (nowhere near 1500ms timeout).
  const closeStart = Date.now();
  await app.close();
  assert.ok(Date.now() - closeStart < 1000, 'shutdown must drain without leaking leases');
});

test('P1-1: multi-tab concurrent refresh stays valid without clearing site-wide cookie, and PierTransport handles broadcast token updates', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r1-p11-'));
  const journal = new SendJournal(dir);
  const app = buildServer({
    service: createFixtureService(),
    journal,
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  let now = Date.UTC(2026, 5, 1, 0, 0, 0);
  const clock = t.mock.method(Date, 'now', () => now);
  t.after(() => clock.mock.restore());

  const issued = await journal.webSessions.issue('invite', 'Chrome · macOS');
  const headersFor = (cookieVal: string) => ({
    host: '127.0.0.1:4477',
    origin: 'http://127.0.0.1:4477',
    'content-type': 'application/json',
    cookie: `pier_refresh=${cookieVal}`,
  });

  // 5 concurrent tabs refresh using R1: all 5 return 200, converge onto a single rotated R2
  // (re-emitting identical Set-Cookie R2 so dropped mobile/PWA responses heal without chain-rotating),
  // and ALL tokens work.
  const concurrentResults = await Promise.all(
    Array.from({ length: 5 }, () =>
      app.inject({
        method: 'POST',
        url: '/api/access/session/refresh',
        headers: headersFor(issued.refreshToken),
        payload: {},
      }),
    ),
  );
  const rotatedCookies = new Set<string>();
  const tokens = new Set<string>();
  for (const res of concurrentResults) {
    assert.equal(res.statusCode, 200);
    assert.equal(hasClearRefreshCookie(res.headers['set-cookie']), false);
    const nextCookie = extractRefreshCookie(res.headers['set-cookie']);
    assert.ok(nextCookie && nextCookie !== issued.refreshToken);
    rotatedCookies.add(nextCookie);
    tokens.add((res.json() as { token: string }).token);
  }
  assert.equal(
    rotatedCookies.size,
    1,
    'concurrent stale-R1 refreshes must converge on one rotated cookie without chain-rotating',
  );
  const rotatedCookie = [...rotatedCookies][0]!;
  assert.equal(
    tokens.size,
    1,
    'concurrent grace hits must idempotently reuse the active access token',
  );
  const sharedAccessToken = [...tokens][0]!;

  // Even a tab sending R2 inside the 30s grace window must NOT chain-rotate R2 away.
  now += 10_000;
  const midGraceR2 = await app.inject({
    method: 'POST',
    url: '/api/access/session/refresh',
    headers: headersFor(rotatedCookie),
    payload: {},
  });
  assert.equal(midGraceR2.statusCode, 200);
  assert.equal(extractRefreshCookie(midGraceR2.headers['set-cookie']), undefined);
  assert.equal((midGraceR2.json() as { token: string }).token, sharedAccessToken);

  // Advance past grace window and rotate R2 -> R3, then replay stale R1.
  now += WEB_SESSION_REFRESH_GRACE_MS + 1_000;
  const rotateToR3 = await app.inject({
    method: 'POST',
    url: '/api/access/session/refresh',
    headers: headersFor(rotatedCookie),
    payload: {},
  });
  assert.equal(rotateToR3.statusCode, 200);
  const r3 = extractRefreshCookie(rotateToR3.headers['set-cookie']);
  assert.ok(r3 && r3 !== rotatedCookie);

  // Stale R1 (evicted from prev_refresh_digest) must return 401 WITHOUT Set-Cookie Max-Age=0!
  const staleR1 = await app.inject({
    method: 'POST',
    url: '/api/access/session/refresh',
    headers: headersFor(issued.refreshToken),
    payload: {},
  });
  assert.equal(staleR1.statusCode, 401);
  assert.equal(
    hasClearRefreshCookie(staleR1.headers['set-cookie']),
    false,
    'stale raced refresh cookie must NOT wipe newer browser cookie with Max-Age=0',
  );

  // Once the client confirms receipt of R3 inside grace, stale R2 past grace MUST return 401 WITHOUT Max-Age=0.
  const confirmR3 = await app.inject({
    method: 'POST',
    url: '/api/access/session/refresh',
    headers: headersFor(r3),
    payload: {},
  });
  assert.equal(confirmR3.statusCode, 200);
  assert.equal(extractRefreshCookie(confirmR3.headers['set-cookie']), undefined);

  now += WEB_SESSION_REFRESH_GRACE_MS + 1_000;
  const staleR2 = await app.inject({
    method: 'POST',
    url: '/api/access/session/refresh',
    headers: headersFor(rotatedCookie),
    payload: {},
  });
  assert.equal(staleR2.statusCode, 401);
  assert.equal(hasClearRefreshCookie(staleR2.headers['set-cookie']), false);

  // Explicitly revoked session DOES clear cookie with Max-Age=0.
  await journal.webSessions.revokeById(issued.sessionId);
  const revokedRefresh = await app.inject({
    method: 'POST',
    url: '/api/access/session/refresh',
    headers: headersFor(r3),
    payload: {},
  });
  assert.equal(revokedRefresh.statusCode, 401);
  assert.equal(hasClearRefreshCookie(revokedRefresh.headers['set-cookie']), true);

  // PierTransport: broadcast setToken during 401 retries with updated token, and falls back to onTokenExpired if that also 401s.
  let refreshCalls = 0;
  let transportRef!: PierTransport;
  const transport = new PierTransport({
    baseUrl: 'http://127.0.0.1:4477',
    token: 'tok-1',
    fetch: async (_input, init) => {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer tok-1') {
        transportRef.setToken('tok-stale-broadcast');
        return new Response(JSON.stringify({ error: { code: 'unauthorized' } }), { status: 401 });
      }
      if (auth === 'Bearer tok-stale-broadcast') {
        return new Response(JSON.stringify({ error: { code: 'unauthorized' } }), { status: 401 });
      }
      if (auth === 'Bearer tok-fresh') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(null, { status: 500 });
    },
    onTokenExpired: async () => {
      refreshCalls += 1;
      return 'tok-fresh';
    },
  });
  transportRef = transport;
  const result = await transport.requestJson<{ ok: boolean }>('/api/access');
  assert.deepEqual(result, { ok: true });
  assert.equal(refreshCalls, 1);
});

test('P1-2: non-loopback HTTPS reverse proxy succeeds CSRF checks only when trustForwardedPrefix is true', async (t) => {
  // Unit level: resolveEffectiveProtocol & resolveSelfOrigin
  assert.equal(
    resolveEffectiveProtocol({
      protocol: 'http',
      remoteAddress: '10.0.0.9',
      forwardedProto: 'https',
      trustForwardedPrefix: false,
    }),
    'http',
  );
  assert.equal(
    resolveEffectiveProtocol({
      protocol: 'http',
      remoteAddress: '10.0.0.9',
      forwardedProto: 'https',
      trustForwardedPrefix: true,
    }),
    'https',
  );
  assert.equal(
    resolveSelfOrigin({
      protocol: 'http',
      host: '10.0.0.5:4477',
      remoteAddress: '10.0.0.9',
      forwardedProto: 'https',
      forwardedHost: 'pier.example.com',
      trustForwardedPrefix: true,
    }),
    'https://pier.example.com',
  );
  assert.equal(
    resolveSelfOrigin({
      protocol: 'http',
      host: '10.0.0.5:4477',
      remoteAddress: '10.0.0.9',
      forwardedProto: 'https',
      forwardedHost: 'pier.example.com',
      trustForwardedPrefix: false,
    }),
    'http://10.0.0.5:4477',
  );

  const proxiedReq = {
    protocol: 'http',
    headers: {
      host: '10.0.0.5:4477',
      origin: 'https://pier.example.com',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'pier.example.com',
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
    },
    raw: { socket: { remoteAddress: '10.0.0.9' } },
  } as unknown as FastifyRequest;

  assert.equal(checkRequestOrigin(proxiedReq, new Set()).allowed, false);
  assert.equal(
    checkRequestOrigin(proxiedReq, new Set(), { trustForwardedPrefix: true }).allowed,
    true,
  );
  assert.equal(evaluateBrowserAuthRequest(proxiedReq, new Set()).allowed, false);
  assert.equal(
    evaluateBrowserAuthRequest(proxiedReq, new Set(), { trustForwardedPrefix: true }).allowed,
    true,
  );

  // End-to-end HTTP server with trustForwardedPrefix: true behind non-loopback proxy 10.0.0.9
  const dir = await mkdtemp(join(tmpdir(), 'pier-r1-p12-'));
  const journal = new SendJournal(dir);
  const password = journal.generatedPassword();
  assert.ok(password);

  const app = buildServer({
    service: createFixtureService(),
    journal,
    trustForwardedPrefix: true,
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const proxyHeaders = {
    host: '10.0.0.5:4477',
    origin: 'https://pier.example.com',
    'x-forwarded-proto': 'https',
    'x-forwarded-host': 'pier.example.com',
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
  };

  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/access/password/login',
    remoteAddress: '10.0.0.9',
    headers: proxyHeaders,
    payload: { password },
  });
  assert.equal(loginRes.statusCode, 200);
  const accessToken = (loginRes.json() as { token: string }).token;
  const refreshCookie = extractRefreshCookie(loginRes.headers['set-cookie']);
  assert.ok(refreshCookie);

  const apiRes = await app.inject({
    method: 'GET',
    url: '/api/access',
    remoteAddress: '10.0.0.9',
    headers: {
      ...proxyHeaders,
      authorization: `Bearer ${accessToken}`,
    },
  });
  assert.equal(apiRes.statusCode, 200);

  const refreshRes = await app.inject({
    method: 'POST',
    url: '/api/access/session/refresh',
    remoteAddress: '10.0.0.9',
    headers: {
      ...proxyHeaders,
      cookie: `pier_refresh=${refreshCookie}`,
    },
    payload: {},
  });
  assert.equal(refreshRes.statusCode, 200);

  // Cross-origin requests remain strictly denied even with trustForwardedPrefix: true.
  const evilRes = await app.inject({
    method: 'POST',
    url: '/api/access/session/refresh',
    remoteAddress: '10.0.0.9',
    headers: {
      ...proxyHeaders,
      origin: 'https://evil.example',
      cookie: `pier_refresh=${refreshCookie}`,
    },
    payload: {},
  });
  assert.equal(evilRes.statusCode, 403);
  assert.equal((evilRes.json() as { error: { code: string } }).error.code, 'origin_denied');
});

test('P1-4: /api/access/session/refresh migrates Bearer legacy password_sessions and /logout revokes unmigrated legacy password_sessions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r1-p14-'));
  const journal = new SendJournal(dir);
  const app = buildServer({
    service: createFixtureService(),
    journal,
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const verifier = journal.passwordVerifier();
  assert.ok(verifier);

  // 1. Legacy password_sessions token presented via Authorization: Bearer upgrades into web_session.
  const legacyForMigrate = journal.issuePasswordSession(verifier);
  assert.ok(legacyForMigrate);
  const migrateRes = await app.inject({
    method: 'POST',
    url: '/api/access/session/refresh',
    headers: {
      host: '127.0.0.1:4477',
      origin: 'http://127.0.0.1:4477',
      'content-type': 'application/json',
      authorization: `Bearer ${legacyForMigrate}`,
    },
    payload: {},
  });
  assert.equal(migrateRes.statusCode, 200);
  assert.equal((migrateRes.json() as { migrated?: boolean }).migrated, true);
  assert.ok(extractRefreshCookie(migrateRes.headers['set-cookie']));
  assert.equal(journal.hasPasswordSession(legacyForMigrate), false);

  // 2. Unmigrated legacy password_sessions token presented to /logout is revoked immediately.
  const legacyForLogout = journal.issuePasswordSession(verifier);
  assert.ok(legacyForLogout);
  assert.equal(journal.hasPasswordSession(legacyForLogout), true);

  const logoutRes = await app.inject({
    method: 'POST',
    url: '/api/access/session/logout',
    headers: {
      host: '127.0.0.1:4477',
      origin: 'http://127.0.0.1:4477',
      'content-type': 'application/json',
      authorization: `Bearer ${legacyForLogout}`,
    },
    payload: {},
  });
  assert.equal(logoutRes.statusCode, 200);
  assert.equal((logoutRes.json() as { revoked: boolean }).revoked, true);
  assert.equal(journal.hasPasswordSession(legacyForLogout), false);

  const afterLogoutRes = await app.inject({
    method: 'GET',
    url: '/api/access',
    headers: { authorization: `Bearer ${legacyForLogout}` },
  });
  assert.equal(afterLogoutRes.statusCode, 401);
});

test('P1-17: auto-update restart freeze preserves maintenance headers & ALS internal calls, ShutdownPhases guards held resources, and subpath maintenance page serves prefix-stripped navs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r1-p117-'));
  const journal = new SendJournal(dir);
  const phases = new ShutdownPhases({ drainTimeoutMs: 50, cancelGraceMs: 20 });

  let restartFreeze = false;
  const fakeScheduler: AutoUpdateScheduler = {
    start() {},
    close() {},
    notifyActivity() {},
    notifyMaintenancePhase() {},
    isUpdatingForRestart: () => restartFreeze,
    isRestartFreezeActive: () => restartFreeze,
    getStatus: async () => ({}) as Awaited<ReturnType<AutoUpdateScheduler['getStatus']>>,
    updateConfig: async () => ({}) as Awaited<ReturnType<AutoUpdateScheduler['updateConfig']>>,
    deferUpdate: async () => ({}) as Awaited<ReturnType<AutoUpdateScheduler['deferUpdate']>>,
    checkNow: async () => ({}) as Awaited<ReturnType<AutoUpdateScheduler['checkNow']>>,
    prepareApply: async () => ({}) as Awaited<ReturnType<AutoUpdateScheduler['prepareApply']>>,
    runCycleNow: async () => undefined,
  };

  const app = buildServer({
    service: createFixtureService(),
    journal,
    shutdownPhases: phases,
    autoUpdateScheduler: fakeScheduler,
    publicBasePath: '/pier',
    trustForwardedPrefix: true,
  });

  app.post('/test-internal-target', async () => ({ ok: true, internal: true }));
  app.get('/test-parent-calls-internal', async () => {
    restartFreeze = true;
    const nested = await app.inject({
      method: 'POST',
      url: '/test-internal-target',
      headers: { 'content-type': 'application/json' },
      payload: {},
    });
    return { nestedStatus: nested.statusCode, nestedBody: nested.json() };
  });

  await app.ready();
  t.after(async () => {
    await app.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Inside restart freeze, external write gets 503 + X-Pier-Maintenance + Retry-After + security headers.
  restartFreeze = true;
  const frozenWrite = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: {
      authorization: `Bearer ${journal.token}`,
      'content-type': 'application/json',
    },
    payload: {},
  });
  assert.equal(frozenWrite.statusCode, 503);
  assert.equal(frozenWrite.headers['x-pier-maintenance'], '1');
  assert.equal(frozenWrite.headers['x-pier-lifecycle-state'], 'draining');
  assert.ok(Number(frozenWrite.headers['retry-after']) >= 1);
  assert.ok(frozenWrite.headers['x-request-id']);
  assert.equal(
    (frozenWrite.json() as { error: { code: string } }).error.code,
    'daemon_restarting_for_update',
  );

  // 2. An already-admitted request making an internal ALS sub-call during restart freeze succeeds.
  restartFreeze = false;
  const parentRes = await app.inject({
    method: 'GET',
    url: '/test-parent-calls-internal',
  });
  assert.equal(parentRes.statusCode, 200);
  assert.deepEqual(parentRes.json(), {
    nestedStatus: 200,
    nestedBody: { ok: true, internal: true },
  });
  restartFreeze = false;

  // 3. Draining with subpath publicBasePath: BOTH prefix-stripped GET / and GET /pier/ return maintenance HTML with /pier/ scope,
  //    and X-Forwarded-Prefix overrides the scope path when trustForwardedPrefix is true.
  phases.runBegin();
  const strippedNav = await app.inject({
    method: 'GET',
    url: '/',
    headers: { accept: 'text/html,application/xhtml+xml' },
  });
  assert.equal(strippedNav.statusCode, 503);
  assert.equal(strippedNav.headers['x-pier-maintenance'], '1');
  assert.match(strippedNav.body, /<meta name="pier-scope" content="\/pier\/" \/>/);

  const forwardedNav = await app.inject({
    method: 'GET',
    url: '/',
    headers: {
      accept: 'text/html',
      'x-forwarded-prefix': '/custom-sub',
    },
  });
  assert.equal(forwardedNav.statusCode, 503);
  assert.match(forwardedNav.body, /<meta name="pier-scope" content="\/custom-sub\/" \/>/);

  // 4. Held 'broker' lease across drain timeout prevents closing storage/events prematurely.
  const dirHeld = await mkdtemp(join(tmpdir(), 'pier-r1-p117-held-'));
  const journalHeld = new SendJournal(dirHeld);
  const heldPhases = new ShutdownPhases({ drainTimeoutMs: 40, cancelGraceMs: 10 });
  let journalClosed = false;
  const originalClose = journalHeld.close.bind(journalHeld);
  journalHeld.close = () => {
    journalClosed = true;
    return originalClose();
  };
  const heldApp = buildServer({
    service: createFixtureService(),
    journal: journalHeld,
    shutdownPhases: heldPhases,
  });
  await heldApp.ready();
  const stuckBrokerLease = heldPhases.barrier.tryAdmit({
    kind: 'request',
    label: 'POST /api/sessions/stuck',
    resource: 'broker',
  });
  assert.ok(stuckBrokerLease);
  await heldApp.close();
  assert.equal(
    journalClosed,
    false,
    'storage must NOT be closed when a broker lease is still held after drain timeout',
  );
  stuckBrokerLease.release();
  originalClose();
  await rm(dirHeld, { recursive: true, force: true });
});
