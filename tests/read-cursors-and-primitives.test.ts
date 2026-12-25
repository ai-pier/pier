import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Adapter, NativeSession, QuotaOverviewItem } from '../packages/core/src/index.ts';
import type {
  PierPlugin,
  PierPluginServerHost,
  SessionTopologyInfo,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import { PostgresSessionReadCursorStore } from '../apps/daemon/src/storage/postgres-read-cursors.ts';
import type { PgRunner } from '../apps/daemon/src/storage/postgres.ts';
import type { SessionReadCursorStore } from '../apps/daemon/src/storage/read-cursors.ts';
import type { SqlExecutor } from '../apps/daemon/src/storage/types.ts';
import {
  sanitizeSessionTopologyInfo,
  sanitizeTopologyAccentColor,
  sanitizeTopologyBadge,
} from '../apps/daemon/src/server/topology-sanitize.ts';
import { hashNewPassword } from '../apps/daemon/src/server/access-helpers.ts';

async function createPgliteReadCursorStore(schema: string): Promise<{
  store: SessionReadCursorStore;
  close: () => Promise<void>;
}> {
  const db = new PGlite();
  const executor: SqlExecutor = {
    query: (sql, params) => db.query(sql, params as never[] | undefined),
  };
  const runner: PgRunner = {
    query: executor.query,
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      await db.query('BEGIN');
      try {
        const value = await fn(executor);
        await db.query('COMMIT');
        return value;
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
    },
    async withAdvisoryLock<T>(_key: string, fn: () => Promise<T>) {
      return { acquired: true as const, value: await fn() };
    },
    async ping() {
      return true;
    },
    async close() {
      await db.close();
    },
  };
  await runPostgresMigrations((fn) => runner.transaction(fn), schema, POSTGRES_MIGRATIONS);
  // Verify idempotent re-run of migrations
  const secondRun = await runPostgresMigrations(
    (fn) => runner.transaction(fn),
    schema,
    POSTGRES_MIGRATIONS,
  );
  assert.deepEqual(secondRun, []);
  return {
    store: new PostgresSessionReadCursorStore(runner, postgresTables(schema)),
    close: async () => db.close(),
  };
}

async function runReadCursorStorageContract(
  factory: () => Promise<{
    store: SessionReadCursorStore;
    reopen?: () => Promise<SessionReadCursorStore>;
    close: () => Promise<void>;
  }>,
) {
  const { store, reopen, close } = await factory();
  try {
    const s1 = 'claude.aaaaaaaaaaaaaaaaaaaaaaaa.s1';
    const s2 = 'claude.aaaaaaaaaaaaaaaaaaaaaaaa.s2';

    assert.deepEqual(await store.get('alice'), {});

    const w1 = await store.markRead('alice', {
      [s1]: '2026-12-25T10:00:00.000Z',
      [s2]: '2026-12-25T10:05:00+00:00',
    });
    assert.deepEqual(w1.cursors, {
      [s1]: '2026-12-25T10:00:00.000Z',
      [s2]: '2026-12-25T10:05:00.000Z',
    });
    assert.deepEqual(w1.changed, w1.cursors);

    // Monotonic non-regression: earlier timestamp must not overwrite later timestamp
    const w2 = await store.markRead('alice', {
      [s1]: '2026-12-25T09:00:00.000Z',
      [s2]: '2026-12-25T10:10:00.000Z',
    });
    assert.deepEqual(w2.cursors, {
      [s1]: '2026-12-25T10:00:00.000Z',
      [s2]: '2026-12-25T10:10:00.000Z',
    });
    assert.deepEqual(w2.changed, {
      [s2]: '2026-12-25T10:10:00.000Z',
    });

    // Principal isolation: bob cannot see alice's cursors
    assert.deepEqual(await store.get('bob'), {});
    await store.markRead('bob', { [s1]: '2026-12-25T08:00:00.000Z' });
    assert.deepEqual(await store.get('bob', [s1, s2]), {
      [s1]: '2026-12-25T08:00:00.000Z',
    });
    assert.deepEqual(await store.get('alice', [s1]), {
      [s1]: '2026-12-25T10:00:00.000Z',
    });

    if (reopen) {
      const reopened = await reopen();
      assert.deepEqual(await reopened.get('alice'), {
        [s1]: '2026-12-25T10:00:00.000Z',
        [s2]: '2026-12-25T10:10:00.000Z',
      });
    }
  } finally {
    await close();
  }
}

test('P0-1: ReadCursorStore SQLite and PostgreSQL symmetric contract', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-read-cursors-sqlite-'));
  let journal = new SendJournal(dir);
  await runReadCursorStorageContract(async () => ({
    store: journal.readCursors,
    reopen: async () => {
      journal.close();
      journal = new SendJournal(dir);
      return journal.readCursors;
    },
    close: async () => {
      journal.close();
      await rm(dir, { recursive: true, force: true });
    },
  }));

  await runReadCursorStorageContract(() => createPgliteReadCursorStore('pier_read_cursors_test'));
});

