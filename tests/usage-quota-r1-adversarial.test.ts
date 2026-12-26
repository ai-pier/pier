import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { PierError, type QuotaView } from '../packages/core/src/index.ts';
import type {
  PierPluginDeviceInfo,
  PierPluginServerHost,
  PluginRuntimeRoot,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { isProcessAlive } from '../apps/daemon/src/daemon-control.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { DeviceQuotaService } from '../apps/daemon/src/quota-service.ts';
import { QuotaStore as DaemonQuotaStore } from '../apps/daemon/src/quota-store.ts';
import {
  RuntimeBrokerClient,
  stopRuntimeBroker,
} from '../apps/daemon/src/runtime-broker-client.ts';
import { BrokerPeer } from '../apps/daemon/src/runtime-broker-peer.ts';
import { openOrLaunchBrokerSocket } from '../apps/daemon/src/runtime-broker-process.ts';
import {
  readRuntimeBrokerVersion,
  type BrokerAttachment,
  type BrokerRequest,
} from '../apps/daemon/src/runtime-broker-protocol.ts';
import { asEventStorage, asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import { ProjectKeyResolver } from '../plugins/usage/src/attribution.ts';
import { UsageFederationSync } from '../plugins/usage/src/federation.ts';
import type { UsageDeltaCallItem, UsageNodeDeltaResponse } from '../plugins/usage/src/model.ts';
import { parseAgyFileIncremental } from '../plugins/usage/src/parsers/agy.ts';
import { parseClaudeFileIncremental } from '../plugins/usage/src/parsers/claude.ts';
import { parseCodexFileIncremental } from '../plugins/usage/src/parsers/codex.ts';
import { streamLinesIncremental } from '../plugins/usage/src/parsers/stream-lines.ts';
import { QuotaFederation } from '../plugins/usage/src/quota-federation.ts';
import { PostgresQuotaStore } from '../plugins/usage/src/quota-store-postgres.ts';
import { QuotaStore, type QuotaMirrorStore } from '../plugins/usage/src/quota-store.ts';
import { scanRuntimeRootsIntoStore } from '../plugins/usage/src/scanner.ts';
import { PostgresUsageStore } from '../plugins/usage/src/store-postgres.ts';
import { UsageStore } from '../plugins/usage/src/store.ts';
import type { UsageStoreLike } from '../plugins/usage/src/store-types.ts';
import { makeDirectPluginDb } from './helpers/plugin-db.ts';

const brokerEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const SRC_A = 'claude.0123456789abcdef01234567';

function makeDeltaCall(seq: number, key: string, inputTokens = 100): UsageDeltaCallItem {
  return {
    syncSeq: seq,
    callKey: key,
    tsMs: Date.now() - 60_000 + seq * 100,
    runtime: 'claude',
    channelId: 'native',
    channelKind: 'direct',
    rawModel: 'claude-sonnet-4-5',
    canonicalModel: 'claude-sonnet-4-5',
    sessionId: `sess-${seq}`,
    parentSessionId: null,
    projectKey: 'proj-r1',
    inputTokens,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: null,
    reasoningTokens: null,
    totalTokens: inputTokens + 50,
    accuracy: 'exact',
    sourceKind: 'claude_jsonl',
  };
}

function makeQuotaView(params: {
  deviceId?: string;
  sourceBindingId?: string;
  scopeId?: string;
  generation?: string;
  observedAt?: string;
  fetchedAt?: string;
  usedPercent?: number;
  current?: QuotaView['current'];
  omitLastSnapshot?: boolean;
}): QuotaView {
  const deviceId = params.deviceId ?? 'node-r1';
  const sourceBindingId = params.sourceBindingId ?? SRC_A;
  const target = {
    deviceId,
    sourceBindingId,
    owner: { kind: 'runtime' as const, agent: 'claude' },
    quotaScopeId: params.scopeId ?? 'scope-A',
    accountGeneration: params.generation ?? 'gen-1',
  };
  const used = params.usedPercent ?? 25;
  const observedAt = params.observedAt ?? '2026-12-26T10:00:00.000Z';
  const snapshot = {
    version: 1 as const,
    target,
    label: `Claude (${target.quotaScopeId})`,
    observedAt,
    completeness: 'complete' as const,
    windows: [
      {
        id: '5h',
        label: '5h',
        modelMatch: { kind: 'all' as const },
        metric: { kind: 'percent' as const, usedPercent: used, remainingPercent: 100 - used },
        observedAt,
        source: 'active' as const,
      },
    ],
  };
  const current = params.current ?? { kind: 'available' as const, snapshot };
  return {
    target,
    capabilities: { passive: true, active: 'supported' },
    current,
    ...(!params.omitLastSnapshot && current.kind === 'available' && { lastSnapshot: snapshot }),
    freshness: current.kind === 'available' ? 'fresh' : 'stale',
    connectivity: 'online',
    ...(params.fetchedAt && { fetchedAt: params.fetchedAt }),
  };
}

// ============================================================================
// B1: Cross-account quota leakage blocked when failed refresh encounters switched account
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`B1 [${backend}]: failed refresh never leaks switched account B to caller unauthorized for B`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-b1-${backend}-`));
    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store: QuotaMirrorStore =
      backend === 'sqlite'
        ? new QuotaStore(dir)
        : new PostgresQuotaStore(makeDirectPluginDb(pg!, 'public'));
    if (store instanceof PostgresQuotaStore) await store.init();
    t.after(async () => {
      await store.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const t1 = '2026-12-26T10:00:00.000Z';
    const t2 = '2026-12-26T10:05:00.000Z';
    let clockMs = Date.parse(t1);
    const device: PierPluginDeviceInfo = {
      id: 'node-b1',
      name: 'Node B1',
      role: 'node',
      local: false,
      online: true,
      ownerId: 'owner-1',
      capabilities: { pluginCall: true },
      plugins: [
        {
          id: 'usage',
          version: '1.0.0',
          methods: ['usage.quota.list', 'usage.quota.read', 'usage.quota.refresh'],
        },
      ],
    };

    const viewA = makeQuotaView({
      deviceId: device.id,
      scopeId: 'scope-A',
      generation: 'gen-1',
      observedAt: t1,
      fetchedAt: t1,
      usedPercent: 20,
    });
    const viewB = makeQuotaView({
      deviceId: device.id,
      scopeId: 'scope-B',
      generation: 'gen-2',
      observedAt: t2,
      fetchedAt: t2,
      usedPercent: 88,
    });
    await store.write(viewA);

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const host = {
      captureSubject: () => ({ id: 'user-a', role: 'user' }),
      getRequestPrincipal: () => ({ id: 'user-a', role: 'user' }),
      authorizeResource: async (_req: unknown, _action: string, resource: { id: string }) => {
        // User A is authorized for device and scope-A, NEVER for scope-B.
        if (resource.id.includes('scope-B')) return false;
        return true;
      },
      listDevices: async () => [device],
      callDevicePlugin: async (_dev: string, _plugin: string, method: string) => {
        if (method === 'usage.quota.read') {
          return { version: 1, deviceId: device.id, sources: [SRC_A], views: [viewA] };
        }
        if (method === 'usage.quota.refresh') {
          await refreshGate;
          throw new Error('upstream failure for A');
        }
        throw new Error(`unexpected ${method}`);
      },
      log() {},
    } as unknown as PierPluginServerHost;

    const federation = new QuotaFederation(host, store, () => clockMs);
    const pendingRefresh = federation.refresh(
      {},
      {
        version: 1,
        deviceId: device.id,
        sourceBindingId: SRC_A,
        owner: { kind: 'runtime', agent: 'claude' },
      },
    );
    await delay(20);

    // Account switches to B in the mirror while User A's refresh is in flight.
    clockMs = Date.parse(t2);
    await store.write(viewB);

    releaseRefresh();
    const returned = await pendingRefresh;

    // 1. Caller MUST NOT receive account B's target or snapshot.
    assert.equal(returned.target.quotaScopeId, 'scope-A');
    assert.equal(returned.current.kind, 'failed');
    assert.notEqual(returned.lastSnapshot?.target.quotaScopeId, 'scope-B');

    // 2. Mirror MUST still preserve account B intact.
    const stored = await store.readDevice(device.id);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.target.quotaScopeId, 'scope-B');
    assert.equal(stored[0]!.current.kind, 'available');
  });
}

// ============================================================================
// B2 + E1 + E2: Concurrent full syncs, generation fence, exact replace (100->200->40), syncing status
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`B2+E1+E2 [${backend}]: concurrent full syncs never wipe calls, exact replace lowers 200->40, and buildDeviceStatuses exposes syncing`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-b2-${backend}-`));
    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store: UsageStoreLike =
      backend === 'sqlite'
        ? new UsageStore(dir)
        : new PostgresUsageStore(makeDirectPluginDb(pg!, 'usage_b2'));
    if (store instanceof PostgresUsageStore) await store.init();
    t.after(async () => {
      await store.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const device: PierPluginDeviceInfo = {
      id: 'remote-b2',
      name: 'Remote B2',
      role: 'node',
      local: false,
      online: true,
      capabilities: { pluginCall: true },
      plugins: [{ id: 'usage', version: '1.0.0', methods: ['usage.delta'] }],
    };

    let epoch = 'epoch-1';
    let remoteCalls: UsageDeltaCallItem[] = [makeDeltaCall(1, 'call-x', 100)];
    let slowFirstFull = false;

    const host = {
      listDevices: async () => [device],
      callDevicePlugin: async (
        _dev: string,
        _plugin: string,
        _method: string,
        rawParams: { sinceCursor?: number; limit?: number },
      ): Promise<UsageNodeDeltaResponse> => {
        if (slowFirstFull) await delay(25);
        const since = rawParams.sinceCursor ?? 0;
        const limit = rawParams.limit ?? 100;
        const filtered = remoteCalls.filter((c) => c.syncSeq > since);
        const page = filtered.slice(0, limit);
        const hasMore = filtered.length > limit;
        const nextCursor = page.length > 0 ? page[page.length - 1]!.syncSeq : since;
        return {
          protocolVersion: 1,
          deviceId: device.id,
          deviceName: device.name,
          epoch,
          calls: page,
          nextCursor,
          latestCursor: remoteCalls[remoteCalls.length - 1]?.syncSeq ?? 0,
          hasMore,
          coverage: {
            runtimesScanned: ['claude'],
            filesTracked: 1,
            lastScanAt: new Date().toISOString(),
          },
        };
      },
      log() {},
    } as unknown as PierPluginServerHost;

    const sync = new UsageFederationSync(host, store, {
      disableStartupScan: true,
      remoteSyncIntervalMs: 0,
      deltaPageLimit: 100,
    });
    t.after(() => sync.close());

    // E1: 100 -> incremental 200 -> epoch-2 authoritative correction to 40.
    await sync.syncSingleDevice(device);
    assert.equal((await store.querySummary({ range: 'all' })).totals.inputTokens, 100);

    remoteCalls = [makeDeltaCall(2, 'call-x', 200)];
    await sync.syncSingleDevice(device);
    assert.equal((await store.querySummary({ range: 'all' })).totals.inputTokens, 200);

    epoch = 'epoch-2';
    remoteCalls = [makeDeltaCall(1, 'call-x', 40)];
    await sync.syncSingleDevice(device);
    const afterExact = await store.querySummary({ range: 'all' });
    assert.equal(afterExact.totals.callCount, 1);
    assert.equal(
      afterExact.totals.inputTokens,
      40,
      'E1: epoch reconcile must replace 200 with authoritative 40 instead of keeping MAX(200, 40)',
    );

    // B2: 3 concurrent full=true syncs must strictly serialize and preserve all valid calls (never 1->0).
    slowFirstFull = true;
    const [r1, r2, r3] = await Promise.all([
      sync.syncSingleDevice(device, { full: true }),
      sync.syncSingleDevice(device, { full: true }),
      sync.syncSingleDevice(device, { full: true }),
    ]);
    assert.equal(r1.status, 'synced');
    assert.equal(r2.status, 'synced');
    assert.equal(r3.status, 'synced');
    assert.equal((await store.querySummary({ range: 'all' })).totals.callCount, 1);
    assert.equal((await store.querySummary({ range: 'all' })).totals.inputTokens, 40);

    // B2 DB-level generation fence: stale generation G1 cannot overwrite or prune newer generation G2.
    const g1 = await store.allocateReconcileGeneration!();
    const g2 = await store.allocateReconcileGeneration!();
    const baseState = (await store.getDeviceSyncState(device.id))!;
    assert.equal(
      await store.beginDeviceEpochReconcile!(device.id, g2, {
        ...baseState,
        pendingEpoch: 'epoch-3',
        pendingCursor: 0,
        reconcileGeneration: g2,
        status: 'syncing',
      }),
      true,
    );
    assert.equal(
      await store.beginDeviceEpochReconcile!(device.id, g1, {
        ...baseState,
        pendingEpoch: 'epoch-stale',
        pendingCursor: 0,
        reconcileGeneration: g1,
        status: 'syncing',
      }),
      false,
      'stale generation G1 must be rejected by DB fence once G2 is active',
    );
    const staleCommit = await store.commitDeviceEpochReconcile!(device.id, g1, {
      ...baseState,
      nodeEpoch: 'epoch-stale',
      status: 'synced',
    });
    assert.equal(staleCommit.committed, false);
    assert.equal(staleCommit.removed, 0);
    assert.equal((await store.querySummary({ range: 'all' })).totals.callCount, 1);

    // E2: buildDeviceStatuses must report 'syncing' (not 'synced') while persisted status='syncing'
    // even when historical lastSuccessAt exists, and also for initial >50-page incomplete syncs.
    const statusesDuringReconcile = await sync.buildDeviceStatuses();
    assert.equal(statusesDuringReconcile.devicesById.get(device.id)?.syncStatus, 'syncing');

    // Initial >50-page sync on brand-new device stays 'syncing' after 50-page round budget.
    const freshDevice: PierPluginDeviceInfo = {
      ...device,
      id: 'remote-initial-52',
      name: 'Initial 52',
    };
    const host52 = {
      listDevices: async () => [freshDevice],
      callDevicePlugin: async (
        _dev: string,
        _plugin: string,
        _method: string,
        rawParams: { sinceCursor?: number; limit?: number },
      ): Promise<UsageNodeDeltaResponse> => {
        const since = rawParams.sinceCursor ?? 0;
        const limit = rawParams.limit ?? 1;
        const all = Array.from({ length: 52 }, (_, i) => makeDeltaCall(i + 1, `init-${i + 1}`, 10));
        const filtered = all.filter((c) => c.syncSeq > since);
        const page = filtered.slice(0, limit);
        return {
          protocolVersion: 1,
          deviceId: freshDevice.id,
          deviceName: freshDevice.name,
          epoch: 'epoch-init',
          calls: page,
          nextCursor: page.length > 0 ? page[page.length - 1]!.syncSeq : since,
          latestCursor: 52,
          hasMore: filtered.length > limit,
          coverage: {
            runtimesScanned: ['claude'],
            filesTracked: 1,
            lastScanAt: new Date().toISOString(),
          },
        };
      },
      log() {},
    } as unknown as PierPluginServerHost;
    const sync52 = new UsageFederationSync(host52, store, {
      disableStartupScan: true,
      remoteSyncIntervalMs: 0,
      deltaPageLimit: 1,
    });
    t.after(() => sync52.close());
    const initRound1 = await sync52.syncSingleDevice(freshDevice);
    assert.equal(initRound1.status, 'syncing', 'E2: initial >50-page sync must stay syncing');
    assert.equal(
      (await sync52.buildDeviceStatuses()).devicesById.get(freshDevice.id)?.syncStatus,
      'syncing',
    );
    const initRound2 = await sync52.syncSingleDevice(freshDevice);
    assert.equal(initRound2.status, 'synced');
    assert.equal(
      (await sync52.buildDeviceStatuses()).devicesById.get(freshDevice.id)?.syncStatus,
      'synced',
    );
  });
}

