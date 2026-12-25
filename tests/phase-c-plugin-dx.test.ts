import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  sanitizeActiveToolName,
  type Adapter,
  type NativeSession,
  type QuotaOverviewItem,
  type QuotaView,
} from '../packages/core/src/index.ts';
import type {
  PierPlugin,
  PierWebSdkClient,
  SessionTopologyInfo,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import type { HudQuotaClient, HudSessionClient, PierClient } from '../packages/sdk/src/index.ts';
import type {
  PierLeadQuickDockProps,
  PierQuotaPanelProps,
  UsePierLeadRosterOptions,
  UsePierQuotaOverviewOptions,
  UsePierSessionHudStateOptions,
} from '../packages/react/src/index.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import { PostgresPluginStateStore } from '../apps/daemon/src/storage/postgres-plugin-state.ts';
import { SqlitePluginStateStore } from '../apps/daemon/src/storage/sqlite-plugin-state.ts';
import {
  PLUGIN_STATE_MAX_BYTES,
  type PluginStateStore,
} from '../apps/daemon/src/storage/plugin-state-store.ts';
import type { PgRunner } from '../apps/daemon/src/storage/postgres.ts';
import type { SqlExecutor } from '../apps/daemon/src/storage/types.ts';
import { createSessionSummaryProjector } from '../apps/daemon/src/server/session-summary-projector.ts';
import { readUnifiedQuotaOverviewWithMeta } from '../apps/daemon/src/server/quota-overview.ts';
import { hashNewPassword } from '../apps/daemon/src/server/access-helpers.ts';
import type { EventStorage } from '../apps/daemon/src/storage/event-types.ts';

// P0-1 static type parity assertions: PierWebSdkClient must assign directly with zero casts.
type AssertAssignable<To, _From extends To> = true;
type _CheckSdkToHudSession = AssertAssignable<HudSessionClient, PierWebSdkClient>;
type _CheckSdkToHudQuota = AssertAssignable<HudQuotaClient, PierWebSdkClient>;
type _CheckSdkToUseHud = AssertAssignable<
  UsePierSessionHudStateOptions['client'],
  PierWebSdkClient
>;
type _CheckSdkToUseRoster = AssertAssignable<UsePierLeadRosterOptions['client'], PierWebSdkClient>;
type _CheckSdkToUseQuota = AssertAssignable<
  UsePierQuotaOverviewOptions['client'],
  PierWebSdkClient
>;
type _CheckSdkToDock = AssertAssignable<PierLeadQuickDockProps['client'], PierWebSdkClient>;
type _CheckSdkToQuotaPanel = AssertAssignable<PierQuotaPanelProps['client'], PierWebSdkClient>;
type _CheckPierClientToWebSdk = AssertAssignable<PierWebSdkClient, PierClient>;
const _staticParityOk: readonly [
  _CheckSdkToHudSession,
  _CheckSdkToHudQuota,
  _CheckSdkToUseHud,
  _CheckSdkToUseRoster,
  _CheckSdkToUseQuota,
  _CheckSdkToDock,
  _CheckSdkToQuotaPanel,
  _CheckPierClientToWebSdk,
] = [true, true, true, true, true, true, true, true];
assert.equal(_staticParityOk.length, 8);

function makeStubAdapter(sessions: NativeSession[]): Adapter {
  return {
    agent: 'codex',
    async list() {
      return sessions;
    },
    async lookup(nativeId) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new Error('not found');
      return found;
    },
    async read(nativeId) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new Error('not found');
      return {
        session: {
          ...found,
          activity: found.activity ?? { state: 'idle' },
        },
        access: { mode: 'reply' as const },
        messages: [],
        turns: [],
      };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };
}

async function createPglitePluginStateStore(schema: string): Promise<{
  store: PluginStateStore;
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
  return {
    store: new PostgresPluginStateStore(runner, postgresTables(schema)),
    close: async () => db.close(),
  };
}

