import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  PierError,
  type Adapter,
  type AdapterDetailReadOptions,
  type Detail,
  type Message,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  MarkBaselineCache,
  digestMessage,
  primeMessageDigest,
  type StoredMarkRow,
} from '../apps/daemon/src/mark-baseline-cache.ts';
import { NativeObserver } from '../apps/daemon/src/observer.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createSessionSearchCoordinator } from '../apps/daemon/src/storage/session-search-backfill.ts';
import { SqliteSessionSearchIndex } from '../apps/daemon/src/storage/session-search-index.ts';
import { asEventStorage } from '../apps/daemon/src/storage/sqlite.ts';
import type { EventStorage, EventStoreListener } from '../apps/daemon/src/storage/event-types.ts';

const execFileAsync = promisify(execFile);

test('Fix 1: session-search-backfill throttles running sessions without bypassCache and flushes promptly on terminal events', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t101-search-'));
  const readLog: Array<{ id: string; options?: AdapterDetailReadOptions }> = [];
  const meta: NativeSession = {
    nativeId: 'active-1',
    cwd: dir,
    title: 'Active session',
    updatedAt: '2026-12-30T01:00:00Z',
    activity: { state: 'running' },
  };
  const messages: Message[] = [
    { id: 'm-1', role: 'user', text: 'initial prompt before storm', at: '2026-12-30T01:00:00Z' },
  ];

  const adapter: Adapter = {
    agent: 'claude',
    list: async () => [meta],
    lookup: async () => meta,
    read: async (_id, options) => {
      readLog.push({ id: _id, options });
      return { session: { ...meta }, access: { mode: 'reply' }, messages: [...messages] };
    },
    send: async (id) => ({ nativeId: id }),
  };

  const service = new PierService([{ adapter, source: dir }], () => true);
  const rawEvents = new EventStore(dir);
  const events = asEventStorage(rawEvents);
  const listeners = new Set<EventStoreListener>();
  const observableEvents: EventStorage = {
    ...events,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const emit = (type: string, sessionId: string, extra?: Record<string, unknown>) => {
    for (const listener of listeners) {
      listener({
        cwd: dir,
        event: {
          cursor: 1,
          type,
          sessionId,
          agent: 'claude',
          source: 'snapshot',
          observedAt: new Date().toISOString(),
          ...extra,
        } as unknown as Parameters<EventStoreListener>[0]['event'],
      });
    }
  };

  const shutdown = new AbortController();
  const directory = new SessionDirectory(events, service, shutdown.signal);
  const storage = new SqliteSessionSearchIndex(dir);
  const coordinator = createSessionSearchCoordinator({
    storage,
    ownsStorage: true,
    service,
    directory,
    events: observableEvents,
    initialDelayMs: null,
    debounceMs: 25,
    runningDebounceMs: 500,
    yieldMs: 0,
    searchPriorityWindowMs: 0,
  });

  t.after(async () => {
    shutdown.abort();
    await coordinator.close();
    await events.close();
    await rm(dir, { recursive: true, force: true });
  });

  const localList = await service.list();
  await events.catalog(localList, () => true, ['claude']);
  const sid = localList.sessions[0]!.id;

  // Cold backfill still uses bypassCache: true.
  const backfillStats = await coordinator.backfillOnce();
  assert.deepEqual(backfillStats, { indexed: 1, skipped: 0, failed: 0 });
  assert.equal(readLog.length, 1);
  assert.equal(readLog[0]?.options?.bypassCache, true);

  // Start subscribing and simulate a high-frequency running session burst.
  coordinator.start();
  readLog.length = 0;
  emit('turn.started', sid);
  for (let i = 0; i < 8; i += 1) {
    meta.updatedAt = new Date(Date.parse('2026-12-30T01:01:00Z') + i * 1_000).toISOString();
    emit('session.updated', sid);
    await new Promise((r) => setTimeout(r, 15));
  }
  // Well past standard debounceMs (25ms), still inside runningDebounceMs (500ms): zero reads!
  assert.equal(
    readLog.length,
    0,
    'running session.updated burst must not re-read every debounceMs',
  );

  // Terminal turn.completed cancels the long running timer and indexes promptly with bypassCache: false.
  meta.activity = { state: 'idle' };
  meta.updatedAt = '2026-12-30T01:05:00Z';
  messages.push({
    id: 'm-2',
    role: 'assistant',
    text: 'terminal-completion-unique-marker-101',
    at: '2026-12-30T01:05:00Z',
  });
  emit('turn.completed', sid);
  for (let i = 0; i < 30 && readLog.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(readLog.length, 1);
  assert.equal(readLog[0]?.options?.bypassCache, false);

  const visible = new Map(localList.sessions.map((s) => [s.id, s]));
  const res = await coordinator.search({
    query: 'terminal-completion-unique-marker-101',
    visibleSessions: visible,
    limit: 5,
  });
  assert.equal(res.contentMatches.length, 1);
  assert.equal(res.contentMatches[0]?.messageId, 'm-2');
});

test('Fix 2A: MarkBaselineCache bounds total rows and primeMessageDigest skips redundant hashing while detecting all changes', async (t) => {
  const cache = new MarkBaselineCache({ maxSessions: 32, maxTotalRows: 100 });
  const makeMarks = (prefix: string, count: number) => {
    const map = new Map<string, StoredMarkRow>();
    for (let i = 0; i < count; i += 1) {
      map.set(`${prefix}-${i}`, {
        id: `${prefix}-${i}`,
        digest: `d-${i}`,
        status: null,
        turn_id: 't1',
      });
    }
    return map;
  };
  cache.set('s1', makeMarks('s1', 60));
  cache.set('s2', makeMarks('s2', 60));
  assert.ok(cache.totalRows <= 100, `expected totalRows <= 100, got ${cache.totalRows}`);
  assert.equal(
    cache.get('s1'),
    undefined,
    'oldest session must be evicted when maxTotalRows exceeded',
  );
  assert.ok(cache.get('s2'));

  // A single oversized session (> maxTotalRows) must not exceed the cap.
  cache.set('s-huge', makeMarks('huge', 150));
  assert.ok(cache.totalRows <= 100);
  assert.equal(cache.get('s-huge'), undefined);

  // primeMessageDigest preserves exact SHA-256 identity across JSON round-trip and detects real mutations.
  const dir = await mkdtemp(join(tmpdir(), 'pier-t101-digest-'));
  const store = new EventStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const session = {
    id: 'claude.111111111111111111111111.s1',
    nativeId: 's1',
    agent: 'claude',
    cwd: dir,
    title: 'Digest test',
    updatedAt: '2026-12-30T01:00:00Z',
    activity: { state: 'running' as const },
  };
  store.catalog({ sessions: [session], issues: [] }, () => true, ['claude']);

  const origMsg: Message = {
    id: 'msg-1',
    role: 'assistant',
    text: 'hello world',
    phase: 'commentary',
    turnId: 't1',
    presentation: { kind: 'tool', name: 'bash', status: 'running', callId: 'c1' },
  };
  const origDigest = digestMessage(origMsg);
  const ipcClone1: Message = JSON.parse(JSON.stringify(origMsg));
  primeMessageDigest(ipcClone1, origDigest);
  assert.equal(digestMessage(ipcClone1), origDigest);

  const emitted: Array<{ type: string; messageId?: string }> = [];
  const unsubscribe = store.subscribe(({ event }) => {
    emitted.push({ type: event.type, messageId: event.messageId });
  });
  t.after(unsubscribe);

  const detail1: Detail = {
    session,
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [ipcClone1],
  };
  store.detail(detail1);
  emitted.length = 0;

  // Identical clone primed with broker digest emits zero message/tool events.
  const ipcClone2: Message = JSON.parse(JSON.stringify(origMsg));
  primeMessageDigest(ipcClone2, origDigest);
  store.detail({ ...detail1, messages: [ipcClone2] });
  assert.equal(
    emitted.filter((e) => e.type.startsWith('tool.') || e.type.startsWith('message.')).length,
    0,
  );

  // Real change (tool status running -> completed + phase change) MUST be detected!
  const mutated: Message = {
    ...JSON.parse(JSON.stringify(origMsg)),
    phase: 'final_answer',
    presentation: { kind: 'tool', name: 'bash', status: 'completed', callId: 'c1' },
  };
  const mutatedDigest = digestMessage(mutated);
  assert.notEqual(mutatedDigest, origDigest);
  store.detail({ ...detail1, messages: [mutated] });
  assert.ok(
    emitted.some((e) => e.type === 'tool.completed' && e.messageId === 'msg-1'),
    'real tool/phase mutation must emit tool.completed',
  );
});

test('Fix 2B: NativeObserver throttles ownership_changed/session_not_found liveText errors at debug and resets on ownershipGeneration change', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t101-observer-'));
  const store = new EventStore(dir);
  const warns: Array<{ fields: unknown; msg: string }> = [];
  const debugs: Array<{ fields: unknown; msg: string }> = [];
  const log = {
    warn(fields: unknown, msg: string) {
      warns.push({ fields, msg });
    },
    debug(fields: unknown, msg: string) {
      debugs.push({ fields, msg });
    },
    info() {},
    error() {},
  } as unknown as ConstructorParameters<typeof NativeObserver>[2];

  let emitChange: ((id: string, change: NativeChange) => void) | undefined;
  let resolveCalls = 0;
  let ownershipGeneration = 1;

  const fakeService = {
    agents: ['codex'],
    ownershipEnabled: false,
    get ownershipGeneration() {
      return ownershipGeneration;
    },
    visibleRecord: () => true,
    revokedRecord: () => false,
    hasPendingVisibilityExclusion: () => false,
    observe(onChange: (id: string, change: NativeChange) => void) {
      emitChange = onChange;
      return Promise.resolve(() => {});
    },
    async resolveObservedScope(id: string) {
      resolveCalls += 1;
      throw new PierError('ownership_changed', `outside scope: ${id}`, 404);
    },
    async localCatalogScan() {
      return { list: { sessions: [], issues: [] }, excludedIds: new Set<string>() };
    },
  } as unknown as PierService;

  const observer = new NativeObserver(store, fakeService, log, 60_000);
  t.after(async () => {
    await observer.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  observer.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(emitChange);

  const sample = {
    turnId: 't1',
    itemId: 'i1',
    observerId: 'obs1',
    fromStart: true,
    text: 'chunk',
    at: '2026-12-30T01:00:00Z',
  };
  for (let i = 0; i < 10; i += 1) {
    emitChange!('codex.111111111111111111111111.foreign', {
      nativeId: 'foreign',
      scope: 'messages',
      liveText: { ...sample, text: `chunk-${i}` },
    });
    await new Promise((r) => setTimeout(r, 5));
  }

  assert.equal(
    warns.filter((w) => w.msg === 'pier.events.live_text_failed').length,
    0,
    'ownership_changed must not emit warn logs',
  );
  assert.equal(
    debugs.filter((d) => d.msg === 'pier.events.live_text_unavailable').length,
    1,
    'ownership_changed must be throttled to 1 debug log within cooldown',
  );
  assert.equal(
    resolveCalls,
    1,
    'subsequent liveText frames in cooldown must skip resolveObservedScope',
  );

  // Advancing ownershipGeneration immediately clears the cooldown so reclaimed sessions work.
  ownershipGeneration += 1;
  emitChange!('codex.111111111111111111111111.foreign', {
    nativeId: 'foreign',
    scope: 'messages',
    liveText: { ...sample, text: 'after-reclaim' },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(resolveCalls, 2);
});

test('Fix 3: pier mcp startup graph never loads @ai-pier/core full barrel or heavy markdown/entity deps', async () => {
  const script = `
    import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({
      load(url, ctx, next) {
        loaded.push(url);
        return next(url, ctx);
      },
    });
    await import('@ai-pier/sdk/local');
    await import('./src/cli-mcp.ts');
    await import('./src/agent-mcp.ts');
    const coreBarrel = loaded.some((u) => u.endsWith('/packages/core/src/index.ts'));
    const heavy = loaded.filter((u) => /mdast|micromark|entities|fastify|cron-parser/.test(u));
    console.log(JSON.stringify({ coreBarrel, heavyCount: heavy.length, total: loaded.length }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: join(process.cwd(), 'apps/daemon'),
  });
  const parsed = JSON.parse(stdout.trim()) as {
    coreBarrel: boolean;
    heavyCount: number;
    total: number;
  };
  assert.equal(parsed.coreBarrel, false, 'pier mcp must not load packages/core/src/index.ts');
  assert.equal(parsed.heavyCount, 0, 'pier mcp must not load markdown/entities/fastify/cron deps');
});

test('Fix 4: GET /api/sessions caches admin JSON + ETag, invalidates on archive, and isolates non-admin principals', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t101-catalog-cache-'));
  const journal = new SendJournal(dir);
  const metaA: NativeSession = {
    nativeId: 'sess-a',
    cwd: dir,
    title: 'Admin visible session',
    updatedAt: '2026-12-30T01:00:00Z',
    activity: { state: 'idle' },
  };
  const metaHidden: NativeSession = {
    nativeId: 'sess-hidden',
    cwd: dir,
    title: 'Hidden session',
    updatedAt: '2026-12-30T01:01:00Z',
    activity: { state: 'idle' },
  };
  const adapter: Adapter = {
    agent: 'claude',
    list: async () => [metaA, metaHidden],
    lookup: async (id) => (id === 'sess-a' ? metaA : metaHidden),
    read: async (id) => ({
      session: id === 'sess-a' ? metaA : metaHidden,
      access: { mode: 'reply' },
      messages: [],
    }),
    send: async (id) => ({ nativeId: id }),
  };
  const service = new PierService([{ adapter, source: dir }], () => true);
  const app = buildServer({
    service,
    journal,
    searchBackfillDelayMs: null,
    policy: {
      resolvePrincipal(req) {
        const roleHeader = req.headers['x-test-user'];
        if (typeof roleHeader === 'string' && roleHeader) {
          return { id: roleHeader, role: 'user' as const };
        }
        return undefined;
      },
    },
  });

  t.after(async () => {
    await app.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  await app.ready();
  const list = await service.list();
  const sessA = list.sessions.find((s) => s.nativeId === 'sess-a')!;
  const sessHidden = list.sessions.find((s) => s.nativeId === 'sess-hidden')!;
  journal.setSessionIsolation(sessHidden.id, { visibility: 'hidden' });

  const auth = { authorization: `Bearer ${journal.token}` };
  // 1. Admin GET /api/sessions (default includeHidden=false)
  const r1 = await app.inject({ method: 'GET', url: '/api/sessions', headers: auth });
  assert.equal(r1.statusCode, 200);
  const etag1 = r1.headers.etag as string;
  assert.ok(etag1);
  const body1 = r1.json<{ sessions: Array<{ id: string; archived?: boolean }> }>();
  assert.deepEqual(
    body1.sessions.map((s) => s.id),
    [sessA.id],
  );

  // 2. Repeated admin GET with If-None-Match hits cache and returns 304.
  const r2 = await app.inject({
    method: 'GET',
    url: '/api/sessions',
    headers: { ...auth, 'if-none-match': etag1 },
  });
  assert.equal(r2.statusCode, 304);
  assert.equal(r2.headers.etag, etag1);

  // 3. includeHidden=true uses its own cache slot and returns both sessions.
  const rHidden = await app.inject({
    method: 'GET',
    url: '/api/sessions?includeHidden=true',
    headers: auth,
  });
  assert.equal(rHidden.statusCode, 200);
  assert.notEqual(rHidden.headers.etag, etag1);
  const bodyHidden = rHidden.json<{ sessions: Array<{ id: string }> }>();
  assert.equal(bodyHidden.sessions.length, 2);

  // 4. Non-admin principal MUST NOT share admin cache (zero permission cross-read!).
  const rUser = await app.inject({
    method: 'GET',
    url: '/api/sessions',
    headers: { 'x-test-user': 'alice' },
  });
  assert.equal(rUser.statusCode, 200);
  const bodyUser = rUser.json<{ sessions: Array<{ id: string }> }>();
  assert.equal(bodyUser.sessions.length, 0, 'non-admin user must not see admin cached sessions');

  // 5. Archiving a session invalidates admin cache immediately and produces a new ETag.
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/api/sessions/${encodeURIComponent(sessA.id)}`,
    headers: auth,
    payload: { archived: true },
  });
  assert.equal(patchRes.statusCode, 200);

  const r3 = await app.inject({
    method: 'GET',
    url: '/api/sessions',
    headers: { ...auth, 'if-none-match': etag1 },
  });
  assert.equal(r3.statusCode, 200, 'archive change must invalidate cached 304');
  assert.notEqual(r3.headers.etag, etag1);
  const body3 = r3.json<{ sessions: Array<{ id: string; archived?: boolean }> }>();
  assert.equal(body3.sessions[0]?.archived, true);
});