// ============================================================================
// B3: Corrupt JSONL (including non-marker garbage) during full rescan preserves valid history
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`B3 [${backend}]: corrupt JSONL (pure garbage without markers) during full rescan preserves valid calls & reports failedFiles`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-b3-${backend}-`));
    const codexRoot = join(dir, 'codex-home');
    const sessDir = join(codexRoot, 'sessions');
    await mkdir(sessDir, { recursive: true });
    const file = join(
      sessDir,
      'rollout-2026-12-26T00-00-00-11111111-1111-1111-1111-111111111111.jsonl',
    );

    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store: UsageStoreLike =
      backend === 'sqlite'
        ? new UsageStore(join(dir, 'state'))
        : new PostgresUsageStore(makeDirectPluginDb(pg!, 'usage_b3'));
    if (store instanceof PostgresUsageStore) await store.init();
    t.after(async () => {
      await store.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const roots: PluginRuntimeRoot[] = [
      {
        agent: 'codex',
        label: 'Codex',
        sourcePrefix: 'codex.b3',
        rootDir: codexRoot,
        identityNamespace: 'codex',
      },
    ];
    const resolver = new ProjectKeyResolver();
    const scanOnce = (full: boolean) =>
      scanRuntimeRootsIntoStore({
        store,
        roots,
        deviceId: 'local',
        providersById: new Map(),
        sessionProviderById: new Map(),
        projectResolver: resolver,
        full,
      });

    await writeFile(
      file,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: '11111111-1111-1111-1111-111111111111', cwd: '/tmp/b3' },
        }),
        JSON.stringify({
          type: 'token_usage_record',
          timestamp: new Date().toISOString(),
          payload: {
            id: 'tur-1',
            model: 'gpt-5',
            usage: { input_tokens: 300, output_tokens: 100 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    await scanOnce(false);
    assert.equal((await store.querySummary({ range: 'all' })).totals.callCount, 1);

    // Overwrite with pure non-JSON garbage (no markers at all) and run full=true rescan.
    await writeFile(file, 'CORRUPTED GARBAGE LINE WITHOUT MARKERS\n', 'utf8');
    const res = await scanOnce(true);
    assert.equal(res.failedFiles, 1);
    assert.equal(res.updatedFiles, 0);
    assert.equal((await store.querySummary({ range: 'all' })).totals.callCount, 1);
    assert.equal((await store.querySummary({ range: 'all' })).totals.inputTokens, 300);
  });
}

// ============================================================================
// B4 + E3 + B6: Account switch to not-observed, scope-unverified, same-ms tie-break, legacy v1 Node
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`B4+E3+B6 [${backend}]: account switch not-observed, scope-unverified, same-ms tie-break & legacy strict v1 Node compatibility`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-b4-${backend}-`));
    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store: QuotaMirrorStore =
      backend === 'sqlite'
        ? new QuotaStore(dir)
        : new PostgresQuotaStore(makeDirectPluginDb(pg!, 'public'));
    if (store instanceof PostgresQuotaStore) await store.init();
    t.after(async () => {
      await store.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const t1 = '2026-12-26T10:00:00.000Z';
    const t2 = '2026-12-26T10:01:00.000Z';
    const t3 = '2026-12-26T10:02:00.000Z';

    // B4-1: Account A available -> switch to Account B `not-observed` (no snapshot) MUST take effect.
    const accountA = makeQuotaView({
      deviceId: 'node-b4',
      scopeId: 'scope-A',
      generation: 'gen-1',
      observedAt: t1,
      fetchedAt: t1,
      usedPercent: 30,
    });
    await store.write(accountA);
    const accountBNotObserved = makeQuotaView({
      deviceId: 'node-b4',
      scopeId: 'scope-B',
      generation: 'gen-2',
      fetchedAt: t2,
      current: { kind: 'unavailable', reason: 'not-observed' },
      omitLastSnapshot: true,
    });
    await store.replaceDevice('node-b4', [accountBNotObserved]);
    let stored = await store.readDevice('node-b4');
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.target.quotaScopeId, 'scope-B');
    assert.deepEqual(stored[0]!.current, { kind: 'unavailable', reason: 'not-observed' });

    // B4-2: Same target available -> `scope-unverified` (logout) MUST take effect.
    const accountBAvailable = makeQuotaView({
      deviceId: 'node-b4',
      scopeId: 'scope-B',
      generation: 'gen-2',
      observedAt: t2,
      fetchedAt: t2,
      usedPercent: 45,
    });
    await store.write(accountBAvailable);
    const accountBUnverified = makeQuotaView({
      deviceId: 'node-b4',
      scopeId: 'scope-B',
      generation: 'gen-2',
      fetchedAt: t3,
      current: { kind: 'unavailable', reason: 'scope-unverified' },
      omitLastSnapshot: true,
    });
    await store.replaceDevice('node-b4', [accountBUnverified]);
    stored = await store.readDevice('node-b4');
    assert.deepEqual(stored[0]!.current, { kind: 'unavailable', reason: 'scope-unverified' });

    // E3: Same-millisecond `observedAt`: stale list (10%, gen-1) never overwrites 70% or gen-2.
    const sameMs70 = makeQuotaView({
      deviceId: 'node-e3',
      scopeId: 'scope-E3',
      generation: 'gen-2',
      observedAt: t2,
      fetchedAt: t2,
      usedPercent: 70,
    });
    await store.write(sameMs70);
    const sameMsStaleList10 = makeQuotaView({
      deviceId: 'node-e3',
      scopeId: 'scope-E3',
      generation: 'gen-2',
      observedAt: t2,
      fetchedAt: t2,
      usedPercent: 10,
    });
    await store.replaceDevice('node-e3', [sameMsStaleList10]);
    let storedE3 = await store.readDevice('node-e3');
    assert.equal(
      storedE3[0]!.current.kind === 'available' &&
        storedE3[0]!.current.snapshot.windows[0]!.metric.kind === 'percent'
        ? storedE3[0]!.current.snapshot.windows[0]!.metric.usedPercent
        : -1,
      70,
      'E3: same-ms stale list must not overwrite 70% with 10%',
    );

    const sameMsGen1 = makeQuotaView({
      deviceId: 'node-e3',
      scopeId: 'scope-E3',
      generation: 'gen-1',
      observedAt: t2,
      fetchedAt: t2,
      usedPercent: 10,
    });
    await store.replaceDevice('node-e3', [sameMsGen1]);
    storedE3 = await store.readDevice('node-e3');
    assert.equal(
      storedE3[0]!.target.accountGeneration,
      'gen-2',
      'E3: same-ms stale list must not regress gen-2 back to gen-1',
    );

    // B6: Legacy v1 Node using strict v1 validation (rejects unknown `timeoutMs`) vs v2 Node (`quotaRequestTimeout: true`).
    const assertLegacyStrictV1Keys = (
      params: Record<string, unknown>,
      allowed: readonly string[],
    ) => {
      for (const key of Object.keys(params)) {
        if (!allowed.includes(key)) {
          throw new PierError(
            'invalid_request',
            `Unrecognized key(s) in strict v1 object: ${key}`,
            400,
          );
        }
      }
      assert.equal(params.version, 1);
    };
    const legacyNode: PierPluginDeviceInfo = {
      id: 'legacy-v1-node',
      name: 'Legacy V1 Node',
      role: 'node',
      local: false,
      online: true,
      capabilities: { pluginCall: true }, // NO quotaRequestTimeout
      plugins: [
        {
          id: 'usage',
          version: '0.16.30',
          methods: ['usage.quota.list', 'usage.quota.read', 'usage.quota.refresh'],
        },
      ],
    };
    const modernNode: PierPluginDeviceInfo = {
      ...legacyNode,
      id: 'modern-v2-node',
      name: 'Modern V2 Node',
      capabilities: { pluginCall: true, quotaRequestTimeout: true },
    };
    const seenParams: Array<{ deviceId: string; method: string; params: Record<string, unknown> }> =
      [];
    const hostB6 = {
      captureSubject: () => ({ id: 'admin-1', role: 'admin' }),
      getRequestPrincipal: () => ({ id: 'admin-1', role: 'admin' }),
      authorizeResource: async () => true,
      listDevices: async () => [legacyNode, modernNode],
      callDevicePlugin: async (
        deviceId: string,
        _plugin: string,
        method: string,
        rawParams: Record<string, unknown>,
      ) => {
        seenParams.push({ deviceId, method, params: rawParams });
        if (deviceId === legacyNode.id) {
          if (method === 'usage.quota.list') assertLegacyStrictV1Keys(rawParams, ['version']);
          if (method === 'usage.quota.read') {
            assertLegacyStrictV1Keys(rawParams, ['version', 'sourceBindingId', 'owner']);
          }
          if (method === 'usage.quota.refresh') {
            assertLegacyStrictV1Keys(rawParams, [
              'version',
              'sourceBindingId',
              'owner',
              'expectedScope',
              'establishScope',
            ]);
          }
        }
        const v = makeQuotaView({ deviceId, observedAt: t1, usedPercent: 15 });
        return { version: 1, deviceId, sources: [SRC_A], views: [v] };
      },
      log() {},
    } as unknown as PierPluginServerHost;

    const fedB6 = new QuotaFederation(hostB6, store, () => Date.parse(t1));
    const listOut = await fedB6.list({});
    assert.equal(listOut.devices.length, 2);
    assert.equal(listOut.devices[0]!.status, 'ready');
    assert.equal(listOut.devices[1]!.status, 'ready');
    // Also exercise read & refresh with externally injected `timeoutMs: 123` against legacy strict v1 Node
    // to verify `timeoutMs` is stripped and both calls succeed with real available snapshots.
    const legacyReadOut = await fedB6.read({}, {
      version: 1,
      deviceId: legacyNode.id,
      sourceBindingId: SRC_A,
      owner: { kind: 'runtime', agent: 'claude' },
      timeoutMs: 123,
    } as Parameters<QuotaFederation['read']>[1]);
    assert.equal(legacyReadOut.current.kind, 'available');
    const legacyRefreshOut = await fedB6.refresh({}, {
      version: 1,
      deviceId: legacyNode.id,
      sourceBindingId: SRC_A,
      owner: { kind: 'runtime', agent: 'claude' },
      timeoutMs: 123,
    } as Parameters<QuotaFederation['refresh']>[1]);
    assert.equal(legacyRefreshOut.current.kind, 'available');
    for (const c of seenParams.filter((x) => x.deviceId === legacyNode.id)) {
      assert.equal(
        'timeoutMs' in c.params,
        false,
        `legacy v1 Node must never receive timeoutMs on ${c.method}`,
      );
    }
    const legacyCall = seenParams.find(
      (c) => c.deviceId === legacyNode.id && c.method === 'usage.quota.list',
    );
    const modernCall = seenParams.find(
      (c) => c.deviceId === modernNode.id && c.method === 'usage.quota.list',
    );
    assert.equal(
      'timeoutMs' in legacyCall!.params,
      false,
      'legacy v1 Node must NOT receive timeoutMs',
    );
    assert.equal(
      typeof modernCall!.params.timeoutMs,
      'number',
      'modern Node must receive timeoutMs',
    );
  });
}