async function runPluginStateStoreContract(store: PluginStateStore) {
  const missing = await store.get('alice', 'demo-plugin');
  assert.deepEqual(missing, { state: null, updatedAt: null });

  const first = await store.set('alice', 'demo-plugin', { layout: 'grid', zoom: 1.25 });
  assert.deepEqual(first.state, { layout: 'grid', zoom: 1.25 });
  assert.equal(first.revision, 1);
  assert.ok(first.updatedAt);

  const second = await store.set('alice', 'demo-plugin', { layout: 'list', collapsed: true });
  assert.deepEqual(second.state, { layout: 'list', collapsed: true });
  assert.equal(second.revision, 2);

  // Principal isolation
  const bobRead = await store.get('bob', 'demo-plugin');
  assert.deepEqual(bobRead, { state: null, updatedAt: null });

  await store.set('bob', 'demo-plugin', { layout: 'compact' });
  const aliceRead = await store.get('alice', 'demo-plugin');
  assert.deepEqual(aliceRead.state, { layout: 'list', collapsed: true });
  assert.equal(aliceRead.revision, 2);

  // Reject oversized payload (> 64 KiB)
  const oversized = { blob: 'a'.repeat(PLUGIN_STATE_MAX_BYTES) };
  await assert.rejects(() => store.set('alice', 'demo-plugin', oversized), /64 KB|65536/);

  // Reject prototype-pollution keys
  const polluted = JSON.parse('{"nested":{"constructor":{"polluted":true}}}') as Record<
    string,
    unknown
  >;
  await assert.rejects(() => store.set('alice', 'demo-plugin', polluted), /保留键名/);
}

test('PluginStateStore contract parity across SQLite and PostgreSQL (PGlite)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-plugin-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = new SendJournal(dir);
  t.after(() => journal.close());

  await runPluginStateStoreContract(journal.pluginState);
  assert.ok(journal.pluginState instanceof SqlitePluginStateStore);

  const pg = await createPglitePluginStateStore('plugin_state_test');
  t.after(() => pg.close());
  await runPluginStateStoreContract(pg.store);
});

