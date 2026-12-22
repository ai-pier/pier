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