// ============================================================================
// B5 + E4 + E5: Legacy Broker compat (no cancelCall), detach cleanup, BrokerPeer pending cleanup, quotaScope deadline
// ============================================================================
test('B5+E4: client never sends broker.cancel to legacy broker without cancelCall capability and keeps shared connection alive', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-b5-legacy-broker-'));
  const journal = new SendJournal(root);
  const events = new EventStore(root);
  const providers = new ProviderStore(root);
  const receivedMethods: string[] = [];

  const legacyServer = createServer((socket) => {
    new BrokerPeer(socket, async (msg) => {
      const req = msg as BrokerRequest;
      receivedMethods.push(req.method);
      if (req.method === 'broker.attach') {
        return {
          epoch: 'legacy-epoch',
          brokerVersion: readRuntimeBrokerVersion(),
          // Intentionally NO `capabilities: { cancelCall: true }`
          bindings: [
            {
              source: root,
              label: 'Legacy RT',
              identityNamespace: 'claude',
              adapter: {
                agent: 'claude',
                quotaCapabilities: { passive: true, active: 'supported' },
              },
              methods: ['list', 'readQuota'],
              mcpSources: [],
            },
          ],
          bindingMutations: [],
          activeOperations: [],
          settledOperations: [],
          replayEvents: [],
          pendingUpgrade: false,
          reloadRecommended: false,
        } satisfies BrokerAttachment;
      }
      if (req.method === 'broker.ack') return;
      if (req.method === 'broker.detach') return;
      if (req.method === 'broker.call') {
        if (req.call.method === 'readQuota') {
          await delay(120);
          return { value: { kind: 'unavailable', reason: 'not-observed' } };
        }
        if (req.call.method === 'list') {
          return { value: [] };
        }
      }
      // Legacy broker throws invalid_request on unknown methods (like broker.cancel)
      throw new PierError('invalid_request', 'unknown method', 400);
    });
  });

  await new Promise<void>((resolve) => legacyServer.listen(0, '127.0.0.1', resolve));
  const port = (legacyServer.address() as AddressInfo).port;
  const socket = createConnection({ host: '127.0.0.1', port });
  await new Promise<void>((resolve) => socket.once('connect', resolve));

  const client = new RuntimeBrokerClient(socket, {
    stateDir: root,
    journal: asJournalStorage(journal),
    events: asEventStorage(events),
    providers,
    servers: () => ({}),
  });

  t.after(async () => {
    await client.detachForShutdown().catch(() => undefined);
    legacyServer.close();
    journal.close();
    events.close();
    await rm(root, { recursive: true, force: true });
  });

  await client.attach();
  const adapter = client.bindings[0]!.adapter;

  // Abort an in-flight readQuota against legacy broker.
  const ac = new AbortController();
  const pending = adapter.readQuota!({ mode: 'refresh', signal: ac.signal });
  await delay(20);
  ac.abort(new Error('client_cancelled'));
  await assert.rejects(() => pending, /client_cancelled/);

  // Wait past the slow readQuota reply to ensure late reply is safely ignored and connection stays healthy.
  await delay(160);
  assert.equal(
    receivedMethods.includes('broker.cancel'),
    false,
    'B5: client MUST NOT send broker.cancel to a legacy broker lacking cancelCall capability',
  );
  const listed = await adapter.list();
  assert.deepEqual(listed, [], 'shared broker connection must remain healthy after local abort');
});

