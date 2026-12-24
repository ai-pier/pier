import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
import { type Binding, PierService } from '../packages/core/src/service.ts';
import { DeviceQuotaService } from '../apps/daemon/src/quota-service.ts';
import { QuotaStore, quotaRecordKey } from '../apps/daemon/src/quota-store.ts';
import { createProviderQuotaReader } from '../apps/daemon/src/provider-quota.ts';
import { QuotaFederation } from '../plugins/usage/src/quota-federation.ts';
import { quotaTargetKey, type QuotaNodeResponse } from '../plugins/usage/src/quota-model.ts';
import {
  QuotaStore as MirrorQuotaStore,
  type QuotaMirrorStore,
} from '../plugins/usage/src/quota-store.ts';
import { quotaFlightKey } from '../apps/daemon/src/quota-observations.ts';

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

test('P0-1 restart: durable detached state survives fresh QuotaStore + DeviceQuotaService restart, blocks unauthenticated refresh, and isolates re-login to account B', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-shared-quota-restart-detached-'));
  let cliIdentity: string | undefined = 'antigravity:unified:alice@example.com';
  let appIdentity: string | undefined = 'antigravity:unified:alice@example.com';
  let appCliCalls = 0;

  const buildInstance = (store: QuotaStore) => {
    const cliAdapter = makeAdapter({
      agent: 'agy',
      label: 'Agy CLI',
      scope: () => {
        const s = store.scope('agy:/isolated/cli', cliIdentity);
        return cliIdentity ? s : undefined;
      },
      read: async () => ({
        kind: 'available',
        snapshot: {
          version: 1,
          scope: store.scope('agy:/isolated/cli', cliIdentity),
          label: 'Agy CLI',
          observedAt: iso(t1),
          completeness: 'complete',
          windows: [percentWindow(83, t1)],
        },
      }),
    });
    const appAdapter = makeAdapter({
      agent: 'agy-app',
      label: 'Agy App',
      scope: () => {
        const s = store.scope('agy-app:/isolated/app', appIdentity);
        return appIdentity ? s : undefined;
      },
      read: async () => {
        appCliCalls++;
        return {
          kind: 'available',
          snapshot: {
            version: 1,
            scope: store.scope('agy-app:/isolated/app', appIdentity),
            label: 'Agy App',
            observedAt: iso(t1),
            completeness: 'complete',
            windows: [percentWindow(19, t1)],
          },
        };
      },
    });
    const service = new PierService(
      [
        { source: '/isolated/cli', label: 'Agy CLI', adapter: cliAdapter },
        { source: '/isolated/app', label: 'Agy App', adapter: appAdapter },
      ],
      () => true,
    );
    const quota = new DeviceQuotaService({
      deviceId: 'dev-1',
      service,
      store,
      providers: emptyProviders,
      clock: () => t1,
    });
    return { service, quota };
  };

  let store = new QuotaStore(dir);
  try {
    // Process 1: establish shared account A pool with 83% snapshot.
    const p1 = buildInstance(store);
    const [cliB, appB] = p1.service.quotaBindings();
    const cliOwner = { kind: 'runtime' as const, agent: 'agy' };
    const appOwner = { kind: 'runtime' as const, agent: 'agy-app' };
    const refreshed = await p1.quota.read(cliB.sourceBindingId, cliOwner, { mode: 'refresh' });
    assert.equal(refreshed.current.kind, 'available');

    // App logs out -> durably transitions to detached in SQLite.
    appIdentity = undefined;
    const appAfterLogout = await p1.quota.read(appB.sourceBindingId, appOwner, { mode: 'cached' });
    assert.deepEqual(appAfterLogout.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(store.isDetached('agy-app:/isolated/app'), true);
    store.close();

    // Process 2 (fresh restart with zero in-memory state): app still has no identity.
    store = new QuotaStore(dir);
    assert.equal(store.isDetached('agy-app:/isolated/app'), true);
    const p2 = buildInstance(store);
    const restartedCached = await p2.quota.read(appB.sourceBindingId, appOwner, { mode: 'cached' });
    assert.deepEqual(restartedCached.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(restartedCached.lastSnapshot, undefined, 'stale A snapshot purged on detach');

    // Unauthenticated refresh on detached source is blocked BEFORE calling external CLI.
    const blockedRefresh = await p2.quota.read(appB.sourceBindingId, appOwner, { mode: 'refresh' });
    assert.deepEqual(blockedRefresh.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(appCliCalls, 0, 'detached source never invokes external CLI without identity');

    // CLI's account A pool remains intact at 83%.
    const cliIntact = await p2.quota.read(cliB.sourceBindingId, cliOwner, { mode: 'cached' });
    assert.equal(cliIntact.current.kind, 'available');

    // App signs into new account B -> transitions detached -> verified with brand new scope and zero inherited snapshots.
    appIdentity = 'antigravity:unified:bob@example.com';
    const bobCached = await p2.quota.read(appB.sourceBindingId, appOwner, { mode: 'cached' });
    assert.equal(store.isDetached('agy-app:/isolated/app'), false);
    assert.notEqual(bobCached.target.quotaScopeId, refreshed.target.quotaScopeId);
    assert.deepEqual(bobCached.current, { kind: 'unavailable', reason: 'not-observed' });
    assert.equal(bobCached.lastSnapshot, undefined);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const codexSource = 'codex:/isolated/codex';
const codexOwner = { kind: 'runtime' as const, agent: 'codex' };

function quotaDevice(store: QuotaStore, bindings: Binding[], clock = () => t1) {
  const service = new PierService(bindings, () => true);
  const quota = new DeviceQuotaService({
    deviceId: 'dev-1',
    service,
    store,
    providers: emptyProviders,
    clock,
  });
  return { quota, sources: service.quotaBindings().map((binding) => binding.sourceBindingId) };
}

function codexRuntime(broker: QuotaStore, readAccount: () => string | undefined): Binding {
  let accountId: string | undefined;
  const adapter = makeAdapter({
    agent: 'codex',
    label: 'Codex',
    scope: () => (accountId ? broker.peekVerifiedScope(codexSource, accountId) : undefined),
    read: async () => {
      accountId = readAccount();
      if (!accountId) return { kind: 'unavailable', reason: 'auth-required' };
      return {
        kind: 'available',
        snapshot: {
          version: 1,
          scope: broker.scope(codexSource, accountId),
          label: 'Codex',
          observedAt: iso(t1),
          completeness: 'complete',
          windows: [percentWindow(75, t1)],
        },
      };
    },
  });
  return {
    source: '/isolated/codex',
    label: 'Codex',
    adapter: { ...adapter, quotaCapabilities: { passive: true, active: 'supported' } },
  };
}

test('detached Codex row from a pre-probe database recovers only on active refresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-detached-migration-'));
  const db = new DatabaseSync(join(dir, 'provider-quota.sqlite'));
  db.exec(`CREATE TABLE quota_scopes (source TEXT PRIMARY KEY, scope TEXT NOT NULL,
    identity_digest TEXT, identity_state TEXT NOT NULL DEFAULT 'legacy')`);
  const oldScope = { quotaScopeId: 'detached-id', accountGeneration: 'detached-gen' };
  db.prepare("INSERT INTO quota_scopes(source,scope,identity_state) VALUES(?,?,'detached')").run(
    codexSource,
    JSON.stringify(oldScope),
  );
  const store = new QuotaStore(dir);
  try {
    let calls = 0;
    const runtime = codexRuntime(store, () => {
      calls++;
      return 'account-A';
    });
    const {
      quota,
      sources: [sourceBindingId],
    } = quotaDevice(store, [runtime]);
    const cached = await quota.read(sourceBindingId, codexOwner, { mode: 'cached' });
    assert.deepEqual(cached.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(cached.lastSnapshot, undefined);
    assert.equal(calls, 0);
    assert.equal(store.isBindingDetached(sourceBindingId, codexOwner), true);
    assert.equal(store.detachedProbeSeq(sourceBindingId, codexOwner), 0);

    const { quotaScopeId, accountGeneration } = cached.target;
    const refreshed = await quota.read(sourceBindingId, codexOwner, {
      mode: 'refresh',
      expectedScope: { quotaScopeId, accountGeneration },
    });
    assert.equal(calls, 1);
    assert.equal(refreshed.current.kind, 'available');
    assert.notEqual(refreshed.target.accountGeneration, oldScope.accountGeneration);
    assert.deepEqual(store.read(quotaRecordKey(sourceBindingId, codexOwner)), refreshed);
    const row = db
      .prepare('SELECT identity_state, detach_probe_seq FROM quota_scopes WHERE source=?')
      .get(codexSource);
    assert.equal(row?.identity_state, 'verified');
    assert.equal(row.detach_probe_seq, 0);
  } finally {
    store.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('detached Codex auth-required refresh is fenced without a view and respects the 60s cooldown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-detached-logout-'));
  const store = new QuotaStore(dir);
  try {
    store.scope(codexSource, 'account-A');
    store.scope(codexSource, undefined);
    let now = t1;
    let calls = 0;
    const runtime = codexRuntime(store, () => {
      calls++;
      return undefined;
    });
    const {
      quota,
      sources: [sourceBindingId],
    } = quotaDevice(store, [runtime], () => now);
    const refresh = () => quota.read(sourceBindingId, codexOwner, { mode: 'refresh' });
    const blocked = await refresh();
    assert.equal(calls, 1);
    assert.deepEqual(blocked.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(blocked.lastSnapshot, undefined);
    assert.equal(store.isDetached(codexSource), true);
    assert.equal(store.read(quotaRecordKey(sourceBindingId, codexOwner)), undefined);
    now += 59_999;
    const cooling = await refresh();
    assert.equal(calls, 1);
    assert.deepEqual(cooling.current, blocked.current);
    assert.equal(cooling.nextRefreshAt, iso(t1 + 60_000));
    now++;
    assert.deepEqual((await refresh()).current, blocked.current);
    assert.equal(calls, 2);
    assert.equal(store.read(quotaRecordKey(sourceBindingId, codexOwner)), undefined);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('separate SQLite connections distinguish a fresh Agy logout probe from detached Codex recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-broker-detached-'));
  const store = new QuotaStore(dir);
  const broker = new QuotaStore(dir);
  try {
    const agySource = 'agy:/isolated/cli';
    const agyOwner = { kind: 'runtime' as const, agent: 'agy' };
    for (const source of [agySource, codexSource]) {
      broker.scope(source, 'account-A');
      broker.scope(source, undefined);
    }
    let cliCalls = 0;
    const agy = makeAdapter({
      agent: 'agy',
      label: 'Agy CLI',
      scope: () => {
        broker.scope(agySource, undefined);
        return undefined;
      },
      read: async () => {
        cliCalls++;
        return { kind: 'unavailable', reason: 'auth-required' };
      },
    });
    const {
      quota,
      sources: [agyId, codexId],
    } = quotaDevice(store, [
      { source: '/isolated/cli', label: 'Agy CLI', adapter: agy },
      codexRuntime(broker, () => 'account-B'),
    ]);
    assert.equal(store.detachedProbeSeq(agyId, agyOwner), 1);
    const blocked = await quota.read(agyId, agyOwner, { mode: 'refresh' });
    assert.deepEqual(blocked.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.ok((store.detachedProbeSeq(agyId, agyOwner) ?? 0) > 1);
    assert.equal(cliCalls, 0);
    assert.equal(store.nextAllowed(quotaFlightKey(blocked.target)), undefined);

    assert.equal(store.detachedProbeSeq(codexId, codexOwner), 1);
    const recovered = await quota.read(codexId, codexOwner, { mode: 'refresh' });
    assert.equal(recovered.current.kind, 'available');
    assert.equal(store.detachedProbeSeq(codexId, codexOwner), undefined);
    assert.deepEqual(broker.read(quotaRecordKey(codexId, codexOwner)), recovered);
    broker.scope(codexSource, undefined);
    assert.equal(store.detachedProbeSeq(codexId, codexOwner), 1, 'verification resets the counter');
  } finally {
    broker.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a legacy broker four-column UPSERT still blocks logged-out Agy before CLI and cooldown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-legacy-broker-'));
  const broker = new DatabaseSync(join(dir, 'provider-quota.sqlite'));
  broker.exec(`PRAGMA recursive_triggers = ON;
    CREATE TABLE quota_scopes (source TEXT PRIMARY KEY, scope TEXT NOT NULL,
      identity_digest TEXT, identity_state TEXT NOT NULL DEFAULT 'legacy')`);
  const upsert =
    broker.prepare(`INSERT INTO quota_scopes(source,scope,identity_digest,identity_state)
    VALUES(?,?,?,?) ON CONFLICT(source) DO UPDATE SET scope=excluded.scope,
    identity_digest=excluded.identity_digest,identity_state=excluded.identity_state`);
  const source = 'agy:/isolated/cli';
  const detached = JSON.stringify({ quotaScopeId: 'old', accountGeneration: 'logged-out' });
  const probe = () => upsert.run(source, detached, null, 'detached');
  probe();
  const store = new QuotaStore(dir);
  try {
    let cliCalls = 0;
    const adapter = makeAdapter({
      agent: 'agy',
      label: 'Agy CLI',
      scope: () => {
        probe();
        return undefined;
      },
      read: async () => {
        cliCalls++;
        return { kind: 'unavailable', reason: 'auth-required' };
      },
    });
    const {
      quota,
      sources: [id],
    } = quotaDevice(store, [{ source: '/isolated/cli', adapter }]);
    const owner = { kind: 'runtime' as const, agent: 'agy' };
    assert.equal(store.detachedProbeSeq(id, owner), 0);
    const blocked = await quota.read(id, owner, { mode: 'refresh' });
    assert.equal(cliCalls, 0);
    assert.deepEqual(blocked.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(store.nextAllowed(quotaFlightKey(blocked.target)), undefined);

    const seq = store.detachedProbeSeq(id, owner);
    assert.ok(seq && seq > 0);
    probe();
    assert.equal(store.detachedProbeSeq(id, owner), seq + 1);
    probe();
    assert.equal(store.detachedProbeSeq(id, owner), seq + 2);
    const verified = JSON.stringify({ quotaScopeId: 'new', accountGeneration: 'logged-in' });
    upsert.run(
      source,
      verified,
      createHash('sha256').update('account-B').digest('hex'),
      'verified',
    );
    const counter = broker.prepare('SELECT detach_probe_seq FROM quota_scopes WHERE source=?');
    assert.equal(counter.get(source)?.detach_probe_seq, 0);
    assert.equal(store.isBindingDetached(id, owner), false);
    upsert.run('agy:/isolated/other', detached, null, 'detached');
    assert.equal(counter.get('agy:/isolated/other')?.detach_probe_seq, 1);
  } finally {
    store.close();
    broker.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('peekVerifiedScope never restores a stale identity even when a sibling retains its generation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-peek-'));
  const store = new QuotaStore(dir);
  const broker = new QuotaStore(dir);
  const db = new DatabaseSync(join(dir, 'provider-quota.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT * FROM quota_scopes ORDER BY source');
    const check = (account: string | undefined, expected: LocalQuotaScope | undefined) => {
      const before = rows.all();
      assert.deepEqual(broker.peekVerifiedScope(codexSource, account), expected);
      assert.deepEqual(rows.all(), before);
    };
    check('account-A', undefined);
    const legacy = store.scope(codexSource);
    check(undefined, legacy);
    check('account-A', undefined);
    const a = store.scope(codexSource, 'account-A');
    check('account-A', a);
    check('account-B', undefined);
    const sibling = 'codex:/isolated/other';
    assert.deepEqual(store.scope(sibling, 'account-A'), a);
    store.scope(codexSource, undefined);
    check('account-A', undefined);
    check(undefined, undefined);
    const b = store.scope(codexSource, 'account-B');
    check('account-A', undefined);
    check('account-B', b);
    check(undefined, b);
    assert.deepEqual(broker.peekVerifiedScope(sibling, 'account-A'), a);
  } finally {
    db.close();
    broker.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-2 & P1-5: legacy migration preserves attempts/outcomes, prefers fresher snapshot.observedAt over newer failed fetchedAt, and projects unverified failed as scope-unverified', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-shared-quota-p12-p15-'));
  // Seed a pre-migration DB schema WITHOUT the identity_state column to verify ALTER TABLE upgrade.
  const rawDb = new DatabaseSync(join(dir, 'provider-quota.sqlite'));
  const oldCliScope = { quotaScopeId: 'legacy-cli-id', accountGeneration: 'legacy-cli-gen' };
  const oldAppScope = { quotaScopeId: 'legacy-app-id', accountGeneration: 'legacy-app-gen' };
  rawDb.exec(`CREATE TABLE quota_scopes (source TEXT PRIMARY KEY, scope TEXT NOT NULL, identity_digest TEXT);
    CREATE TABLE quota_views (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE quota_attempts (key TEXT PRIMARY KEY, attempted_at TEXT NOT NULL, allowed_at TEXT NOT NULL);
    CREATE TABLE quota_provenance (session_id TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE quota_active_outcomes (scope_key TEXT PRIMARY KEY, failed INTEGER NOT NULL CHECK(failed IN (0,1)));`);

  const tmpSvc = new PierService(
    [
      {
        source: '/isolated/cli',
        label: 'Agy CLI',
        adapter: makeAdapter({
          agent: 'agy',
          label: 'Agy CLI',
          scope: () => oldCliScope,
          read: async () => ({ kind: 'unavailable', reason: 'not-observed' }),
        }),
      },
      {
        source: '/isolated/app',
        label: 'Agy App',
        adapter: makeAdapter({
          agent: 'agy-app',
          label: 'Agy App',
          scope: () => oldAppScope,
          read: async () => ({ kind: 'unavailable', reason: 'not-observed' }),
        }),
      },
    ],
    () => true,
  );
  const [cliB, appB] = tmpSvc.quotaBindings();
  const cliTarget = {
    deviceId: 'dev-1',
    sourceBindingId: cliB.sourceBindingId,
    owner: { kind: 'runtime' as const, agent: 'agy' },
    ...oldCliScope,
  };
  const appTarget = {
    deviceId: 'dev-1',
    sourceBindingId: appB.sourceBindingId,
    owner: { kind: 'runtime' as const, agent: 'agy-app' },
    ...oldAppScope,
  };
  const cliCooldownAllowed = iso(t1 + 45_000);
  rawDb
    .prepare('INSERT INTO quota_scopes(source,scope,identity_digest) VALUES(?,?,NULL)')
    .run('agy:/isolated/cli', JSON.stringify(oldCliScope));
  rawDb
    .prepare('INSERT INTO quota_scopes(source,scope,identity_digest) VALUES(?,?,NULL)')
    .run('agy-app:/isolated/app', JSON.stringify(oldAppScope));
  // CLI has fresher available snapshot (observedAt=t1, 83%) + active cooldown + active_outcome=0.
  rawDb.prepare('INSERT INTO quota_views(key,value) VALUES(?,?)').run(
    quotaRecordKey(cliB.sourceBindingId, cliTarget.owner),
    JSON.stringify({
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
      lastSnapshot: {
        version: 1,
        target: cliTarget,
        label: 'Agy CLI',
        observedAt: iso(t1),
        completeness: 'complete',
        windows: [percentWindow(83, t1)],
      },
      freshness: 'fresh',
      connectivity: 'online',
      fetchedAt: iso(t1),
    }),
  );
  rawDb
    .prepare('INSERT INTO quota_attempts(key,attempted_at,allowed_at) VALUES(?,?,?)')
    .run(quotaFlightKey(cliTarget), iso(t1), cliCooldownAllowed);
  rawDb
    .prepare('INSERT INTO quota_active_outcomes(scope_key,failed) VALUES(?,?)')
    .run(quotaFlightKey(cliTarget), 1);

  // App has a NEWER failed fetchedAt (t1+5000) but an OLDER lastSnapshot (observedAt=t0, 89%).
  rawDb.prepare('INSERT INTO quota_views(key,value) VALUES(?,?)').run(
    quotaRecordKey(appB.sourceBindingId, appTarget.owner),
    JSON.stringify({
      target: appTarget,
      capabilities: { passive: false, active: 'supported' },
      current: { kind: 'failed', code: 'upstream-error' },
      lastSnapshot: {
        version: 1,
        target: appTarget,
        label: 'Agy App',
        observedAt: iso(t0),
        completeness: 'complete',
        windows: [percentWindow(89, t0)],
      },
      freshness: 'stale',
      connectivity: 'online',
      fetchedAt: iso(t1 + 5_000),
    }),
  );
  rawDb.close();

  const store = new QuotaStore(dir);
  try {
    const id = 'antigravity:unified:alice@example.com';
    // App upgrades first, CLI migrates second onto App's legacy scope.
    const appScope = store.scope('agy-app:/isolated/app', id);
    const cliScope = store.scope('agy:/isolated/cli', id);
    assert.deepEqual(cliScope, appScope);

    // Migrated cooldown & active outcome survive on the new flight key.
    const migratedCliTarget = { ...cliTarget, ...cliScope };
    assert.equal(store.nextAllowed(quotaFlightKey(migratedCliTarget)), cliCooldownAllowed);
    assert.equal(store.activeFailure(quotaFlightKey(migratedCliTarget)), true);

    let appLive: LocalQuotaScope | undefined = appScope;
    const svc = new PierService(
      [
        {
          source: '/isolated/cli',
          label: 'Agy CLI',
          adapter: makeAdapter({
            agent: 'agy',
            label: 'Agy CLI',
            scope: () => cliScope,
            read: async () => ({ kind: 'unavailable', reason: 'not-observed' }),
          }),
        },
        {
          source: '/isolated/app',
          label: 'Agy App',
          adapter: makeAdapter({
            agent: 'agy-app',
            label: 'Agy App',
            scope: () => appLive,
            read: async () => ({ kind: 'unavailable', reason: 'not-observed' }),
          }),
        },
      ],
      () => true,
    );
    const quota = new DeviceQuotaService({
      deviceId: 'dev-1',
      service: svc,
      store,
      providers: emptyProviders,
      clock: () => t1 + 5_000,
    });

    // Both resolve the fresher available 83% snapshot (observedAt=t1), NOT the older 89% failed view.
    const appView = await quota.read(appB.sourceBindingId, appTarget.owner, { mode: 'cached' });
    assert.equal(appView.current.kind, 'available');
    if (appView.current.kind === 'available') {
      assert.equal(
        appView.current.snapshot.windows[0]!.metric.kind === 'percent' &&
          appView.current.snapshot.windows[0]!.metric.remainingPercent,
        83,
      );
    }
    assert.equal(appView.nextRefreshAt, cliCooldownAllowed);

    // P1-5: When app loses live verification while holding a historical `failed` view, cached()
    // must project `scope-unverified` (never leak stale `failed` into shared-pool grouping).
    appLive = undefined;
    const unverifiedFailed = await quota.read(appB.sourceBindingId, appTarget.owner, {
      mode: 'cached',
    });
    assert.deepEqual(unverifiedFailed.current, { kind: 'unavailable', reason: 'scope-unverified' });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('QuotaFederation.syncSharedMirrorSiblings aborts stale sibling write when sibling switches scope during async authorization', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-mirror-race-'));
  const mirror = new MirrorQuotaStore(dir);
  const oldScope = { quotaScopeId: 'pool-old', accountGeneration: 'gen-old' };
  const newScope = { quotaScopeId: 'pool-new', accountGeneration: 'gen-new' };
  const cliTarget = {
    deviceId: 'node-a',
    sourceBindingId: 'agy.aaaaaaaaaaaaaaaaaaaaaaaa',
    owner: { kind: 'runtime' as const, agent: 'agy' },
    ...oldScope,
  };
  const appOldTarget = {
    deviceId: 'node-a',
    sourceBindingId: 'agy-app.bbbbbbbbbbbbbbbbbbbbbbbb',
    owner: { kind: 'runtime' as const, agent: 'agy-app' },
    ...oldScope,
  };
  const appNewTarget = {
    deviceId: 'node-a',
    sourceBindingId: 'agy-app.bbbbbbbbbbbbbbbbbbbbbbbb',
    owner: { kind: 'runtime' as const, agent: 'agy-app' },
    ...newScope,
  };
  const makeView = (
    target: typeof cliTarget | typeof appOldTarget | typeof appNewTarget,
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

  try {
    await mirror.write(makeView(cliTarget, 'Agy CLI', 80, t0));
    await mirror.write(makeView(appOldTarget, 'Agy App', 80, t0));

    let switched = false;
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
      authorizeResource: async (
        _req: unknown,
        action: string,
        resource: { id: string; scopeKey?: string },
      ) => {
        // Simulate concurrent account switch of sibling while async write authorization is in flight.
        if (action === 'write' && resource.scopeKey === appOldTarget.sourceBindingId && !switched) {
          switched = true;
          await mirror.write(makeView(appNewTarget, 'Agy App', 55, t1 + 1_000));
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
            ? makeView(cliTarget, 'Agy CLI', 80, t0)
            : makeView(cliTarget, 'Agy CLI', 72, t1),
        ],
      }),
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
    assert.equal(switched, true);
    const finalViews = await mirror.readDevice('node-a');
    const finalApp = finalViews.find(
      (v) => v.target.sourceBindingId === appNewTarget.sourceBindingId,
    );
    assert.equal(
      finalApp?.target.quotaScopeId,
      newScope.quotaScopeId,
      'stale sibling sync never overwrites concurrently switched new scope',
    );
    assert.equal(
      finalApp?.current.kind === 'available' &&
        finalApp.current.snapshot.windows[0]!.metric.kind === 'percent' &&
        finalApp.current.snapshot.windows[0]!.metric.remainingPercent,
      55,
    );
  } finally {
    mirror.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-3: mid-refresh logout or account switch with failed CLI response never writes stale target and returns scope-unverified', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-refresh-mid-logout-fail-'));
  const store = new QuotaStore(dir);
  let now = t1;
  let identity: string | undefined = 'antigravity:unified:alice@example.com';
  let mode: 'ok' | 'logout-then-fail' | 'switch-then-fail' = 'ok';

  const service = new PierService(
    [
      {
        source: '/isolated/cli',
        label: 'Agy CLI',
        adapter: makeAdapter({
          agent: 'agy',
          label: 'Agy CLI',
          scope: () => {
            const s = store.scope('agy:/isolated/cli', identity);
            return identity ? s : undefined;
          },
          read: async () => {
            if (mode === 'logout-then-fail') {
              identity = undefined;
              store.scope('agy:/isolated/cli', undefined);
              return { kind: 'failed', code: 'upstream-error' };
            }
            if (mode === 'switch-then-fail') {
              identity = 'antigravity:unified:bob@example.com';
              store.scope('agy:/isolated/cli', identity);
              return { kind: 'failed', code: 'upstream-error' };
            }
            return {
              kind: 'available',
              snapshot: {
                version: 1,
                scope: store.scope('agy:/isolated/cli', identity),
                label: 'Agy CLI',
                observedAt: iso(now),
                completeness: 'complete',
                windows: [percentWindow(81, now)],
              },
            };
          },
        }),
      },
    ],
    () => true,
  );
  const [binding] = service.quotaBindings();
  const owner = { kind: 'runtime' as const, agent: 'agy' };
  const quota = new DeviceQuotaService({
    deviceId: 'dev-1',
    service,
    store,
    providers: emptyProviders,
    clock: () => now,
  });

  try {
    // Establish initial healthy 81% view for Alice.
    const initialView = await quota.read(binding.sourceBindingId, owner, { mode: 'refresh' });
    assert.equal(initialView.current.kind, 'available');
    const aliceFlightKey = quotaFlightKey(initialView.target);
    assert.equal(store.activeFailure(aliceFlightKey), false);

    // Mid-refresh logout + CLI failure -> returns scope-unverified and does NOT write failed onto Alice's target.
    now += 61_000;
    mode = 'logout-then-fail';
    const afterLogoutFail = await quota.read(binding.sourceBindingId, owner, { mode: 'refresh' });
    assert.deepEqual(afterLogoutFail.current, { kind: 'unavailable', reason: 'scope-unverified' });
    assert.equal(store.read(quotaRecordKey(binding.sourceBindingId, owner)), undefined);
    assert.equal(store.activeFailure(aliceFlightKey), false);

    // Re-login Alice -> establish healthy view -> mid-refresh switch to Bob + CLI failure.
    now += 61_000;
    identity = 'antigravity:unified:alice@example.com';
    mode = 'ok';
    const aliceAgain = await quota.read(binding.sourceBindingId, owner, { mode: 'refresh' });
    assert.equal(aliceAgain.current.kind, 'available');

    now += 61_000;
    mode = 'switch-then-fail';
    const afterSwitchFail = await quota.read(binding.sourceBindingId, owner, { mode: 'refresh' });
    assert.deepEqual(afterSwitchFail.current, { kind: 'unavailable', reason: 'scope-unverified' });
    const storedAfterSwitch = store.read(quotaRecordKey(binding.sourceBindingId, owner));
    assert.equal(
      storedAfterSwitch?.current.kind,
      'available',
      'mid-refresh account switch failure never overwrites persisted view with failed state',
    );
    const bobCached = await quota.read(binding.sourceBindingId, owner, { mode: 'cached' });
    assert.deepEqual(bobCached.current, { kind: 'unavailable', reason: 'not-observed' });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-2: legacy migration migrates quota_attempts and quota_active_outcomes even when quota_views has no row', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-legacy-attempts-only-'));
  const store = new QuotaStore(dir);
  try {
    const legacyCliScope = store.scope('agy:/isolated/cli');
    const legacyAppScope = store.scope('agy-app:/isolated/app');
    const cliLegacyTarget = {
      deviceId: 'dev-1',
      sourceBindingId: 'agy.111111111111111111111111',
      owner: { kind: 'runtime' as const, agent: 'agy' },
      ...legacyCliScope,
    };
    const oldFlightKey = quotaFlightKey(cliLegacyTarget);
    // Reserve cooldown and mark an active failure WITHOUT writing any row into `quota_views`.
    assert.equal(store.reserve(oldFlightKey, t1, 60_000), true);
    const rawDb = new DatabaseSync(join(dir, 'provider-quota.sqlite'));
    try {
      rawDb
        .prepare('INSERT INTO quota_active_outcomes(scope_key,failed) VALUES(?,1)')
        .run(oldFlightKey);
    } finally {
      rawDb.close();
    }
    assert.equal(
      store.read(quotaRecordKey(cliLegacyTarget.sourceBindingId, cliLegacyTarget.owner)),
      undefined,
    );

    // App upgrades first, CLI migrates second onto App's scope without any quota_views row.
    const id = 'antigravity:unified:alice@example.com';
    const appUpgraded = store.scope('agy-app:/isolated/app', id);
    const cliUpgraded = store.scope('agy:/isolated/cli', id);
    assert.deepEqual(cliUpgraded, appUpgraded);

    const newFlightKey = quotaFlightKey({ ...cliLegacyTarget, ...cliUpgraded });
    const poolKey = JSON.stringify([
      'dev-1',
      'runtime-pool',
      cliUpgraded.quotaScopeId,
      cliUpgraded.accountGeneration,
    ]);
    assert.equal(store.nextAllowed(newFlightKey), iso(t1 + 60_000));
    assert.equal(store.nextAllowed(poolKey), iso(t1 + 60_000));
    assert.equal(store.activeFailure(newFlightKey), true);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