function createMockAdapter(
  root: string,
  sessions: NativeSession[],
  options?: {
    replySelection?: { model?: string; effort?: string };
    busyIds?: Set<string>;
  },
): Adapter {
  const adapter: Adapter = {
    agent: 'claude',
    async list() {
      return sessions.map((s) => ({
        ...s,
        activity: options?.busyIds?.has(s.nativeId)
          ? { state: 'running' as const }
          : (s.activity ?? { state: 'idle' as const }),
      }));
    },
    async lookup(nativeId: string) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new Error('not found');
      return {
        ...found,
        activity: options?.busyIds?.has(nativeId)
          ? { state: 'running' as const }
          : (found.activity ?? { state: 'idle' as const }),
      };
    },
    async read(nativeId: string) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new Error('not found');
      return {
        session: {
          ...found,
          activity: options?.busyIds?.has(nativeId)
            ? { state: 'running' as const }
            : (found.activity ?? { state: 'idle' as const }),
        },
        access: { mode: 'reply' as const },
        messages: [],
        turns: [],
        ...(options?.replySelection && { replySelection: options.replySelection }),
      };
    },
    async send(nativeId: string) {
      return { nativeId };
    },
    async replyModels() {
      return {
        models: [
          {
            id: 'gpt-5',
            name: 'GPT-5',
            efforts: [{ id: 'high', label: 'High', description: 'High effort' }],
          },
        ],
        current: options?.replySelection ?? { model: 'gpt-5', effort: 'high' },
      };
    },
  };
  return adapter;
}