test(
  'E4: broker.detach aborts in-flight readQuota on the broker server promptly',
  { skip: process.platform === 'win32', timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-e4-detach-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    const abortMarker = join(root, 'detach-aborted.txt');
    const modulePath = join(root, 'detach-quota-runtime.mjs');

    await writeFile(
      modulePath,
      `import { appendFileSync } from 'node:fs';
const root = ${JSON.stringify(root)};
const abortMarker = ${JSON.stringify(abortMarker)};
export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'detach-quota',
  label: 'Detach Quota Runtime',
  create() {
    return {
      source: root,
      adapter: {
        agent: 'detach-quota',
        quotaCapabilities: { passive: true, active: 'supported' },
        async list() { return []; },
        async lookup(id) { return { nativeId: id, cwd: root, title: id, updatedAt: new Date().toISOString() }; },
        async read(id) {
          return {
            session: { nativeId: id, cwd: root, title: id, updatedAt: new Date().toISOString() },
            access: { mode: 'reply' },
            messages: [],
          };
        },
        async send(id) { return { nativeId: id }; },
        async quotaScope() { return { quotaScopeId: 'scope-e4', accountGeneration: 'gen-1' }; },
        async readQuota(options) {
          return await new Promise((resolve, reject) => {
            const onAbort = () => {
              appendFileSync(abortMarker, 'detached\\n', 'utf8');
              clearTimeout(timer);
              reject(new Error('aborted_on_detach'));
            };
            options?.signal?.addEventListener('abort', onAbort, { once: true });
            const timer = setTimeout(() => resolve({ kind: 'unavailable', reason: 'not-observed' }), 10_000);
          });
        },
      },
    };
  },
};
`,
      'utf8',
    );
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: modulePath }]), 'utf8');

    const journal = new SendJournal(state);
    const events = new EventStore(state);
    const providers = new ProviderStore(state);
    const env = { PATH: process.env.PATH, HOME: root, PIER_STATE_DIR: state };
    const socket = await openOrLaunchBrokerSocket(brokerEntry, { stateDir: state, env });
    const client = new RuntimeBrokerClient(socket, {
      stateDir: state,
      env,
      journal: asJournalStorage(journal),
      events: asEventStorage(events),
      providers,
      servers: () => ({}),
    });

    t.after(async () => {
      await client.detachForShutdown().catch(() => undefined);
      await stopRuntimeBroker(state, { force: true }).catch(() => undefined);
      const pidFile = join(state, 'runtime-broker.pid');
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, 'utf8'));
        if (isProcessAlive(pid)) {
          try {
            process.kill(pid, 'SIGTERM');
          } catch {
            /* ignore */
          }
        }
      }
      journal.close();
      events.close();
      await rm(root, { recursive: true, force: true });
    });

    await client.attach();
    const ac = new AbortController();
    const pending = client.bindings[0]!.adapter.readQuota!({ mode: 'refresh', signal: ac.signal });
    await delay(50);

    // Graceful detach MUST abort the in-flight readQuota on the server.
    await client.detachForShutdown();
    await assert.rejects(() => pending);

    const deadline = Date.now() + 3_000;
    while (!existsSync(abortMarker) && Date.now() < deadline) {
      await delay(25);
    }
    assert.ok(
      existsSync(abortMarker),
      'E4: broker.detach must abort in-flight readQuota on server',
    );
  },
);

