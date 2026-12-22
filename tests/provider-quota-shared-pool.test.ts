import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type {
  Adapter,
  LocalQuotaReadResult,
  LocalQuotaScope,
  QuotaView,
  QuotaWindow,
} from '../packages/core/src/index.ts';
import type { PierPluginDeviceInfo, PierPluginServerHost } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { DeviceQuotaService } from '../apps/daemon/src/quota-service.ts';
import { QuotaStore, quotaRecordKey } from '../apps/daemon/src/quota-store.ts';
import { createProviderQuotaReader } from '../apps/daemon/src/provider-quota.ts';
import { QuotaFederation } from '../plugins/usage/src/quota-federation.ts';
import { quotaTargetKey, type QuotaNodeResponse } from '../plugins/usage/src/quota-model.ts';
import type { QuotaMirrorStore } from '../plugins/usage/src/quota-store.ts';

const t0 = Date.parse('2026-12-21T00:00:00.000Z');
const t1 = Date.parse('2026-12-22T02:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

function percentWindow(remaining: number, time: number): QuotaWindow {
  return {
    id: 'Gemini Models:gemini-weekly',
    label: 'Gemini Models · Weekly Limit Remaining',
    observedAt: iso(time),
    source: 'active',
    resetsAt: '2026-12-28T03:30:29.000Z',
    windowSeconds: 604800,
    modelMatch: { kind: 'group', groupId: 'Gemini Models' },
    metric: { kind: 'percent', remainingPercent: remaining, usedPercent: 100 - remaining },
  };
}

function makeAdapter(options: {
  agent: string;
  label: string;
  scope: () => LocalQuotaScope | undefined;
  read: () => Promise<LocalQuotaReadResult>;
}): Adapter {
  return {
    agent: options.agent,
    quotaCapabilities: { passive: false, active: 'supported' },
    quotaScope: async () => options.scope(),
    readQuota: async (input) => {
      if (input.mode === 'cached') return { kind: 'unavailable', reason: 'not-observed' };
      return options.read();
    },
    readQuotaAttribution: async () => {
      const current = options.scope();
      return current
        ? {
            channel: 'native',
            nativeMode: 'subscription',
            scope: current,
            observedAt: iso(t1),
          }
        : { channel: 'unknown', reason: 'missing-provenance', observedAt: iso(t1) };
    },
    sessionProvider: () => 'native',
    list: async () => [],
    locate: async (nativeId) => ({ nativeId, cwd: '/tmp' }),
    lookup: async () => {
      throw new Error('unused');
    },
    read: async () => {
      throw new Error('unused');
    },
    send: async () => {
      throw new Error('unused');
    },
  };
}

const emptyProviders = createProviderQuotaReader(
  () => [],
  () => undefined,
);

test('legacy provider-quota.sqlite rows (NULL identity_digest) converge cleanly to one shared pool without plaintext email', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-shared-quota-legacy-'));
  let store = new QuotaStore(dir);
  try {
    // Seed legacy rows with NULL identity_digest and conflicting old/new snapshots.
    const legacyCliScope = store.scope('agy:/home/u/.gemini/antigravity-cli');
    const legacyAppScope = store.scope('agy-app:/home/u/.gemini/antigravity');
    assert.notEqual(legacyCliScope.quotaScopeId, legacyAppScope.quotaScopeId);

    const cliBindingId = 'agy.111111111111111111111111';
    const appBindingId = 'agy-app.222222222222222222222222';
    const cliLegacyTarget = {
      deviceId: 'dev-1',
      sourceBindingId: cliBindingId,
      owner: { kind: 'runtime' as const, agent: 'agy' },
      ...legacyCliScope,
    };
    const appLegacyTarget = {
      deviceId: 'dev-1',
      sourceBindingId: appBindingId,
      owner: { kind: 'runtime' as const, agent: 'agy-app' },
      ...legacyAppScope,
    };
    store.write(quotaRecordKey(cliBindingId, cliLegacyTarget.owner), {
      target: cliLegacyTarget,
      capabilities: { passive: false, active: 'supported' },
      current: {
        kind: 'available',
        snapshot: {
          version: 1,
          target: cliLegacyTarget,
          label: 'Agy CLI',
          observedAt: iso(t1),
          completeness: 'complete',
          windows: [percentWindow(83, t1)],
        },
      },
      lastSnapshot: {
        version: 1,
        target: cliLegacyTarget,
        label: 'Agy CLI',
        observedAt: iso(t1),
        completeness: 'complete',
        windows: [percentWindow(83, t1)],
      },
      freshness: 'fresh',
      connectivity: 'online',
      fetchedAt: iso(t1),
    });
    store.write(quotaRecordKey(appBindingId, appLegacyTarget.owner), {
      target: appLegacyTarget,
      capabilities: { passive: false, active: 'supported' },
      current: {
        kind: 'available',
        snapshot: {
          version: 1,
          target: appLegacyTarget,
          label: 'Agy App',
          observedAt: iso(t0),
          completeness: 'complete',
          windows: [percentWindow(89, t0)],
        },
      },
      lastSnapshot: {
        version: 1,
        target: appLegacyTarget,
        label: 'Agy App',
        observedAt: iso(t0),
        completeness: 'complete',
        windows: [percentWindow(89, t0)],
      },
      freshness: 'stale',
      connectivity: 'online',
      fetchedAt: iso(t0),
    });
    store.close();

    // Restart with unified identity enabled on both agy and agy-app.
    store = new QuotaStore(dir);
    const emailIdentity = 'antigravity:unified:alice@example.com';
    const upgradedCli = store.scope('agy:/home/u/.gemini/antigravity-cli', emailIdentity);
    const upgradedApp = store.scope('agy-app:/home/u/.gemini/antigravity', emailIdentity);

    assert.deepEqual(upgradedApp, upgradedCli, 'both sources converge to the exact shared scope');
    assert.deepEqual(
      upgradedCli,
      legacyCliScope,
      'first upgraded legacy row preserves its durable scope so snapshots survive',
    );

    // Ensure raw email never lands in SQLite.
    const rawDb = new DatabaseSync(join(dir, 'provider-quota.sqlite'));
    try {
      const rows = rawDb
        .prepare('SELECT source, scope, identity_digest FROM quota_scopes')
        .all() as Array<{ source: string; scope: string; identity_digest: string | null }>;
      for (const row of rows) {
        assert.equal(JSON.stringify(row).includes('alice@example.com'), false);
        assert.match(String(row.identity_digest), /^[0-9a-f]{64}$/);
      }
    } finally {
      rawDb.close();
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('shared runtime pool synchronizes refresh, coalesces concurrent reads, shares cooldown, and isolates distinct/switched accounts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-shared-quota-pool-'));
  const store = new QuotaStore(dir);
  let now = t1;
  let cliIdentity: string | undefined = 'antigravity:unified:alice@example.com';
  let appIdentity: string | undefined = 'antigravity:unified:alice@example.com';
  let upstreamCalls = 0;
  let remaining = 77;
  let releasePending: (() => void) | undefined;

  const cliScope = () => (cliIdentity ? store.scope('agy:/isolated/cli', cliIdentity) : undefined);
  const appScope = () =>
    appIdentity ? store.scope('agy-app:/isolated/app', appIdentity) : undefined;

  const service = new PierService(
    [
      {
        source: '/isolated/cli',
        label: 'Agy CLI',
        adapter: makeAdapter({
          agent: 'agy',
          label: 'Agy CLI',
          scope: cliScope,
          read: async () => {
            upstreamCalls++;
            if (releasePending) {
              await new Promise<void>((resolve) => {
                const done = releasePending!;
                releasePending = () => {
                  done();
                  resolve();
                };
              });
            }
            return {
              kind: 'available',
              snapshot: {
                version: 1,
                scope: cliScope()!,
                label: 'Agy CLI',
                observedAt: iso(now),
                completeness: 'complete',
                windows: [percentWindow(remaining, now)],
              },
            };
          },
        }),
      },
      {
        source: '/isolated/app',
        label: 'Agy App',
        adapter: makeAdapter({
          agent: 'agy-app',
          label: 'Agy App',
          scope: appScope,
          read: async () => {
            upstreamCalls++;
            return {
              kind: 'available',
              snapshot: {
                version: 1,
                scope: appScope()!,
                label: 'Agy App',
                observedAt: iso(now),
                completeness: 'complete',
                windows: [percentWindow(remaining, now)],
              },
            };
          },
        }),
      },
    ],
    () => true,
  );
  const [cliBinding, appBinding] = service.quotaBindings();
  const cliOwner = { kind: 'runtime' as const, agent: 'agy' };
  const appOwner = { kind: 'runtime' as const, agent: 'agy-app' };
  const quota = new DeviceQuotaService({
    deviceId: 'dev-1',
    service,
    store,
    providers: emptyProviders,
    clock: () => now,
  });

  try {
    // Concurrent refreshes on CLI and App coalesce into a single upstream call.
    releasePending = () => undefined;
    const p1 = quota.read(cliBinding.sourceBindingId, cliOwner, { mode: 'refresh' });
    const p2 = quota.read(appBinding.sourceBindingId, appOwner, { mode: 'refresh' });
    releasePending();
    releasePending = undefined;
    const [cliRefreshed, appRefreshed] = await Promise.all([p1, p2]);
    assert.equal(upstreamCalls, 1, 'shared pool single-flight executes upstream once');
    assert.equal(cliRefreshed.current.kind, 'available');
    assert.equal(appRefreshed.current.kind, 'available');
    assert.equal(cliRefreshed.target.quotaScopeId, appRefreshed.target.quotaScopeId);
    assert.equal(cliRefreshed.target.accountGeneration, appRefreshed.target.accountGeneration);
    if (appRefreshed.current.kind === 'available') {
      assert.equal(appRefreshed.current.snapshot.label, 'Agy App');
      assert.equal(
        appRefreshed.current.snapshot.windows[0]!.metric.kind === 'percent' &&
          appRefreshed.current.snapshot.windows[0]!.metric.remainingPercent,
        77,
      );
    }

    // Immediate refresh on App within cooldown is absorbed without calling upstream again.
    now += 5_000;
    remaining = 50;
    await quota.read(appBinding.sourceBindingId, appOwner, { mode: 'refresh' });
    assert.equal(upstreamCalls, 1, 'shared cooldown prevents duplicate upstream call');

    // App session attribution binds to the shared verified pool.
    const appAttr = await quota.attribution(`${appBinding.sourceBindingId}.conv-42`);
    assert.equal(appAttr.channel, 'native');
    if (appAttr.channel === 'native') {
      assert.equal(appAttr.nativeMode, 'subscription');
      assert.equal(appAttr.quotaTarget?.quotaScopeId, cliRefreshed.target.quotaScopeId);
    }

    // Switching App to a different account detaches it cleanly from the shared pool.
    appIdentity = 'antigravity:unified:bob@example.com';
    const detachedAppScope = appScope()!;
    assert.notEqual(detachedAppScope.quotaScopeId, cliScope()!.quotaScopeId);
    const detachedAppCached = await quota.read(appBinding.sourceBindingId, appOwner, {
      mode: 'cached',
    });
    assert.equal(detachedAppCached.current.kind, 'unavailable');
    assert.equal(detachedAppCached.lastSnapshot, undefined);

    // Refreshing detached App does not overwrite CLI's 77% snapshot.
    now += 61_000;
    remaining = 22;
    const bobView = await quota.read(appBinding.sourceBindingId, appOwner, { mode: 'refresh' });
    assert.equal(upstreamCalls, 2);
    assert.equal(bobView.current.kind, 'available');
    const aliceCliCached = await quota.read(cliBinding.sourceBindingId, cliOwner, {
      mode: 'cached',
    });
    assert.equal(aliceCliCached.current.kind, 'available');
    if (aliceCliCached.current.kind === 'available') {
      assert.equal(
        aliceCliCached.current.snapshot.windows[0]!.metric.kind === 'percent' &&
          aliceCliCached.current.snapshot.windows[0]!.metric.remainingPercent,
        77,
      );
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('QuotaFederation.refresh synchronizes shared-pool siblings in the Hub mirror', async () => {
  const sharedScope = { quotaScopeId: 'shared-scope-1', accountGeneration: 'gen-1' };
  const cliTarget = {
    deviceId: 'node-a',
    sourceBindingId: 'agy.aaaaaaaaaaaaaaaaaaaaaaaa',
    owner: { kind: 'runtime' as const, agent: 'agy' },
    ...sharedScope,
  };
  const appTarget = {
    deviceId: 'node-a',
    sourceBindingId: 'agy-app.bbbbbbbbbbbbbbbbbbbbbbbb',
    owner: { kind: 'runtime' as const, agent: 'agy-app' },
    ...sharedScope,
  };
  const oldView = (target: typeof cliTarget | typeof appTarget, label: string): QuotaView => ({
    target,
    capabilities: { passive: false, active: 'supported' },
    current: {
      kind: 'available',
      snapshot: {
        version: 1,
        target,
        label,
        observedAt: iso(t1 - 10_000),
        completeness: 'complete',
        windows: [percentWindow(89, t1 - 10_000)],
      },
    },
    freshness: 'fresh',
    connectivity: 'online',
    fetchedAt: iso(t1 - 10_000),
  });
  const freshCliView: QuotaView = {
    target: cliTarget,
    capabilities: { passive: false, active: 'supported' },
    current: {
      kind: 'available',
      snapshot: {
        version: 1,
        target: cliTarget,
        label: 'Agy CLI',
        observedAt: iso(t1),
        completeness: 'complete',
        windows: [percentWindow(83, t1)],
      },
    },
    freshness: 'fresh',
    connectivity: 'online',
    fetchedAt: iso(t1),
  };

  const stored = new Map<string, QuotaView[]>([
    ['node-a', [oldView(cliTarget, 'Agy CLI'), oldView(appTarget, 'Agy App')]],
  ]);
  const mirror: QuotaMirrorStore = {
    async readDevice(id) {
      return stored.get(id) ?? [];
    },
    async replaceDevice(id, values) {
      stored.set(id, [...values]);
    },
    async write(value) {
      const list = stored.get(value.target.deviceId) ?? [];
      stored.set(value.target.deviceId, [
        ...list.filter((item) => quotaTargetKey(item.target) !== quotaTargetKey(value.target)),
        value,
      ]);
    },
    async pruneDevices() {},
    close() {},
  };
  const deviceInfo: PierPluginDeviceInfo = {
    id: 'node-a',
    name: 'Node A',
    role: 'node',
    local: false,
    online: true,
    ownerId: 'owner-a',
    plugins: [
      {
        id: 'usage',
        version: '1',
        methods: ['usage.quota.list', 'usage.quota.read', 'usage.quota.refresh'],
      },
    ],
    capabilities: { pluginCall: true },
  };
  const serverHost = {
    captureSubject: () => ({ id: 'u1', role: 'user' as const }),
    getRequestPrincipal: () => ({ id: 'u1', role: 'user' as const }),
    listDevices: async () => [deviceInfo],
    authorizeResource: async () => true,
    callDevicePlugin: async (
      _id: string,
      _plugin: string,
      method: string,
    ): Promise<QuotaNodeResponse> => {
      if (method === 'usage.quota.read') {
        return {
          version: 1,
          deviceId: 'node-a',
          sources: [cliTarget.sourceBindingId],
          views: [oldView(cliTarget, 'Agy CLI')],
        };
      }
      return {
        version: 1,
        deviceId: 'node-a',
        sources: [cliTarget.sourceBindingId],
        views: [freshCliView],
      };
    },
    log() {},
  } as unknown as PierPluginServerHost;

  const federation = new QuotaFederation(serverHost, mirror, () => t1);
  await federation.refresh(
    {},
    {
      version: 1,
      deviceId: 'node-a',
      sourceBindingId: cliTarget.sourceBindingId,
      owner: cliTarget.owner,
    },
  );
  const overview = await federation.list({});
  const views = overview.devices[0]!.views;
  assert.equal(views.length, 2);
  for (const view of views) {
    assert.equal(view.current.kind, 'available');
    if (view.current.kind === 'available') {
      assert.equal(
        view.current.snapshot.windows[0]!.metric.kind === 'percent' &&
          view.current.snapshot.windows[0]!.metric.remainingPercent,
        83,
      );
    }
  }
  const appMirrored = views.find((v) => v.target.sourceBindingId === appTarget.sourceBindingId);
  assert.equal(
    appMirrored?.current.kind === 'available' ? appMirrored.current.snapshot.label : '',
    'Agy App',
  );
});

test('P0-1: QuotaStore.scope detaches a previously verified source when accountIdentity becomes undefined', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-shared-quota-logout-'));
  const store = new QuotaStore(dir);
  try {
    const cli = store.scope('agy:/p/cli', 'antigravity:unified:alice@example.com');
    const app = store.scope('agy-app:/p/app', 'antigravity:unified:alice@example.com');
    assert.deepEqual(app, cli);

    // App logs out -> passes undefined identity. Must immediately detach from shared scope & clear digest.
    const detached = store.scope('agy-app:/p/app', undefined);
    assert.notEqual(detached.quotaScopeId, cli.quotaScopeId, 'detached source mints a new scopeId');
    assert.notEqual(
      detached.accountGeneration,
      cli.accountGeneration,
      'detached source rotates generation',
    );
    // CLI remains on its original shared pool unaffected.
    assert.deepEqual(store.scope('agy:/p/cli', 'antigravity:unified:alice@example.com'), cli);

    const rawDb = new DatabaseSync(join(dir, 'provider-quota.sqlite'));
    try {
      const appRow = rawDb
        .prepare('SELECT identity_digest FROM quota_scopes WHERE source=?')
        .get('agy-app:/p/app') as { identity_digest: string | null };
      assert.equal(appRow.identity_digest, null, 'identity_digest cleared to NULL on logout');
    } finally {
      rawDb.close();
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-2: reverse-order legacy NULL migration preserves the fresher/sole snapshot regardless of startup order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-shared-quota-order-'));
  let store = new QuotaStore(dir);
  try {
    const legacyCliScope = store.scope('agy:/isolated/cli');
    const legacyAppScope = store.scope('agy-app:/isolated/app');
    const tempService = new PierService(
      [
        {
          source: '/isolated/cli',
          label: 'Agy CLI',
          adapter: makeAdapter({
            agent: 'agy',
            label: 'Agy CLI',
            scope: () => legacyCliScope,
            read: async () => ({ kind: 'unavailable', reason: 'not-observed' }),
          }),
        },
        {
          source: '/isolated/app',
          label: 'Agy App',
          adapter: makeAdapter({
            agent: 'agy-app',
            label: 'Agy App',
            scope: () => legacyAppScope,
            read: async () => ({ kind: 'unavailable', reason: 'not-observed' }),
          }),
        },
      ],
      () => true,
    );
    const [cliB, appB] = tempService.quotaBindings();
    const cliLegacyTarget = {
      deviceId: 'dev-1',
      sourceBindingId: cliB.sourceBindingId,
      owner: { kind: 'runtime' as const, agent: 'agy' },
      ...legacyCliScope,
    };
    const appLegacyTarget = {
      deviceId: 'dev-1',
      sourceBindingId: appB.sourceBindingId,
      owner: { kind: 'runtime' as const, agent: 'agy-app' },
      ...legacyAppScope,
    };
    // Only CLI has the newer 83% snapshot; App has an older 89% snapshot.
    store.write(quotaRecordKey(cliB.sourceBindingId, cliLegacyTarget.owner), {
      target: cliLegacyTarget,
      capabilities: { passive: false, active: 'supported' },
      current: {
        kind: 'available',
        snapshot: {
          version: 1,
          target: cliLegacyTarget,
          label: 'Agy CLI',
          observedAt: iso(t1),
          completeness: 'complete',
          windows: [percentWindow(83, t1)],
        },
      },
      lastSnapshot: {
        version: 1,
        target: cliLegacyTarget,
        label: 'Agy CLI',
        observedAt: iso(t1),
        completeness: 'complete',
        windows: [percentWindow(83, t1)],
      },
      freshness: 'fresh',
      connectivity: 'online',
      fetchedAt: iso(t1),
    });
    store.write(quotaRecordKey(appB.sourceBindingId, appLegacyTarget.owner), {
      target: appLegacyTarget,
      capabilities: { passive: false, active: 'supported' },
      current: {
        kind: 'available',
        snapshot: {
          version: 1,
          target: appLegacyTarget,
          label: 'Agy App',
          observedAt: iso(t0),
          completeness: 'complete',
          windows: [percentWindow(89, t0)],
        },
      },
      lastSnapshot: {
        version: 1,
        target: appLegacyTarget,
        label: 'Agy App',
        observedAt: iso(t0),
        completeness: 'complete',
        windows: [percentWindow(89, t0)],
      },
      freshness: 'stale',
      connectivity: 'online',
      fetchedAt: iso(t0),
    });
    store.close();

    // Restart: App upgrades FIRST (older 89%), CLI upgrades SECOND (newer 83%).
    store = new QuotaStore(dir);
    const id = 'antigravity:unified:alice@example.com';
    const appUpgraded = store.scope('agy-app:/isolated/app', id);
    const cliUpgraded = store.scope('agy:/isolated/cli', id);
    assert.deepEqual(cliUpgraded, appUpgraded);

    const restartedService = new PierService(
      [
        {
          source: '/isolated/cli',
          label: 'Agy CLI',
          adapter: makeAdapter({
            agent: 'agy',
            label: 'Agy CLI',
            scope: () => cliUpgraded,
            read: async () => ({ kind: 'unavailable', reason: 'not-observed' }),
          }),
        },
        {
          source: '/isolated/app',
          label: 'Agy App',
          adapter: makeAdapter({
            agent: 'agy-app',
            label: 'Agy App',
            scope: () => appUpgraded,
            read: async () => ({ kind: 'unavailable', reason: 'not-observed' }),
          }),
        },
      ],
      () => true,
    );
    const quota = new DeviceQuotaService({
      deviceId: 'dev-1',
      service: restartedService,
      store,
      providers: emptyProviders,
      clock: () => t1,
    });
    const appCached = await quota.read(
      appB.sourceBindingId,
      { kind: 'runtime', agent: 'agy-app' },
      { mode: 'cached' },
    );
    const cliCached = await quota.read(
      cliB.sourceBindingId,
      { kind: 'runtime', agent: 'agy' },
      { mode: 'cached' },
    );
    for (const view of [appCached, cliCached]) {
      assert.equal(view.current.kind, 'available');
      if (view.current.kind === 'available') {
        assert.equal(
          view.current.snapshot.windows[0]!.metric.kind === 'percent' &&
            view.current.snapshot.windows[0]!.metric.remainingPercent,
          83,
          'fresher 83% snapshot survives reverse-order migration',
        );
      }
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-3 & P1-4: atomic cross-process pool cooldown blocks double CLI calls; poolInFlight waiter propagates errors and supports independent abort', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-shared-quota-atomic-'));
  const storeA = new QuotaStore(dir);
  const storeB = new QuotaStore(dir);
  let now = t1;
  let calls = 0;
  let releaseFirst: (() => void) | undefined;
  let failLeader = false;

  const id = 'antigravity:unified:alice@example.com';
  const makeSvc = (store: QuotaStore) =>
    new PierService(
      [
        {
          source: '/isolated/cli',
          label: 'Agy CLI',
          adapter: makeAdapter({
            agent: 'agy',
            label: 'Agy CLI',
            scope: () => store.scope('agy:/isolated/cli', id),
            read: async () => {
              calls++;
              await new Promise<void>((resolve) => {
                releaseFirst = resolve;
              });
              if (failLeader) throw new Error('leader-boom');
              return {
                kind: 'available',
                snapshot: {
                  version: 1,
                  scope: store.scope('agy:/isolated/cli', id),
                  label: 'Agy CLI',
                  observedAt: iso(now),
                  completeness: 'complete',
                  windows: [percentWindow(66, now)],
                },
              };
            },
          }),
        },
        {
          source: '/isolated/app',
          label: 'Agy App',
          adapter: makeAdapter({
            agent: 'agy-app',
            label: 'Agy App',
            scope: () => store.scope('agy-app:/isolated/app', id),
            read: async () => {
              calls++;
              return {
                kind: 'available',
                snapshot: {
                  version: 1,
                  scope: store.scope('agy-app:/isolated/app', id),
                  label: 'Agy App',
                  observedAt: iso(now),
                  completeness: 'complete',
                  windows: [percentWindow(66, now)],
                },
              };
            },
          }),
        },
      ],
      () => true,
    );

  const svcA = makeSvc(storeA);
  const svcB = makeSvc(storeB);
  const [cliBinding, appBinding] = svcA.quotaBindings();
  const cliOwner = { kind: 'runtime' as const, agent: 'agy' };
  const appOwner = { kind: 'runtime' as const, agent: 'agy-app' };
  const quotaA = new DeviceQuotaService({
    deviceId: 'dev-1',
    service: svcA,
    store: storeA,
    providers: emptyProviders,
    clock: () => now,
  });
  const quotaB = new DeviceQuotaService({
    deviceId: 'dev-1',
    service: svcB,
    store: storeB,
    providers: emptyProviders,
    clock: () => now,
  });

  try {
    // P1-3: Start refresh in process A (reserves shared pool cooldown before CLI finishes),
    // then concurrently attempt refresh on sibling in separate process B -> blocked atomically!
    const inFlightA = quotaA.read(cliBinding.sourceBindingId, cliOwner, { mode: 'refresh' });
    // Wait a tick for process A to enter read() and hold the SQLite pool reservation.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await quotaB.read(appBinding.sourceBindingId, appOwner, { mode: 'refresh' });
    assert.equal(calls, 1, 'cross-process atomic pool reserve prevents second CLI invocation');

    // P1-4: A waiter in process A can abort independently without cancelling leader inFlightA.
    const waiterAbort = new AbortController();
    const waiterPromise = quotaA.read(appBinding.sourceBindingId, appOwner, {
      mode: 'refresh',
      signal: waiterAbort.signal,
    });
    waiterAbort.abort(new Error('waiter-cancelled'));
    await assert.rejects(waiterPromise, /waiter-cancelled/);
    releaseFirst?.();
    const leaderResult = await inFlightA;
    assert.equal(leaderResult.current.kind, 'available', 'leader completes despite waiter abort');

    // P1-4: When leader fails/rejects (e.g. leader aborts), waiter propagates rejection instead of returning stale 66%.
    now += 61_000;
    const leaderAbort = new AbortController();
    const failingLeader = quotaA.read(cliBinding.sourceBindingId, cliOwner, {
      mode: 'refresh',
      signal: leaderAbort.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const observingWaiter = quotaA.read(appBinding.sourceBindingId, appOwner, { mode: 'refresh' });
    leaderAbort.abort(new Error('leader-aborted'));
    releaseFirst?.();
    await assert.rejects(failingLeader, /leader-aborted/);
    await assert.rejects(observingWaiter, /leader-aborted/);
  } finally {
    storeA.close();
    storeB.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-5 & P2-2: QuotaFederation skips scope-unverified siblings, enforces write auth on refresh, and syncs authorized siblings on read', async () => {
  const sharedScope = { quotaScopeId: 'shared-scope-sec', accountGeneration: 'gen-sec' };
  const cliTarget = {
    deviceId: 'node-a',
    sourceBindingId: 'agy.aaaaaaaaaaaaaaaaaaaaaaaa',
    owner: { kind: 'runtime' as const, agent: 'agy' },
    ...sharedScope,
  };
  const unverifiedAppTarget = {
    deviceId: 'node-a',
    sourceBindingId: 'agy-app.bbbbbbbbbbbbbbbbbbbbbbbb',
    owner: { kind: 'runtime' as const, agent: 'agy-app' },
    ...sharedScope,
  };
  const unauthorizedAppTarget = {
    deviceId: 'node-a',
    sourceBindingId: 'agy-app.cccccccccccccccccccccccc',
    owner: { kind: 'runtime' as const, agent: 'agy-app' },
    ...sharedScope,
  };
  const authorizedAppTarget = {
    deviceId: 'node-a',
    sourceBindingId: 'agy-app.dddddddddddddddddddddddd',
    owner: { kind: 'runtime' as const, agent: 'agy-app' },
    ...sharedScope,
  };
  const makeAvailable = (
    target: typeof cliTarget,
    label: string,
    remaining: number,
    ts: number,
  ): QuotaView => ({
    target,
    capabilities: { passive: false, active: 'supported' },
    current: {
      kind: 'available',
      snapshot: {
        version: 1,
        target,
        label,
        observedAt: iso(ts),
        completeness: 'complete',
        windows: [percentWindow(remaining, ts)],
      },
    },
    freshness: 'fresh',
    connectivity: 'online',
    fetchedAt: iso(ts),
  });
  const unverifiedSiblingWithStaleSnap: QuotaView = {
    target: unverifiedAppTarget,
    capabilities: { passive: false, active: 'supported' },
    current: { kind: 'unavailable', reason: 'scope-unverified' },
    lastSnapshot: {
      version: 1,
      target: unverifiedAppTarget,
      label: 'Agy App',
      observedAt: iso(t0),
      completeness: 'complete',
      windows: [percentWindow(91, t0)],
    },
    freshness: 'stale',
    connectivity: 'online',
    fetchedAt: iso(t0),
  };

  const stored = new Map<string, QuotaView[]>([
    [
      'node-a',
      [
        makeAvailable(cliTarget, 'Agy CLI', 89, t0),
        unverifiedSiblingWithStaleSnap,
        makeAvailable(unauthorizedAppTarget, 'Agy App Locked', 89, t0),
        makeAvailable(authorizedAppTarget, 'Agy App', 89, t0),
      ],
    ],
  ]);
  const mirror: QuotaMirrorStore = {
    async readDevice(id) {
      return stored.get(id) ?? [];
    },
    async replaceDevice(id, values) {
      stored.set(id, [...values]);
    },
    async write(value) {
      const list = stored.get(value.target.deviceId) ?? [];
      stored.set(value.target.deviceId, [
        ...list.filter((item) => quotaTargetKey(item.target) !== quotaTargetKey(value.target)),
        value,
      ]);
    },
    async pruneDevices() {},
    close() {},
  };
  const deviceInfo: PierPluginDeviceInfo = {
    id: 'node-a',
    name: 'Node A',
    role: 'node',
    local: false,
    online: true,
    ownerId: 'owner-a',
    plugins: [
      {
        id: 'usage',
        version: '1',
        methods: ['usage.quota.list', 'usage.quota.read', 'usage.quota.refresh'],
      },
    ],
    capabilities: { pluginCall: true },
  };
  let readRemaining = 89;
  let readTs = t0;
  let refreshRemaining = 74;
  const serverHost = {
    captureSubject: () => ({ id: 'u1', role: 'user' as const }),
    getRequestPrincipal: () => ({ id: 'u1', role: 'user' as const }),
    listDevices: async () => [deviceInfo],
    authorizeResource: async (
      _req: unknown,
      action: string,
      resource: { id: string; scopeKey?: string },
    ) => {
      if (action === 'write' && resource.scopeKey === unauthorizedAppTarget.sourceBindingId) {
        return false;
      }
      return true;
    },
    callDevicePlugin: async (
      _id: string,
      _plugin: string,
      method: string,
    ): Promise<QuotaNodeResponse> => ({
      version: 1,
      deviceId: 'node-a',
      sources: [cliTarget.sourceBindingId],
      views: [
        method === 'usage.quota.read'
          ? makeAvailable(cliTarget, 'Agy CLI', readRemaining, readTs)
          : makeAvailable(cliTarget, 'Agy CLI', refreshRemaining, t1),
      ],
    }),
    log() {},
  } as unknown as PierPluginServerHost;

  const federation = new QuotaFederation(serverHost, mirror, () => t1);
  // Refresh path: updates authorized sibling, skips scope-unverified and write-denied siblings.
  await federation.refresh(
    {},
    {
      version: 1,
      deviceId: 'node-a',
      sourceBindingId: cliTarget.sourceBindingId,
      owner: cliTarget.owner,
    },
  );
  const afterRefresh = await mirror.readDevice('node-a');
  const unverifiedAfter = afterRefresh.find(
    (v) => v.target.sourceBindingId === unverifiedAppTarget.sourceBindingId,
  );
  assert.deepEqual(unverifiedAfter?.current, { kind: 'unavailable', reason: 'scope-unverified' });
  const lockedAfter = afterRefresh.find(
    (v) => v.target.sourceBindingId === unauthorizedAppTarget.sourceBindingId,
  );
  assert.equal(
    lockedAfter?.current.kind === 'available' &&
      lockedAfter.current.snapshot.windows[0]!.metric.kind === 'percent' &&
      lockedAfter.current.snapshot.windows[0]!.metric.remainingPercent,
    89,
    'write-denied sibling is not mutated by refresh sync',
  );
  const authAfter = afterRefresh.find(
    (v) => v.target.sourceBindingId === authorizedAppTarget.sourceBindingId,
  );
  assert.equal(
    authAfter?.current.kind === 'available' &&
      authAfter.current.snapshot.windows[0]!.metric.kind === 'percent' &&
      authAfter.current.snapshot.windows[0]!.metric.remainingPercent,
    74,
    'authorized verified sibling synced on refresh',
  );

  // P2-2: Read path also syncs authorized verified siblings when newer data arrives.
  readRemaining = 61;
  readTs = t1 + 10_000;
  await federation.read(
    {},
    {
      version: 1,
      deviceId: 'node-a',
      sourceBindingId: cliTarget.sourceBindingId,
      owner: cliTarget.owner,
    },
  );
  const afterRead = await mirror.readDevice('node-a');
  const authAfterRead = afterRead.find(
    (v) => v.target.sourceBindingId === authorizedAppTarget.sourceBindingId,
  );
  assert.equal(
    authAfterRead?.current.kind === 'available' &&
      authAfterRead.current.snapshot.windows[0]!.metric.kind === 'percent' &&
      authAfterRead.current.snapshot.windows[0]!.metric.remainingPercent,
    61,
    'authorized verified sibling synced on online read',
  );
  const unverifiedAfterRead = afterRead.find(
    (v) => v.target.sourceBindingId === unverifiedAppTarget.sourceBindingId,
  );
  assert.deepEqual(unverifiedAfterRead?.current, {
    kind: 'unavailable',
    reason: 'scope-unverified',
  });
});