test('GET /api/sessions/topology distinguishes no_provider, empty, visible filtering, and share 403', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-topology-route-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const workDir = join(dir, 'repo');
  const baseSessions: NativeSession[] = [
    {
      nativeId: 'lead-1',
      title: 'Lead Session',
      cwd: workDir,
      updatedAt: '2026-12-25T10:00:00.000Z',
      activity: { state: 'idle' },
    },
    {
      nativeId: 'child-1',
      title: 'Child Session',
      cwd: workDir,
      updatedAt: '2026-12-25T10:01:00.000Z',
      activity: { state: 'running' },
    },
  ];

  // 1) Without any topology provider -> no_provider
  const service1 = new PierService(
    [{ source: workDir, label: 'Codex', adapter: makeStubAdapter(baseSessions) }],
    () => true,
  );
  const list1 = await service1.list();
  const s1Id = list1.sessions.find((s) => s.nativeId === 'lead-1')!.id;
  const s2Id = list1.sessions.find((s) => s.nativeId === 'child-1')!.id;

  const journal1 = new SendJournal(join(dir, 'no-provider'));
  const events1 = new EventStore(join(dir, 'no-provider'));
  const app1 = buildServer({
    service: service1,
    journal: journal1,
    events: events1,
    plugins: [],
  });
  t.after(async () => {
    await app1.close();
    events1.close();
    journal1.close();
  });
  await app1.ready();

  const authHeaders = { authorization: `Bearer ${journal1.token}` };
  const noProvRes = await app1.inject({
    method: 'GET',
    url: '/api/sessions/topology',
    headers: authHeaders,
  });
  assert.equal(noProvRes.statusCode, 200);
  assert.deepEqual(noProvRes.json(), {
    available: false,
    hasProvider: false,
    providerCount: 0,
    reason: 'no_provider',
    items: {},
  });

  // Share guest -> 403
  const verifier1 = await hashNewPassword('pw1234');
  const share = await journal1.createSessionShare(s1Id, 'read-only', verifier1, null);
  const shareSession = await journal1.issueShareSession(share.id, verifier1);
  assert.ok(shareSession);
  const shareRes = await app1.inject({
    method: 'GET',
    url: '/api/sessions/topology',
    headers: { authorization: `Bearer ${shareSession.token}` },
  });
  assert.equal(shareRes.statusCode, 403);

  // 2) With topology provider returning empty vs populated map
  let topologyEntries = new Map<string, SessionTopologyInfo>();
  const topologyPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'demo-topology',
    name: 'Demo Topology',
    server(host) {
      host.registerSessionTopologyProvider?.(() => topologyEntries);
    },
  };
  const service2 = new PierService(
    [{ source: workDir, label: 'Codex', adapter: makeStubAdapter(baseSessions) }],
    () => true,
  );
  const journal2 = new SendJournal(join(dir, 'with-provider'));
  const events2 = new EventStore(join(dir, 'with-provider'));
  const app2 = buildServer({
    service: service2,
    journal: journal2,
    events: events2,
    plugins: [topologyPlugin],
  });
  t.after(async () => {
    await app2.close();
    events2.close();
    journal2.close();
  });
  await app2.ready();
  const auth2 = { authorization: `Bearer ${journal2.token}` };

  const emptyRes = await app2.inject({
    method: 'GET',
    url: '/api/sessions/topology',
    headers: auth2,
  });
  assert.equal(emptyRes.statusCode, 200);
  assert.deepEqual(emptyRes.json(), {
    available: true,
    hasProvider: true,
    providerCount: 1,
    reason: 'empty',
    items: {},
  });

  topologyEntries = new Map<string, SessionTopologyInfo>([
    [
      s1Id,
      { groupId: 'g1', groupTitle: 'Alpha', role: 'lead', accentColor: 'blue', badge: 'Lead' },
    ],
    [s2Id, { groupId: 'g1', groupTitle: 'Alpha', role: 'managed_child', isManagedChild: true }],
    ['codex.0123456789abcdef01234567.invisible', { groupId: 'g2', role: 'lead' }],
  ]);

  const populatedRes = await app2.inject({
    method: 'GET',
    url: '/api/sessions/topology',
    headers: auth2,
  });
  assert.equal(populatedRes.statusCode, 200);
  const populated = populatedRes.json() as {
    available: boolean;
    hasProvider: boolean;
    providerCount: number;
    reason?: string;
    items: Record<string, SessionTopologyInfo>;
  };
  assert.equal(populated.available, true);
  assert.equal(populated.hasProvider, true);
  assert.equal(populated.providerCount, 1);
  assert.equal(populated.reason, undefined);
  assert.deepEqual(Object.keys(populated.items).sort(), [s2Id, s1Id]);
  assert.equal(populated.items[s1Id]?.role, 'lead');
  assert.equal(populated.items[s1Id]?.badge, 'Lead');

  // Filter via ?sessionIds=
  const filteredRes = await app2.inject({
    method: 'GET',
    url: `/api/sessions/topology?sessionIds=${encodeURIComponent(s1Id)}`,
    headers: auth2,
  });
  assert.equal(filteredRes.statusCode, 200);
  assert.deepEqual(Object.keys(filteredRes.json().items), [s1Id]);
});

