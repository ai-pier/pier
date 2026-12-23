import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type Adapter,
  type ExternalSessionOwnershipSnapshot,
  type NativeChange,
  type NativeSession,
  type NativeSessionRef,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SqliteSessionOwnershipStore } from '../apps/daemon/src/session-ownership-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { NativeObserver } from '../apps/daemon/src/observer.ts';
import { PierClient, createSharedEventStream } from '../packages/sdk/src/index.ts';
import { normalizeStreamErrorMessage } from '../packages/sdk/src/sse-stream.ts';

function silentLog() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    trace() {},
    child() {
      return this;
    },
  } as unknown as ConstructorParameters<typeof NativeObserver>[2];
}

test('service.observe & NativeObserver.recordText eliminate per-delta lookup/inventory storms while enforcing ownership generation fences', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-observe-storm-'));
  const store = new SqliteSessionOwnershipStore(dir);
  const events = new EventStore(dir);
  t.after(async () => {
    await store.close();
    events.close();
    await rm(dir, { recursive: true, force: true });
  });

  const storage = '/tmp/codex-home';
  const session: NativeSession = {
    nativeId: 'sess-stream-1',
    title: 'Streaming session',
    cwd: dir,
    updatedAt: new Date().toISOString(),
    activity: { state: 'running' },
  };
  const ref: NativeSessionRef = { family: 'codex', storage, nativeId: session.nativeId };

  let claimed = false;
  let lookupCalls = 0;
  let inventoryCalls = 0;
  let emitNative: ((change: NativeChange) => void) | undefined;

  const nativeAdapter: Adapter = {
    agent: 'codex',
    nativeSessionRef: (id) => ({ family: 'codex', storage, nativeId: id }),
    async list() {
      return [session];
    },
    async lookup(id) {
      lookupCalls += 1;
      assert.equal(id, session.nativeId);
      // Simulate async IPC round-trip so concurrent deltas overlap in flight.
      await new Promise((resolve) => setTimeout(resolve, 10));
      return session;
    },
    async read() {
      return { session, messages: [], access: { mode: 'reply' } };
    },
    async send(id) {
      return { nativeId: id };
    },
    async observe(listener) {
      emitNative = listener;
      return () => {
        emitNative = undefined;
      };
    },
  };

  const ownerSession: NativeSession = {
    nativeId: 'owner-1',
    title: 'Owner session',
    cwd: dir,
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
  };
  const ownerAdapter: Adapter = {
    agent: 'owner',
    async list() {
      return claimed ? [ownerSession] : [];
    },
    async lookup(id) {
      if (claimed && id === ownerSession.nativeId) return ownerSession;
      throw new PierError('session_not_found', 'none', 404);
    },
    async read(id) {
      if (claimed && id === ownerSession.nativeId)
        return { session: ownerSession, messages: [], access: { mode: 'reply' } };
      throw new PierError('session_not_found', 'none', 404);
    },
    async send(id) {
      return { nativeId: id };
    },
    async externalSessionOwnership(): Promise<ExternalSessionOwnershipSnapshot> {
      inventoryCalls += 1;
      return {
        revision: claimed ? 'rev-claimed' : 'rev-free',
        claims: claimed ? [{ ref, ownerNativeId: 'owner-1', evidenceVersion: 'v1' }] : [],
        reservations: [],
        coverage: [{ scope: { family: 'codex', storage }, state: 'complete' }],
      };
    },
  };

  const service = new PierService(
    [
      { adapter: nativeAdapter, source: storage },
      { adapter: ownerAdapter, source: '/tmp/owner-home' },
    ],
    () => true,
    { ownership: store },
  );

  // 1. Cold unseen session: 100 concurrent streaming deltas must coalesce to 1 lookup & preserve order.
  const delivered: string[] = [];
  const errors: unknown[] = [];
  const stop = await service.observe(
    (_id, change) => {
      if (change.liveText) delivered.push(change.liveText.text);
    },
    (_agent, error) => errors.push(error),
  );
  t.after(stop);

  for (let i = 0; i < 100; i += 1) {
    emitNative?.({
      nativeId: session.nativeId,
      scope: 'messages',
      liveText: {
        turnId: 'turn-1',
        itemId: 'item-1',
        observerId: 'obs-1',
        fromStart: i === 0,
        text: `tok-${i}`,
      },
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(errors.length, 0);
  assert.equal(lookupCalls, 1, '100 concurrent deltas must trigger exactly 1 lookup RPC');
  assert.equal(inventoryCalls, 1, '100 concurrent deltas must trigger at most 1 ownership refresh');
  assert.equal(delivered.length, 100);
  assert.equal(delivered[0], 'tok-0');
  assert.equal(delivered[99], 'tok-99');

  // 2. Warm cached session: another 100 deltas + NativeObserver.recordText trigger ZERO lookups.
  const observer = new NativeObserver(events, service, silentLog(), 60_000);
  t.after(() => observer.close());
  for (let i = 0; i < 100; i += 1) {
    emitNative?.({
      nativeId: session.nativeId,
      scope: 'messages',
      liveText: {
        turnId: 'turn-1',
        itemId: 'item-1',
        observerId: 'obs-1',
        fromStart: false,
        text: `warm-${i}`,
      },
    });
    const scope = await service.resolveObservedScope(
      `${service.sourceAgents[0]!.prefix}.${session.nativeId}`,
    );
    assert.equal(scope.cwd, dir);
  }
  assert.equal(lookupCalls, 1, 'Warm streaming deltas must execute zero lookup RPCs');
  assert.equal(inventoryCalls, 1, 'Warm streaming deltas must execute zero inventory refreshes');
  assert.equal(delivered.length, 200);

  // 3. Ownership claim advances ledger generation -> cached visibility is invalidated immediately.
  claimed = true;
  await service.localList('reconcile');
  const beforeClaimCount = delivered.length;
  emitNative?.({
    nativeId: session.nativeId,
    scope: 'messages',
    liveText: {
      turnId: 'turn-1',
      itemId: 'item-1',
      observerId: 'obs-1',
      fromStart: false,
      text: 'must-not-leak',
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(delivered.length, beforeClaimCount, 'Claimed alias must be blocked immediately');
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as PierError).code, 'session_owned_elsewhere');

  // 4. Error backoff prevents rapid RPC retry storm when session repeatedly fails.
  const lookupsAfterClaim = lookupCalls;
  for (let i = 0; i < 30; i += 1) {
    emitNative?.({
      nativeId: session.nativeId,
      scope: 'messages',
      liveText: {
        turnId: 'turn-1',
        itemId: 'item-1',
        observerId: 'obs-1',
        fromStart: false,
        text: `blocked-${i}`,
      },
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    lookupCalls,
    lookupsAfterClaim,
    'Repeated deltas during error backoff must not re-fire lookup RPCs',
  );
  assert.equal(
    errors.length,
    1,
    'Error backoff must suppress repeated source_subscription log spam',
  );
});

test('SDK SSE subscribe & SharedEventStream refresh expired token on 401 silently and never leak raw Non-200 English message', async (t) => {
  assert.equal(
    normalizeStreamErrorMessage('Non-200 status code (401)', 401),
    '授权已失效，请刷新或重新登录（HTTP 401）',
  );
  assert.equal(
    normalizeStreamErrorMessage('Non-200 status code (503)', undefined),
    '事件服务暂时不可用（HTTP 503）',
  );

  let authHeaders: string[] = [];
  const server = createServer((req, res) => {
    const auth = String(req.headers.authorization ?? '');
    authHeaders.push(auth);
    if (req.url?.startsWith('/api/events')) {
      if (auth !== 'Bearer fresh-token') {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'Expired' } }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('id: 42\nevent: ready\ndata: {}\n\n');
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  t.after(() => new Promise<void>((done) => server.close(() => done())));

  // 1. Silent 401 refresh via SharedEventStream -> ready without surfacing any error toast!
  const client = new PierClient({ baseUrl, token: 'expired-token' });
  const streamErrors: Array<{ message: string; closed: boolean; status?: number }> = [];
  let readyCursor: number | undefined;
  let refreshCalls = 0;

  const shared = createSharedEventStream(client, {
    onTokenExpired: async () => {
      refreshCalls += 1;
      return 'fresh-token';
    },
  });
  t.after(() => shared.close());

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for SSE ready')), 5000);
    const stop = shared.subscribe(() => {}, {
      onReady: (cursor) => {
        readyCursor = cursor;
        clearTimeout(timer);
        stop();
        resolve();
      },
      onError: (message, closed, status) => {
        streamErrors.push({ message, closed, status });
      },
    });
  });

  assert.equal(refreshCalls, 1);
  assert.equal(readyCursor, 42);
  assert.deepEqual(
    streamErrors,
    [],
    'Transient 401 recovered via onTokenExpired must not fire onError',
  );
  assert.deepEqual(authHeaders, ['Bearer expired-token', 'Bearer fresh-token']);

  // 2. Terminal 401 without refresh -> localized error message, never raw "Non-200 status code (401)".
  const terminalErrors: Array<{ message: string; closed: boolean; status?: number }> = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for terminal 401')), 5000);
    const stop = client.subscribe(() => {}, {
      onError: (message, closed, status) => {
        terminalErrors.push({ message, closed, status });
        clearTimeout(timer);
        stop();
        resolve();
      },
    });
  });

  assert.equal(terminalErrors.length, 1);
  assert.equal(terminalErrors[0]!.status, 401);
  assert.doesNotMatch(terminalErrors[0]!.message, /Non-200 status code/);
  assert.match(terminalErrors[0]!.message, /授权已失效.*401/);
});

test(
  'a retryable SSE gateway failure keeps its HTTP status for connection diagnostics',
  { timeout: 5000 },
  async (t) => {
    const client = new PierClient({
      baseUrl: 'https://gateway.example.test',
      fetch: async () => new Response(null, { status: 503 }),
    });
    const stream = createSharedEventStream(client);
    t.after(() => stream.close());
    const status = await new Promise<number | undefined>((resolve) => {
      stream.subscribe(() => {}, { onError: (_, __, code) => resolve(code) });
    });
    assert.equal(status, 503);
    assert.equal(stream.state, 'reconnecting');
  },
);