test('P0-1 + P0-3 + P1-4 + P1-6: HTTP APIs, principal/share isolation, summary projection, quota overview, and topology sanitization', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-primitives-srv-'));
  const workDir = join(dir, 'repo');
  const nativeSessions: NativeSession[] = [
    {
      nativeId: 'sess-alpha',
      title: 'Alpha',
      cwd: workDir,
      updatedAt: '2026-12-25T10:00:00.000Z',
    },
    {
      nativeId: 'sess-beta',
      title: 'Beta',
      cwd: workDir,
      updatedAt: '2026-12-25T10:01:00.000Z',
    },
  ];
  const busyIds = new Set<string>(['sess-alpha']);
  const adapter = createMockAdapter(workDir, nativeSessions, {
    replySelection: { model: 'claude-sonnet-4', effort: 'high' },
    busyIds,
  });

  const service = new PierService([{ source: workDir, label: 'Claude', adapter }], () => true);
  const journal = new SendJournal(dir);
  const events = new EventStore(dir);

  const listBefore = await service.list();
  const alphaId = listBefore.sessions.find((s) => s.nativeId === 'sess-alpha')!.id;
  const betaId = listBefore.sessions.find((s) => s.nativeId === 'sess-beta')!.id;

  // Pre-seed catalog & a durable turn.completed event in EventStore to verify startup recovery
  events.catalog(listBefore, () => true, ['claude']);
  events.queueNative(alphaId, {
    type: 'turn.completed',
    turnId: 'turn-1',
  });
  events.publishNative();

  // Pre-seed a durable queued message for alphaId to verify restart recovery of activity.queuedCount
  await journal.sessionQueue.enqueue({
    sessionId: alphaId,
    requestId: randomUUID(),
    payload: {
      text: 'queued follow-up',
      isHumanSend: true,
      sender: { kind: 'user' },
      digest: 'digest-1',
    },
  });

  let capturedHost: PierPluginServerHost | undefined;
  let quotaItems: QuotaOverviewItem[] = [];
  const testPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'test-primitives-plugin',
    name: 'Test Primitives',
    server(host) {
      capturedHost = host;
      host.registerQuotaOverviewProvider?.(() => quotaItems);
      host.registerSessionTopologyProvider?.(() => {
        const map = new Map<string, SessionTopologyInfo>();
        map.set(alphaId, {
          groupId: 'grp-1',
          groupTitle: 'Group One',
          role: 'lead',
          accentColor: '#3B82F6',
          badge: 'Lead <script>x</script>',
        });
        map.set(betaId, {
          groupId: 'grp-1',
          role: 'member',
          accentColor: 'red; background:url(javascript:alert(1))',
          badge: 'A'.repeat(60),
        });
        return map;
      });
    },
  };

  const app = buildServer({
    service,
    journal,
    events,
    plugins: [testPlugin],
    policy: {
      resolvePrincipal(req) {
        const h = req.headers['x-test-user'];
        if (h === 'alice') return { id: 'alice', role: 'user' };
        if (h === 'bob') return { id: 'bob', role: 'user' };
        return undefined;
      },
      authorizeSession(principal, _action, target) {
        if (principal.id === 'alice') return target.sessionId === alphaId;
        if (principal.id === 'bob') return target.sessionId === betaId;
        return false;
      },
    },
  });

  try {
    await app.ready();
    assert.ok(capturedHost, 'plugin server host should be captured');

    const adminAuth = { authorization: `Bearer ${journal.token}` };

    // 1. P0-1: Read cursors HTTP validation & monotonic write
    const invalidRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/read-cursors',
      headers: adminAuth,
      payload: { sessionIds: [alphaId], readAt: 'not-a-date' },
    });
    assert.equal(invalidRes.statusCode, 400);

    const extraFieldRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/read-cursors',
      headers: adminAuth,
      payload: { sessionIds: [alphaId], unexpected: true },
    });
    assert.equal(extraFieldRes.statusCode, 400);

    const postAdmin = await app.inject({
      method: 'POST',
      url: '/api/sessions/read-cursors',
      headers: adminAuth,
      payload: { cursors: { [alphaId]: '2026-12-25T10:03:00.000Z' } },
    });
    assert.equal(postAdmin.statusCode, 200);
    assert.deepEqual(postAdmin.json().cursors, { [alphaId]: '2026-12-25T10:03:00.000Z' });

    // Monotonic non-regression via HTTP
    const postOlder = await app.inject({
      method: 'POST',
      url: '/api/sessions/read-cursors',
      headers: adminAuth,
      payload: { sessionIds: [alphaId], readAt: '2026-12-25T09:00:00.000Z' },
    });
    assert.equal(postOlder.statusCode, 200);
    assert.deepEqual(postOlder.json().cursors, { [alphaId]: '2026-12-25T10:03:00.000Z' });
    assert.deepEqual(postOlder.json().updated, {});

    // Multi-tenant principal isolation + unauthorized session 403
    const aliceMarkAlpha = await app.inject({
      method: 'POST',
      url: '/api/sessions/read-cursors',
      headers: { 'x-test-user': 'alice' },
      payload: { sessionIds: [alphaId], readAt: '2026-12-25T10:04:00.000Z' },
    });
    assert.equal(aliceMarkAlpha.statusCode, 200);

    const aliceMarkBeta = await app.inject({
      method: 'POST',
      url: '/api/sessions/read-cursors',
      headers: { 'x-test-user': 'alice' },
      payload: { sessionIds: [betaId], readAt: '2026-12-25T10:04:00.000Z' },
    });
    assert.equal(aliceMarkBeta.statusCode, 403);

    const bobGet = await app.inject({
      method: 'GET',
      url: '/api/sessions/read-cursors',
      headers: { 'x-test-user': 'bob' },
    });
    assert.equal(bobGet.statusCode, 200);
    assert.deepEqual(bobGet.json(), { cursors: {} });

    const aliceGet = await app.inject({
      method: 'GET',
      url: `/api/sessions/read-cursors?sessionIds=${encodeURIComponent(alphaId)}`,
      headers: { 'x-test-user': 'alice' },
    });
    assert.equal(aliceGet.statusCode, 200);
    assert.deepEqual(aliceGet.json(), {
      cursors: { [alphaId]: '2026-12-25T10:04:00.000Z' },
    });

    // Share guest 403 on read-cursors & quota/overview
    const verifier = await hashNewPassword('secret-share-pw');
    const share = journal.createSessionShare(alphaId, 'read-only', verifier, null);
    const issued = journal.issueShareSession(share.id, verifier);
    assert.ok(issued);
    const shareAuth = { authorization: `Bearer ${issued.token}` };

    assert.equal(
      (await app.inject({ method: 'GET', url: '/api/sessions/read-cursors', headers: shareAuth }))
        .statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/sessions/read-cursors',
          headers: shareAuth,
          payload: { sessionIds: [alphaId] },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: '/api/quota/overview', headers: shareAuth }))
        .statusCode,
      403,
    );

    // Plugin server host primitives for read cursors
    const hostCursors = await capturedHost.markSessionsRead!([betaId], {
      principalId: 'bob',
      readAt: '2026-12-25T10:06:00.000Z',
    });
    assert.deepEqual(hostCursors, { [betaId]: '2026-12-25T10:06:00.000Z' });
    assert.deepEqual(
      await capturedHost.readSessionReadCursors!({ principalId: 'bob', sessionIds: [betaId] }),
      { [betaId]: '2026-12-25T10:06:00.000Z' },
    );

    // 2. P0-1 lastCompletedAt + P0-3 model / effort / activity.queuedCount
    // Trigger detail read once so model/effort selection is observed without extra RPC
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(alphaId)}`,
      headers: adminAuth,
    });
    assert.equal(detailRes.statusCode, 200, detailRes.body);
    const detailBody = detailRes.json();
    assert.equal(detailBody.session.model, 'claude-sonnet-4');
    assert.equal(detailBody.session.effort, 'high');
    assert.equal(detailBody.session.activity.queuedCount, 1);
    assert.ok(detailBody.session.lastCompletedAt);

    const catalogRes = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: adminAuth,
    });
    assert.equal(catalogRes.statusCode, 200);
    const alphaSummary = catalogRes.json().sessions.find((s: { id: string }) => s.id === alphaId);
    assert.equal(alphaSummary.model, 'claude-sonnet-4');
    assert.equal(alphaSummary.effort, 'high');
    assert.equal(alphaSummary.activity.queuedCount, 1);
    assert.ok(alphaSummary.lastCompletedAt);

    // 3. P1-4: Unified quota overview (empty -> populated)
    const emptyQuota = await app.inject({
      method: 'GET',
      url: '/api/quota/overview',
      headers: adminAuth,
    });
    assert.equal(emptyQuota.statusCode, 200);
    assert.deepEqual(emptyQuota.json(), { items: [] });
    assert.deepEqual(await capturedHost.readQuotaOverview!(), []);

    quotaItems = [{ deviceId: 'dev-1', status: 'ready', views: [] }];
    const populatedQuota = await app.inject({
      method: 'GET',
      url: '/api/quota/overview',
      headers: adminAuth,
    });
    assert.equal(populatedQuota.statusCode, 200);
    assert.deepEqual(populatedQuota.json(), { items: quotaItems });
    assert.deepEqual(await capturedHost.readQuotaOverview!(), quotaItems);

    // 4. P1-6: Topology visual label sanitization
    const topology = await capturedHost.readSessionTopology!();
    const alphaTopo = topology.get(alphaId);
    assert.equal(alphaTopo?.accentColor, '#3b82f6');
    assert.equal(alphaTopo?.badge, 'Lead scriptx/script');
    const betaTopo = topology.get(betaId);
    assert.equal(betaTopo?.accentColor, undefined);
    assert.equal(betaTopo?.badge?.length, 32);

    // 5. P0-1 SSE principal isolation: read_cursors.updated delivered ONLY to matching principal
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const openSse = async (headers: Record<string, string>, query = '') => {
      const controller = new AbortController();
      const response = await fetch(`${address}/api/events${query}`, {
        headers: { accept: 'text/event-stream', ...headers },
        signal: controller.signal,
      });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const readUntil = async (predicate: (text: string) => boolean, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate(buffer) && Date.now() < deadline) {
          const remaining = Math.max(10, deadline - Date.now());
          const chunk = await Promise.race([
            reader.read(),
            new Promise<{ done: true; value: undefined }>((resolve) =>
              setTimeout(() => resolve({ done: true, value: undefined }), remaining),
            ),
          ]);
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
        }
        return buffer;
      };
      await readUntil((t) => t.includes('event: ready'));
      return {
        readUntil,
        close: () => {
          controller.abort();
          return reader.cancel().catch(() => {});
        },
      };
    };

    const aliceSse = await openSse({ 'x-test-user': 'alice' });
    const bobSse = await openSse({ 'x-test-user': 'bob' });
    const shareSse = await openSse(shareAuth, `?session=${encodeURIComponent(alphaId)}`);
    try {
      const markRes = await app.inject({
        method: 'POST',
        url: '/api/sessions/read-cursors',
        headers: { 'x-test-user': 'alice' },
        payload: { sessionIds: [alphaId], readAt: '2026-12-25T11:30:00.000Z' },
      });
      assert.equal(markRes.statusCode, 200);

      const aliceBuf = await aliceSse.readUntil((t) => t.includes('session.read_cursors.updated'));
      assert.ok(aliceBuf.includes('session.read_cursors.updated'));
      assert.ok(aliceBuf.includes('2026-12-25T11:30:00.000Z'));

      const bobBuf = await bobSse.readUntil(() => false, 250);
      assert.ok(!bobBuf.includes('session.read_cursors.updated'));

      const shareBuf = await shareSse.readUntil(() => false, 250);
      assert.ok(!shareBuf.includes('session.read_cursors.updated'));
    } finally {
      await Promise.all([aliceSse.close(), bobSse.close(), shareSse.close()]);
    }
  } finally {
    await app.close();
    events.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-6: topology sanitizer unit edge cases', () => {
  assert.equal(sanitizeTopologyAccentColor('emerald'), 'emerald');
  assert.equal(sanitizeTopologyAccentColor(' #0Af '), '#0af');
  assert.equal(sanitizeTopologyAccentColor('#112233'), '#112233');
  assert.equal(sanitizeTopologyAccentColor('var(--evil)'), undefined);
  assert.equal(sanitizeTopologyAccentColor('expression(alert(1))'), undefined);
  assert.equal(sanitizeTopologyAccentColor('#12345'), undefined);
  assert.equal(sanitizeTopologyBadge('  Active\n\t<b>tag</b>  '), 'Activebtag/b');
  assert.equal(sanitizeTopologyBadge('   '), undefined);
  const cleaned = sanitizeSessionTopologyInfo({
    groupId: ' g1 ',
    accentColor: 'blue',
    badge: 'OK',
  });
  assert.deepEqual(cleaned, { groupId: 'g1', accentColor: 'blue', badge: 'OK' });
});