test('GET/PUT /api/plugins/:id/state enforces enabled plugins, share 403, prototype guard, and 64KB limit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-plugin-kv-route-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const demoPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'demo-kv-plugin',
    name: 'Demo KV Plugin',
    server() {},
  };
  const workDir = join(dir, 'repo');
  const service = new PierService(
    [
      {
        source: workDir,
        label: 'Codex',
        adapter: makeStubAdapter([
          {
            nativeId: 's1',
            title: 'S1',
            cwd: workDir,
            updatedAt: '2026-12-25T10:00:00.000Z',
            activity: { state: 'idle' },
          },
        ]),
      },
    ],
    () => true,
  );
  const s1Id = (await service.list()).sessions[0]!.id;
  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const app = buildServer({
    service,
    journal,
    events,
    plugins: [demoPlugin],
  });
  t.after(async () => {
    await app.close();
    events.close();
    journal.close();
  });
  await app.ready();

  const auth = { authorization: `Bearer ${journal.token}` };

  // Unregistered plugin ID -> 404
  const unknownRes = await app.inject({
    method: 'GET',
    url: '/api/plugins/nonexistent-plugin/state',
    headers: auth,
  });
  assert.equal(unknownRes.statusCode, 404);

  // Enabled plugin unset -> 200 { state: null, updatedAt: null }
  const initialRes = await app.inject({
    method: 'GET',
    url: '/api/plugins/demo-kv-plugin/state',
    headers: auth,
  });
  assert.equal(initialRes.statusCode, 200);
  assert.deepEqual(initialRes.json(), { state: null, updatedAt: null });

  // PUT valid state
  const putRes = await app.inject({
    method: 'PUT',
    url: '/api/plugins/demo-kv-plugin/state',
    headers: { ...auth, 'content-type': 'application/json' },
    payload: JSON.stringify({ dockCollapsed: true, columns: ['waiting', 'working'] }),
  });
  assert.equal(putRes.statusCode, 200);
  assert.deepEqual(putRes.json().state, { dockCollapsed: true, columns: ['waiting', 'working'] });
  assert.equal(putRes.json().revision, 1);

  // GET returns saved state
  const afterRes = await app.inject({
    method: 'GET',
    url: '/api/plugins/demo-kv-plugin/state',
    headers: auth,
  });
  assert.equal(afterRes.statusCode, 200);
  assert.deepEqual(afterRes.json().state, { dockCollapsed: true, columns: ['waiting', 'working'] });

  // Prototype-pollution key -> 400
  const protoRes = await app.inject({
    method: 'PUT',
    url: '/api/plugins/demo-kv-plugin/state',
    headers: { ...auth, 'content-type': 'application/json' },
    payload: '{"__proto__":{"polluted":true}}',
  });
  assert.equal(protoRes.statusCode, 400);

  // Non-object JSON array -> 400
  const arrRes = await app.inject({
    method: 'PUT',
    url: '/api/plugins/demo-kv-plugin/state',
    headers: { ...auth, 'content-type': 'application/json' },
    payload: '[1,2,3]',
  });
  assert.equal(arrRes.statusCode, 400);

  // > 64 KiB -> 413
  const bigRes = await app.inject({
    method: 'PUT',
    url: '/api/plugins/demo-kv-plugin/state',
    headers: { ...auth, 'content-type': 'application/json' },
    payload: JSON.stringify({ pad: 'x'.repeat(PLUGIN_STATE_MAX_BYTES + 10) }),
  });
  assert.equal(bigRes.statusCode, 413);

  // Share guest -> 403 on both GET and PUT
  const verifier = await hashNewPassword('pw1234');
  const share = await journal.createSessionShare(s1Id, 'read-only', verifier, null);
  const shareSession = await journal.issueShareSession(share.id, verifier);
  assert.ok(shareSession);
  const shareGet = await app.inject({
    method: 'GET',
    url: '/api/plugins/demo-kv-plugin/state',
    headers: { authorization: `Bearer ${shareSession.token}` },
  });
  assert.equal(shareGet.statusCode, 403);
  const sharePut = await app.inject({
    method: 'PUT',
    url: '/api/plugins/demo-kv-plugin/state',
    headers: { authorization: `Bearer ${shareSession.token}`, 'content-type': 'application/json' },
    payload: JSON.stringify({ ok: true }),
  });
  assert.equal(sharePut.statusCode, 403);
});