test('E5: DeviceQuotaService aborts hanging quotaScope() promptly under shared list/read deadline', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-e5-scope-deadline-'));
  const daemonStore = new DaemonQuotaStore(dir);
  t.after(async () => {
    daemonStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  let timer: NodeJS.Timeout | undefined;
  const service = new PierService(
    [
      {
        source: dir,
        label: 'Hanging Scope',
        identityNamespace: 'claude',
        adapter: {
          agent: 'claude',
          quotaCapabilities: { passive: true, active: 'supported' },
          async list() {
            return [];
          },
          async lookup(id) {
            return { nativeId: id, cwd: dir, title: id, updatedAt: new Date().toISOString() };
          },
          async read(id) {
            return {
              session: { nativeId: id, cwd: dir, title: id, updatedAt: new Date().toISOString() },
              access: { mode: 'reply' },
              messages: [],
            };
          },
          async send(id) {
            return { nativeId: id };
          },
          async quotaScope() {
            return await new Promise((resolve) => {
              timer = setTimeout(
                () => resolve({ quotaScopeId: 'late', accountGeneration: 'gen-1' }),
                10_000,
              );
              timer.unref();
            });
          },
          async readQuota() {
            return { kind: 'unavailable', reason: 'not-observed' };
          },
        },
      },
    ],
    () => true,
  );
  t.after(() => {
    if (timer) clearTimeout(timer);
  });

  const quotaService = new DeviceQuotaService({
    deviceId: 'dev-e5',
    service,
    store: daemonStore,
    providers: {
      list: () => [],
      capabilities: () => ({ passive: false, active: 'unsupported' }),
      scope: async () => undefined,
      read: async () => ({ kind: 'unavailable', reason: 'unsupported' }),
    },
    timeoutMs: 10_000,
  });

  const started = performance.now();
  await assert.rejects(() => quotaService.list({ timeoutMs: 120 }), /timeout|abort/i);
  const elapsed = performance.now() - started;
  assert.ok(
    elapsed < 1_500,
    `E5: hanging quotaScope() must abort at 120ms deadline, got ${elapsed.toFixed(0)}ms`,
  );
});

// ============================================================================
// R2 Adversarial Counterexamples (SQLite + PostgreSQL PGlite)
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`R2-B1 [${backend}]: failed refresh with switched scope-unverified B (no snapshot) never leaks B via source-level auth`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-r2-b1-${backend}-`));
    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store: QuotaMirrorStore =
      backend === 'sqlite'
        ? new QuotaStore(dir)
        : new PostgresQuotaStore(makeDirectPluginDb(pg!, 'public'));
    if (store instanceof PostgresQuotaStore) await store.init();
    t.after(async () => {
      await store.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const t1 = '2026-12-26T10:00:00.000Z';
    const t2 = '2026-12-26T10:05:00.000Z';
    let clockMs = Date.parse(t1);
    const device: PierPluginDeviceInfo = {
      id: 'node-r2-b1',
      name: 'Node R2 B1',
      role: 'node',
      local: false,
      online: true,
      ownerId: 'owner-1',
      capabilities: { pluginCall: true },
      plugins: [
        {
          id: 'usage',
          version: '1.0.0',
          methods: ['usage.quota.list', 'usage.quota.read', 'usage.quota.refresh'],
        },
      ],
    };

    const viewA = makeQuotaView({
      deviceId: device.id,
      scopeId: 'scope-A',
      generation: 'gen-1',
      observedAt: t1,
      fetchedAt: t1,
      usedPercent: 20,
    });
    const viewBUnverified = makeQuotaView({
      deviceId: device.id,
      scopeId: 'scope-B-secret',
      generation: 'gen-B-secret',
      fetchedAt: t2,
      current: { kind: 'unavailable', reason: 'scope-unverified' },
      omitLastSnapshot: true,
    });
    await store.write(viewA);

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const host = {
      captureSubject: () => ({ id: 'user-a', role: 'user' }),
      getRequestPrincipal: () => ({ id: 'user-a', role: 'user' }),
      authorizeResource: async (_req: unknown, _action: string, resource: { id: string }) => {
        if (resource.id.includes('scope-B-secret')) return false;
        return true;
      },
      listDevices: async () => [device],
      callDevicePlugin: async (_dev: string, _plugin: string, method: string) => {
        if (method === 'usage.quota.read') {
          return { version: 1, deviceId: device.id, sources: [SRC_A], views: [viewA] };
        }
        if (method === 'usage.quota.refresh') {
          await refreshGate;
          throw new Error('upstream timeout on A');
        }
        throw new Error(`unexpected ${method}`);
      },
      log() {},
    } as unknown as PierPluginServerHost;

    const federation = new QuotaFederation(host, store, () => clockMs);
    const pendingRefresh = federation.refresh(
      {},
      {
        version: 1,
        deviceId: device.id,
        sourceBindingId: SRC_A,
        owner: { kind: 'runtime', agent: 'claude' },
      },
    );
    await delay(20);

    clockMs = Date.parse(t2);
    await store.write(viewBUnverified);

    releaseRefresh();
    const returned = await pendingRefresh;

    assert.equal(returned.target.quotaScopeId, 'scope-A', 'must never leak scope-B-secret');
    assert.equal(returned.target.accountGeneration, 'gen-1', 'must never leak gen-B-secret');
    assert.equal(returned.current.kind, 'failed');
    const stored = await store.readDevice(device.id);
    assert.equal(stored[0]!.target.quotaScopeId, 'scope-B-secret', 'mirror must preserve B');
  });

  test(`R2-B2 [${backend}]: two independent UsageFederationSync instances — late G1 after G2 commit cannot reclaim or delete G2 calls`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-r2-b2-${backend}-`));
    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store: UsageStoreLike =
      backend === 'sqlite'
        ? new UsageStore(dir)
        : new PostgresUsageStore(makeDirectPluginDb(pg!, 'usage_r2_b2'));
    if (store instanceof PostgresUsageStore) await store.init();
    t.after(async () => {
      await store.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const device: PierPluginDeviceInfo = {
      id: 'remote-r2-b2',
      name: 'Remote R2 B2',
      role: 'node',
      local: false,
      online: true,
      capabilities: { pluginCall: true },
      plugins: [{ id: 'usage', version: '1.0.0', methods: ['usage.delta'] }],
    };

    let releaseG1!: () => void;
    const g1Gate = new Promise<void>((resolve) => {
      releaseG1 = resolve;
    });
    let g1Started!: () => void;
    const g1StartedPromise = new Promise<void>((resolve) => {
      g1Started = resolve;
    });

    const hostG1 = {
      listDevices: async () => [device],
      callDevicePlugin: async (): Promise<UsageNodeDeltaResponse> => {
        g1Started();
        await g1Gate;
        return {
          protocolVersion: 1,
          deviceId: device.id,
          deviceName: device.name,
          epoch: 'epoch-old-g1',
          calls: [makeDeltaCall(1, 'call-stale-g1', 999)],
          nextCursor: 1,
          latestCursor: 1,
          hasMore: false,
          coverage: {
            runtimesScanned: ['claude'],
            filesTracked: 1,
            lastScanAt: new Date().toISOString(),
          },
        };
      },
      log() {},
    } as unknown as PierPluginServerHost;

    const hostG2 = {
      listDevices: async () => [device],
      callDevicePlugin: async (): Promise<UsageNodeDeltaResponse> => ({
        protocolVersion: 1,
        deviceId: device.id,
        deviceName: device.name,
        epoch: 'epoch-fresh-g2',
        calls: [makeDeltaCall(1, 'call-g2-1', 120), makeDeltaCall(2, 'call-g2-2', 120)],
        nextCursor: 2,
        latestCursor: 2,
        hasMore: false,
        coverage: {
          runtimesScanned: ['claude'],
          filesTracked: 1,
          lastScanAt: new Date().toISOString(),
        },
      }),
      log() {},
    } as unknown as PierPluginServerHost;

    const sync1 = new UsageFederationSync(hostG1, store, {
      disableStartupScan: true,
      remoteSyncIntervalMs: 0,
    });
    const sync2 = new UsageFederationSync(hostG2, store, {
      disableStartupScan: true,
      remoteSyncIntervalMs: 0,
    });
    t.after(async () => {
      await sync1.close();
      await sync2.close();
    });

    const g1Promise = sync1.syncSingleDevice(device, { full: true });
    await g1StartedPromise;

    const g2Res = await sync2.syncSingleDevice(device, { full: true });
    assert.equal(g2Res.status, 'synced');
    let summary = await store.querySummary({ range: 'all' });
    assert.equal(summary.totals.callCount, 2);
    assert.equal(summary.totals.inputTokens, 240);

    releaseG1();
    const g1Res = await g1Promise;
    assert.notEqual(g1Res.status, 'synced');

    summary = await store.querySummary({ range: 'all' });
    assert.equal(summary.totals.callCount, 2, 'G2 2 calls must remain completely intact');
    assert.equal(summary.totals.inputTokens, 240, 'G2 240 inputTokens must remain intact');
    const finalState = await store.getDeviceSyncState(device.id);
    assert.equal(finalState?.nodeEpoch, 'epoch-fresh-g2');
    assert.equal(finalState?.status, 'synced');
    assert.equal(finalState?.pendingEpoch, null);
  });

  test(`R2-B3 [${backend}]: {broken} + {} lines fail validation in Claude/Codex/Agy parsers and block destructive full=true rescan`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-r2-b3-${backend}-`));
    const claudeRoot = join(dir, 'claude-home');
    const projDir = join(claudeRoot, 'projects', 'p1');
    await mkdir(projDir, { recursive: true });
    const file = join(projDir, 'sess-r2-b3.jsonl');

    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store: UsageStoreLike =
      backend === 'sqlite'
        ? new UsageStore(join(dir, 'state'))
        : new PostgresUsageStore(makeDirectPluginDb(pg!, 'usage_r2_b3'));
    if (store instanceof PostgresUsageStore) await store.init();
    t.after(async () => {
      await store.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const resolver = new ProjectKeyResolver();
    const validLine =
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-r2-b3',
        cwd: '/tmp/r2-b3',
        timestamp: new Date().toISOString(),
        message: {
          id: 'msg-r2-valid',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 555, output_tokens: 45 },
        },
      }) + '\n';
    await writeFile(file, validLine, 'utf8');

    const roots: PluginRuntimeRoot[] = [
      {
        agent: 'claude',
        label: 'Claude',
        sourcePrefix: 'claude.r2b3',
        rootDir: claudeRoot,
        identityNamespace: 'claude',
      },
    ];
    const scanOnce = (full: boolean) =>
      scanRuntimeRootsIntoStore({
        store,
        roots,
        deviceId: 'local',
        providersById: new Map(),
        sessionProviderById: new Map(),
        projectResolver: resolver,
        full,
      });

    await scanOnce(false);
    const wmBefore = await store.getWatermark(file);
    assert.ok(wmBefore);
    assert.equal((await store.querySummary({ range: 'all' })).totals.inputTokens, 555);

    await writeFile(file, '{broken}\n{}\n', 'utf8');

    const claudeParsed = await parseClaudeFileIncremental({
      filePath: file,
      runtime: 'claude',
      deviceId: 'local',
      forceFromStart: true,
      providersById: new Map(),
      sessionProviderById: new Map(),
      projectResolver: resolver,
    });
    const codexParsed = await parseCodexFileIncremental({
      filePath: file,
      runtime: 'codex',
      deviceId: 'local',
      forceFromStart: true,
      providersById: new Map(),
      sessionProviderById: new Map(),
      projectResolver: resolver,
    });
    const agyParsed = await parseAgyFileIncremental({
      filePath: file,
      conversationId: 'conv-r2-b3',
      runtime: 'agy-app',
      deviceId: 'local',
      forceFromStart: true,
      providersById: new Map(),
      sessionProviderById: new Map(),
      projectResolver: resolver,
    });
    assert.ok((claudeParsed.parseErrors ?? 0) >= 1, 'Claude parser must flag {broken}');
    assert.ok((codexParsed.parseErrors ?? 0) >= 1, 'Codex parser must flag {broken}');
    assert.ok((agyParsed.parseErrors ?? 0) >= 1, 'Agy parser must flag {broken}');

    const fullRes = await scanOnce(true);
    assert.equal(fullRes.failedFiles, 1);
    assert.equal(fullRes.updatedFiles, 0);
    assert.equal((await store.querySummary({ range: 'all' })).totals.callCount, 1);
    assert.equal((await store.querySummary({ range: 'all' })).totals.inputTokens, 555);
    assert.deepEqual(await store.getWatermark(file), wmBefore);
  });

  test(`R2-B4 [${backend}]: late list RPC (.000 available) never resurrects newer revoked scope-unverified (.002)`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-r2-b4-${backend}-`));
    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store: QuotaMirrorStore =
      backend === 'sqlite'
        ? new QuotaStore(dir)
        : new PostgresQuotaStore(makeDirectPluginDb(pg!, 'public'));
    if (store instanceof PostgresQuotaStore) await store.init();
    t.after(async () => {
      await store.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const fixedMs = Date.parse('2026-12-26T10:00:00.000Z');
    const device: PierPluginDeviceInfo = {
      id: 'node-r2-b4',
      name: 'Node R2 B4',
      role: 'node',
      local: false,
      online: true,
      capabilities: { pluginCall: true },
      plugins: [
        {
          id: 'usage',
          version: '1.0.0',
          methods: ['usage.quota.list', 'usage.quota.read', 'usage.quota.refresh'],
        },
      ],
    };

    const availableView = makeQuotaView({
      deviceId: device.id,
      scopeId: 'scope-A',
      generation: 'gen-1',
      observedAt: '2026-12-26T10:00:00.000Z',
      usedPercent: 40,
    });
    const revokedView = makeQuotaView({
      deviceId: device.id,
      scopeId: 'scope-A',
      generation: 'gen-1',
      current: { kind: 'unavailable', reason: 'scope-unverified' },
      omitLastSnapshot: true,
    });

    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });

    const host = {
      captureSubject: () => ({ id: 'admin-1', role: 'admin' }),
      getRequestPrincipal: () => ({ id: 'admin-1', role: 'admin' }),
      authorizeResource: async () => true,
      listDevices: async () => [device],
      callDevicePlugin: async (_dev: string, _plugin: string, method: string) => {
        if (method === 'usage.quota.list') {
          await listGate;
          return { version: 1, deviceId: device.id, sources: [SRC_A], views: [availableView] };
        }
        if (method === 'usage.quota.read') {
          return { version: 1, deviceId: device.id, sources: [SRC_A], views: [availableView] };
        }
        if (method === 'usage.quota.refresh') {
          return { version: 1, deviceId: device.id, sources: [SRC_A], views: [revokedView] };
        }
        throw new Error(`unexpected ${method}`);
      },
      log() {},
    } as unknown as PierPluginServerHost;

    const federation = new QuotaFederation(host, store, () => fixedMs);

    const pendingList = federation.list({});
    await delay(10);
    const refreshed = await federation.refresh(
      {},
      {
        version: 1,
        deviceId: device.id,
        sourceBindingId: SRC_A,
        owner: { kind: 'runtime', agent: 'claude' },
      },
    );
    assert.deepEqual(refreshed.current, { kind: 'unavailable', reason: 'scope-unverified' });

    releaseList();
    const listRes = await pendingList;
    assert.deepEqual(
      listRes.devices[0]!.views[0]!.current,
      { kind: 'unavailable', reason: 'scope-unverified' },
      'late list response must not resurrect revoked scope-unverified back to available',
    );
    const stored = await store.readDevice(device.id);
    assert.deepEqual(
      stored[0]!.current,
      { kind: 'unavailable', reason: 'scope-unverified' },
      'mirror must remain scope-unverified after late list RPC',
    );
  });
}