test('readUnifiedQuotaOverviewWithMeta distinguishes no_provider, no_supported_channel, empty, and ready', async () => {
  const baseDeps = {
    localDeviceId: 'dev-local',
    getPrincipal: () => undefined,
    logWarn: () => {},
  };

  // 1) No provider & no local quota
  const noProv = await readUnifiedQuotaOverviewWithMeta({
    ...baseDeps,
    quotaOverviewProviders: [],
  });
  assert.equal(noProv.hasProvider, false);
  assert.equal(noProv.available, false);
  assert.equal(noProv.supportedChannelCount, 0);
  assert.equal(noProv.emptyReason, 'no_provider');

  // 2) Provider present but only unsupported channel
  const unsupportedView: QuotaView = {
    target: {
      deviceId: 'dev-local',
      sourceBindingId: 'b1',
      quotaScopeId: 's1',
      accountGeneration: 'g1',
      owner: { kind: 'runtime', agent: 'codex' },
    },
    freshness: 'fresh',
    connectivity: 'online',
    current: { kind: 'unavailable', reason: 'unsupported' },
  };
  const noSupported = await readUnifiedQuotaOverviewWithMeta({
    ...baseDeps,
    quota: {
      async list() {
        return [unsupportedView];
      },
    },
    quotaOverviewProviders: [],
  });
  assert.equal(noSupported.hasProvider, true);
  assert.equal(noSupported.available, false);
  assert.equal(noSupported.supportedChannelCount, 0);
  assert.equal(noSupported.emptyReason, 'no_supported_channel');

  // 3) Supported channel exists but no snapshot yet -> empty
  const notObservedView: QuotaView = {
    ...unsupportedView,
    capabilities: { passive: true, active: 'supported' },
    current: { kind: 'unavailable', reason: 'not-observed' },
  };
  const emptyRes = await readUnifiedQuotaOverviewWithMeta({
    ...baseDeps,
    quota: {
      async list() {
        return [notObservedView];
      },
    },
    quotaOverviewProviders: [],
  });
  assert.equal(emptyRes.hasProvider, true);
  assert.equal(emptyRes.available, true);
  assert.equal(emptyRes.supportedChannelCount, 1);
  assert.equal(emptyRes.emptyReason, 'empty');

  // 4) Ready with available snapshot -> no emptyReason
  const readyItem: QuotaOverviewItem = {
    deviceId: 'dev-local',
    status: 'ready',
    views: [
      {
        ...unsupportedView,
        current: {
          kind: 'available',
          snapshot: {
            version: 1,
            target: unsupportedView.target,
            label: 'Codex',
            observedAt: '2026-12-25T10:00:00.000Z',
            completeness: 'complete',
            windows: [],
          },
        },
      },
    ],
  };
  const readyRes = await readUnifiedQuotaOverviewWithMeta({
    ...baseDeps,
    quotaOverviewProviders: [{ pluginId: 'demo', provider: async () => [readyItem] }],
  });
  assert.equal(readyRes.hasProvider, true);
  assert.equal(readyRes.available, true);
  assert.equal(readyRes.supportedChannelCount, 1);
  assert.equal(readyRes.emptyReason, undefined);
});

test('sanitizeActiveToolName and SessionSummaryProjector project only sanitized activeTool while running', async () => {
  assert.equal(sanitizeActiveToolName('read_file /etc/passwd'), 'read_file');
  assert.equal(sanitizeActiveToolName('  edit_file(foo.ts) '), 'edit_file');
  assert.equal(sanitizeActiveToolName('/usr/bin/bash'), undefined);
  assert.equal(sanitizeActiveToolName('sk-1234567890abcdef'), undefined);
  assert.equal(sanitizeActiveToolName('a'.repeat(100))?.length, 64);

  const listeners = new Set<(row: { event: unknown }) => void>();
  const fakeEvents = {
    subscribe(fn: (row: { event: unknown }) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async lastCompletedTimestamps() {
      return new Map<string, string>();
    },
  } as unknown as EventStorage;

  const projector = createSessionSummaryProjector({ events: fakeEvents });
  const runningSession = {
    id: 's-1',
    nativeId: 's-1',
    title: 'Running',
    cwd: '/tmp',
    updatedAt: '2026-12-25T10:00:00.000Z',
    agent: 'codex',
    activity: { state: 'running' as const },
  };

  for (const fn of listeners) {
    fn({
      event: {
        type: 'tool.started',
        sessionId: 's-1',
        tool: { name: 'edit_file /secret/token.env', status: 'running' },
      },
    });
  }
  const [projectedRunning] = await projector.projectSessions([runningSession]);
  assert.equal(projectedRunning?.activity.activeTool, 'edit_file');

  // Completing the turn clears activeTool
  for (const fn of listeners) {
    fn({
      event: {
        type: 'turn.completed',
        sessionId: 's-1',
        observedAt: '2026-12-25T10:01:00.000Z',
      },
    });
  }
  const [projectedIdle] = await projector.projectSessions([
    { ...runningSession, activity: { state: 'idle' } },
  ]);
  assert.equal(projectedIdle?.activity.activeTool, undefined);
  projector.close();
});