test('R2-E5: hanging sibling quotaScope() in shared pool aborts promptly under shared list/refresh deadline', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r2-e5-pool-deadline-'));
  const daemonStore = new DaemonQuotaStore(dir);
  t.after(async () => {
    daemonStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  const timers: NodeJS.Timeout[] = [];
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
  });

  const dir1 = join(dir, 'cli');
  const dir2 = join(dir, 'app');
  await mkdir(dir1, { recursive: true });
  await mkdir(dir2, { recursive: true });

  const service = new PierService(
    [
      {
        source: dir1,
        label: 'Fast CLI',
        identityNamespace: 'agy',
        adapter: {
          agent: 'agy',
          quotaCapabilities: { passive: false, active: 'supported' },
          async list() {
            return [];
          },
          async lookup(id) {
            return { nativeId: id, cwd: dir1, title: id, updatedAt: new Date().toISOString() };
          },
          async read(id) {
            return {
              session: { nativeId: id, cwd: dir1, title: id, updatedAt: new Date().toISOString() },
              access: { mode: 'reply' },
              messages: [],
            };
          },
          async send(id) {
            return { nativeId: id };
          },
          async quotaScope() {
            return { quotaScopeId: 'pool-e5', accountGeneration: 'gen-1' };
          },
          async readQuota() {
            return { kind: 'unavailable', reason: 'not-observed' };
          },
        },
      },
      {
        source: dir2,
        label: 'Hanging Sibling App',
        identityNamespace: 'agy-app',
        adapter: {
          agent: 'agy-app',
          quotaCapabilities: { passive: false, active: 'supported' },
          async list() {
            return [];
          },
          async lookup(id) {
            return { nativeId: id, cwd: dir2, title: id, updatedAt: new Date().toISOString() };
          },
          async read(id) {
            return {
              session: { nativeId: id, cwd: dir2, title: id, updatedAt: new Date().toISOString() },
              access: { mode: 'reply' },
              messages: [],
            };
          },
          async send(id) {
            return { nativeId: id };
          },
          async quotaScope() {
            return await new Promise((resolve) => {
              const tm = setTimeout(
                () => resolve({ quotaScopeId: 'pool-e5', accountGeneration: 'gen-1' }),
                10_000,
              );
              tm.unref();
              timers.push(tm);
            });
          },
          async readQuota() {
            return { kind: 'unavailable', reason: 'not-observed' };
          },
        },
      },
    ],
    () => true,
  );

  const quotaService = new DeviceQuotaService({
    deviceId: 'dev-r2-e5',
    service,
    store: daemonStore,
    providers: {
      list: () => [],
      capabilities: () => ({ passive: false, active: 'unsupported' }),
      scope: async () => undefined,
      read: async () => ({ kind: 'unavailable', reason: 'unsupported' }),
    },
    timeoutMs: 10_000,
  });

  const cliBinding = service.quotaBindings().find((b) => b.agent === 'agy')!;

  const startedCached = performance.now();
  await assert.rejects(
    () =>
      quotaService.read(
        cliBinding.sourceBindingId,
        { kind: 'runtime', agent: 'agy' },
        { mode: 'cached', signal: AbortSignal.timeout(120) },
      ),
    /timeout|abort/i,
  );
  assert.ok(performance.now() - startedCached < 1_500);

  const startedRefresh = performance.now();
  await assert.rejects(
    () =>
      quotaService.read(
        cliBinding.sourceBindingId,
        { kind: 'runtime', agent: 'agy' },
        { mode: 'refresh', signal: AbortSignal.timeout(120) },
      ),
    /timeout|abort/i,
  );
  assert.ok(performance.now() - startedRefresh < 1_500);
});

// ============================================================================
// R3 Adversarial Counterexamples (SQLite + PostgreSQL PGlite)
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`R3-B2 [${backend}]: slow incremental sync cannot clobber concurrent full reconcile pending_epoch`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-r3-b2-${backend}-`));
    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store: UsageStoreLike =
      backend === 'sqlite'
        ? new UsageStore(dir)
        : new PostgresUsageStore(makeDirectPluginDb(pg!, 'usage_r3_b2'));
    if (store instanceof PostgresUsageStore) await store.init();
    t.after(async () => {
      await store.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const device: PierPluginDeviceInfo = {
      id: 'remote-r3-b2',
      name: 'Remote R3 B2',
      role: 'node',
      local: false,
      online: true,
      capabilities: { pluginCall: true },
      plugins: [{ id: 'usage', version: '1.0.0', methods: ['usage.delta'] }],
    };

    // 1. Seed epoch-1 with 200 inputTokens.
    const seedHost = {
      listDevices: async () => [device],
      callDevicePlugin: async (): Promise<UsageNodeDeltaResponse> => ({
        protocolVersion: 1,
        deviceId: device.id,
        deviceName: device.name,
        epoch: 'epoch-1',
        calls: [makeDeltaCall(1, 'call-1', 200)],
        nextCursor: 1,
        latestCursor: 1,
        hasMore: false,
        coverage: {
          runtimesScanned: ['claude'],
          filesTracked: 1,
          lastScanAt: new Date().toISOString(),
        },
      }),
      log() {},
    } as unknown as PierPluginServerHost;
    const seedSync = new UsageFederationSync(seedHost, store, {
      disableStartupScan: true,
      remoteSyncIntervalMs: 0,
    });
    assert.equal((await seedSync.syncSingleDevice(device)).status, 'synced');
    await seedSync.close();
    assert.equal((await store.querySummary({ range: 'all' })).totals.inputTokens, 200);

    // 2. Instance A starts a regular incremental sync and blocks on RPC.
    let incStarted!: () => void;
    const incStartedPromise = new Promise<void>((r) => {
      incStarted = r;
    });
    let releaseInc!: () => void;
    const incGate = new Promise<void>((r) => {
      releaseInc = r;
    });
    const hostA = {
      listDevices: async () => [device],
      callDevicePlugin: async (): Promise<UsageNodeDeltaResponse> => {
        incStarted();
        await incGate;
        return {
          protocolVersion: 1,
          deviceId: device.id,
          deviceName: device.name,
          epoch: 'epoch-1',
          calls: [],
          nextCursor: 1,
          latestCursor: 1,
          hasMore: false,
          coverage: {
            runtimesScanned: ['claude'],
            filesTracked: 1,
            lastScanAt: new Date().toISOString(),
          },
        };
      },
      log() {},
    } as unknown as PierPluginServerHost;

    // 3. Instance B starts full=true reconcile (claims G1 with pending_epoch='__pending__') and blocks on RPC.
    let fullStarted!: () => void;
    const fullStartedPromise = new Promise<void>((r) => {
      fullStarted = r;
    });
    let releaseFull!: () => void;
    const fullGate = new Promise<void>((r) => {
      releaseFull = r;
    });
    const hostB = {
      listDevices: async () => [device],
      callDevicePlugin: async (): Promise<UsageNodeDeltaResponse> => {
        fullStarted();
        await fullGate;
        return {
          protocolVersion: 1,
          deviceId: device.id,
          deviceName: device.name,
          epoch: 'epoch-2',
          calls: [makeDeltaCall(1, 'call-1', 40)],
          nextCursor: 1,
          latestCursor: 1,
          hasMore: false,
          coverage: {
            runtimesScanned: ['claude'],
            filesTracked: 1,
            lastScanAt: new Date().toISOString(),
          },
        };
      },
      log() {},
    } as unknown as PierPluginServerHost;

    const syncA = new UsageFederationSync(hostA, store, {
      disableStartupScan: true,
      remoteSyncIntervalMs: 0,
    });
    const syncB = new UsageFederationSync(hostB, store, {
      disableStartupScan: true,
      remoteSyncIntervalMs: 0,
    });
    t.after(async () => {
      await syncA.close();
      await syncB.close();
    });

    const incPromise = syncA.syncSingleDevice(device, { full: false });
    await incStartedPromise;

    const fullPromise = syncB.syncSingleDevice(device, { full: true });
    await fullStartedPromise;

    // Release A (stale empty epoch-1 incremental) BEFORE B finishes.
    releaseInc();
    const incRes = await incPromise;
    assert.equal(
      incRes.status,
      'syncing',
      'incremental sync must detect concurrent full reconcile and never report synced',
    );
    const midState = await store.getDeviceSyncState(device.id);
    assert.ok(
      midState?.pendingEpoch,
      'stale incremental commit must NOT clear concurrent full reconcile pending_epoch',
    );

    // Now release B (authoritative epoch-2 = 40 tokens).
    releaseFull();
    const fullRes = await fullPromise;
    assert.equal(fullRes.status, 'synced');

    const finalState = await store.getDeviceSyncState(device.id);
    assert.equal(finalState?.nodeEpoch, 'epoch-2');
    assert.equal(finalState?.status, 'synced');
    assert.equal(finalState?.pendingEpoch, null);

    const summary = await store.querySummary({ range: 'all' });
    assert.equal(summary.totals.callCount, 1);
    assert.equal(summary.totals.inputTokens, 40);
  });

  test(`R3-list-auth [${backend}]: list() and read() never leak unauthorized scope-unverified account B identifiers via source-level auth`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-r3-list-${backend}-`));
    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store: QuotaMirrorStore =
      backend === 'sqlite'
        ? new QuotaStore(dir)
        : new PostgresQuotaStore(makeDirectPluginDb(pg!, 'public'));
    if (store instanceof PostgresQuotaStore) await store.init();
    t.after(async () => {
      await store.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const t1 = '2026-12-26T10:00:00.000Z';
    const device: PierPluginDeviceInfo = {
      id: 'node-r3-list',
      name: 'Node R3 List',
      role: 'node',
      local: false,
      online: true,
      ownerId: 'owner-1',
      capabilities: { pluginCall: true },
      plugins: [
        {
          id: 'usage',
          version: '1.0.0',
          methods: ['usage.quota.list', 'usage.quota.read', 'usage.quota.refresh'],
        },
      ],
    };
    const secretBUnverified = makeQuotaView({
      deviceId: device.id,
      scopeId: 'scope-B-secret',
      generation: 'gen-B-secret',
      fetchedAt: t1,
      current: { kind: 'unavailable', reason: 'scope-unverified' },
      omitLastSnapshot: true,
    });
    await store.write(secretBUnverified);

    const host = {
      captureSubject: () => ({ id: 'user-a', role: 'user' }),
      getRequestPrincipal: () => ({ id: 'user-a', role: 'user' }),
      authorizeResource: async (_req: unknown, _action: string, resource: { id: string }) => {
        if (resource.id.includes('scope-B-secret')) return false;
        return true;
      },
      listDevices: async () => [device],
      callDevicePlugin: async () => ({
        version: 1,
        deviceId: device.id,
        sources: [SRC_A],
        views: [secretBUnverified],
      }),
      log() {},
    } as unknown as PierPluginServerHost;

    const federation = new QuotaFederation(host, store, () => Date.parse(t1));
    const listed = await federation.list({});
    assert.equal(
      listed.devices[0]!.views.length,
      0,
      'list() must hide unauthorized scope-unverified account B even when caller has source-level grant',
    );
    await assert.rejects(
      () =>
        federation.read(
          {},
          {
            version: 1,
            deviceId: device.id,
            sourceBindingId: SRC_A,
            owner: { kind: 'runtime', agent: 'claude' },
          },
        ),
      (err: unknown) => err instanceof PierError && err.code === 'quota_hidden',
    );
  });
}

test('R3-postLive: refresh postLive quotaScope() respects external caller deadline signal', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r3-postlive-'));
  const daemonStore = new DaemonQuotaStore(dir);
  t.after(async () => {
    daemonStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  const timers: NodeJS.Timeout[] = [];
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
  });

  let scopeCalls = 0;
  let readQuotaCompleted = false;
  const service = new PierService(
    [
      {
        source: dir,
        label: 'PostLive Hang',
        identityNamespace: 'claude',
        adapter: {
          agent: 'claude',
          quotaCapabilities: { passive: false, active: 'supported' },
          async list() {
            return [];
          },
          async lookup(id) {
            return { nativeId: id, cwd: dir, title: id, updatedAt: new Date().toISOString() };
          },
          async read(id) {
            return {
              session: { nativeId: id, cwd: dir, title: id, updatedAt: new Date().toISOString() },
              access: { mode: 'reply' },
              messages: [],
            };
          },
          async send(id) {
            return { nativeId: id };
          },
          async quotaScope() {
            scopeCalls++;
            if (readQuotaCompleted) {
              // Hang on postLive quotaScope probe after readQuota completes.
              return await new Promise((resolve) => {
                const tm = setTimeout(
                  () => resolve({ quotaScopeId: 'scope-postlive', accountGeneration: 'gen-1' }),
                  10_000,
                );
                tm.unref();
                timers.push(tm);
              });
            }
            return { quotaScopeId: 'scope-postlive', accountGeneration: 'gen-1' };
          },
          async readQuota() {
            readQuotaCompleted = true;
            return { kind: 'unavailable', reason: 'not-observed' };
          },
        },
      },
    ],
    () => true,
  );

  const quotaService = new DeviceQuotaService({
    deviceId: 'dev-r3-postlive',
    service,
    store: daemonStore,
    providers: {
      list: () => [],
      capabilities: () => ({ passive: false, active: 'unsupported' }),
      scope: async () => undefined,
      read: async () => ({ kind: 'unavailable', reason: 'unsupported' }),
    },
    timeoutMs: 10_000,
  });

  const binding = service.quotaBindings()[0]!;
  const started = performance.now();
  await assert.rejects(
    () =>
      quotaService.read(
        binding.sourceBindingId,
        { kind: 'runtime', agent: 'claude' },
        { mode: 'refresh', signal: AbortSignal.timeout(120) },
      ),
    /timeout|abort/i,
  );
  const elapsed = performance.now() - started;
  assert.ok(readQuotaCompleted && scopeCalls >= 2);
  assert.ok(
    elapsed < 1_500,
    `postLive probe must respect 120ms caller deadline, got ${elapsed.toFixed(0)}ms`,
  );
});

test('R4-postLive-rate-limit: caller abort during postLive still persists 120s rate-limit cooldown and failed view for fresh instance', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r4-postlive-rl-'));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const timers: NodeJS.Timeout[] = [];
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
  });

  const baseNow = Date.parse('2026-12-27T04:00:00.000Z');
  const retryAt = new Date(baseNow + 120_000).toISOString();
  let currentNow = baseNow;
  let readQuotaCalls = 0;
  let hangPostLive = true;

  const makeService = () =>
    new PierService(
      [
        {
          source: dir,
          label: 'PostLive RateLimit',
          identityNamespace: 'claude',
          adapter: {
            agent: 'claude',
            quotaCapabilities: { passive: false, active: 'supported' },
            async list() {
              return [];
            },
            async lookup(id) {
              return { nativeId: id, cwd: dir, title: id, updatedAt: new Date().toISOString() };
            },
            async read(id) {
              return {
                session: { nativeId: id, cwd: dir, title: id, updatedAt: new Date().toISOString() },
                access: { mode: 'reply' },
                messages: [],
              };
            },
            async send(id) {
              return { nativeId: id };
            },
            async quotaScope() {
              if (readQuotaCalls > 0 && hangPostLive) {
                return await new Promise((resolve) => {
                  const tm = setTimeout(
                    () => resolve({ quotaScopeId: 'scope-rl', accountGeneration: 'gen-1' }),
                    350,
                  );
                  tm.unref();
                  timers.push(tm);
                });
              }
              return { quotaScopeId: 'scope-rl', accountGeneration: 'gen-1' };
            },
            async readQuota() {
              readQuotaCalls++;
              return { kind: 'failed', code: 'rate-limited', retryAt };
            },
          },
        },
      ],
      () => true,
    );

  // Instance 1: readQuota returns rate-limited (+120s), postLive hangs 350ms, caller deadline 50ms.
  const store1 = new DaemonQuotaStore(stateDir);
  const service1 = makeService();
  const quotaService1 = new DeviceQuotaService({
    deviceId: 'dev-r4-rl',
    service: service1,
    store: store1,
    clock: () => currentNow,
    providers: {
      list: () => [],
      capabilities: () => ({ passive: false, active: 'unsupported' }),
      scope: async () => undefined,
      read: async () => ({ kind: 'unavailable', reason: 'unsupported' }),
    },
    timeoutMs: 10_000,
    cooldownMs: 60_000,
  });
  const binding1 = service1.quotaBindings()[0]!;

  const started = performance.now();
  await assert.rejects(
    () =>
      quotaService1.read(
        binding1.sourceBindingId,
        { kind: 'runtime', agent: 'claude' },
        { mode: 'refresh', signal: AbortSignal.timeout(50) },
      ),
    /timeout|abort/i,
  );
  const elapsed = performance.now() - started;
  assert.equal(readQuotaCalls, 1);
  assert.ok(
    elapsed < 150,
    `caller abort must reject promptly within 150ms, got ${elapsed.toFixed(0)}ms`,
  );
  store1.close();

  // Instance 2 (fresh instance after 61s): must hit persisted 120s rate-limit cooldown and failed view.
  currentNow = baseNow + 61_000;
  hangPostLive = false;
  const store2 = new DaemonQuotaStore(stateDir);
  t.after(() => store2.close());
  const service2 = makeService();
  const quotaService2 = new DeviceQuotaService({
    deviceId: 'dev-r4-rl',
    service: service2,
    store: store2,
    clock: () => currentNow,
    providers: {
      list: () => [],
      capabilities: () => ({ passive: false, active: 'unsupported' }),
      scope: async () => undefined,
      read: async () => ({ kind: 'unavailable', reason: 'unsupported' }),
    },
    timeoutMs: 10_000,
    cooldownMs: 60_000,
  });
  const binding2 = service2.quotaBindings()[0]!;
  const viewAt61s = await quotaService2.read(
    binding2.sourceBindingId,
    { kind: 'runtime', agent: 'claude' },
    { mode: 'refresh' },
  );
  assert.equal(
    readQuotaCalls,
    1,
    'fresh instance at +61s must honor persisted 120s retryAt cooldown and skip readQuota',
  );
  assert.deepEqual(viewAt61s.current, { kind: 'failed', code: 'rate-limited', retryAt });
  assert.equal(viewAt61s.nextRefreshAt, retryAt);
});

test('R4-oversized-eof: unterminated oversized line at EOF increments skippedOversizedLines', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r4-oversized-eof-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const filePath = join(dir, 'oversized-eof.jsonl');
  await writeFile(filePath, `{"payload":"${'x'.repeat(128)}"}`, 'utf8');
  const res = await streamLinesIncremental(filePath, undefined, {
    startOffset: 0,
    maxLineBytes: 32,
    markers: [Buffer.from('payload')],
    onLine: () => {},
  });
  assert.equal(res.skippedOversizedLines, 1);
  assert.equal(res.hasIncompleteTrailingLine, true);
});
