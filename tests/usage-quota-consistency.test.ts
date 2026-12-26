import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import type { QuotaView } from '../packages/core/src/index.ts';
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
import { openOrLaunchBrokerSocket } from '../apps/daemon/src/runtime-broker-process.ts';
import { asEventStorage, asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import { ProjectKeyResolver } from '../plugins/usage/src/attribution.ts';
import { UsageFederationSync } from '../plugins/usage/src/federation.ts';
import type { UsageDeltaCallItem, UsageNodeDeltaResponse } from '../plugins/usage/src/model.ts';
import { QuotaFederation } from '../plugins/usage/src/quota-federation.ts';
import { PostgresQuotaStore } from '../plugins/usage/src/quota-store-postgres.ts';
import { QuotaStore, type QuotaMirrorStore } from '../plugins/usage/src/quota-store.ts';
import { scanRuntimeRootsIntoStore } from '../plugins/usage/src/scanner.ts';
import { PostgresUsageStore } from '../plugins/usage/src/store-postgres.ts';
import { UsageStore } from '../plugins/usage/src/store.ts';
import type { UsageStoreLike } from '../plugins/usage/src/store-types.ts';
import { makeDirectPluginDb } from './helpers/plugin-db.ts';

const brokerEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));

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
    projectKey: 'proj-alpha',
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

function makeClaudeLine(messageId: string, inputTokens: number, outputTokens: number): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: 'sess-e15',
    cwd: '/tmp/e15-project',
    timestamp: new Date().toISOString(),
    message: {
      id: messageId,
      model: 'claude-sonnet-4-5',
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
      },
    },
  });
}

function makeQuotaView(params: {
  deviceId?: string;
  sourceBindingId?: string;
  scopeId?: string;
  generation?: string;
  observedAt: string;
  fetchedAt?: string;
  usedPercent?: number;
  currentKind?: 'available' | 'failed';
}): QuotaView {
  const deviceId = params.deviceId ?? 'node-1';
  const sourceBindingId = params.sourceBindingId ?? 'claude.0123456789abcdef01234567';
  const target = {
    deviceId,
    sourceBindingId,
    owner: { kind: 'runtime' as const, agent: 'claude' },
    quotaScopeId: params.scopeId ?? 'scope-1',
    accountGeneration: params.generation ?? 'gen-1',
  };
  const used = params.usedPercent ?? 25;
  const snapshot = {
    version: 1 as const,
    target,
    label: 'Claude',
    observedAt: params.observedAt,
    completeness: 'complete' as const,
    windows: [
      {
        id: '5h',
        label: '5h',
        modelMatch: { kind: 'all' as const },
        metric: { kind: 'percent' as const, usedPercent: used, remainingPercent: 100 - used },
        observedAt: params.observedAt,
        source: 'active' as const,
      },
    ],
  };
  return {
    target,
    capabilities: { passive: true, active: 'supported' },
    current:
      params.currentKind === 'failed'
        ? { kind: 'failed', code: 'timeout' }
        : { kind: 'available', snapshot },
    lastSnapshot: snapshot,
    freshness: params.currentKind === 'failed' ? 'stale' : 'fresh',
    connectivity: 'online',
    ...(params.fetchedAt && { fetchedAt: params.fetchedAt }),
  };
}

// ============================================================================
// E14 (P1-8): Multi-round (>50 pages) + cross-restart epoch reconciliation
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`E14 [${backend}]: 52-page epoch rebuild survives >50-page budget and restart, pruning 100% stale calls`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-e14-${backend}-`));
    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const pgDb = pg ? makeDirectPluginDb(pg, 'usage_e14') : undefined;

    const openStore = async (): Promise<UsageStoreLike> => {
      if (backend === 'sqlite') return new UsageStore(dir);
      const s = new PostgresUsageStore(pgDb!);
      await s.init();
      return s;
    };

    t.after(async () => {
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const remoteDevice: PierPluginDeviceInfo = {
      id: 'remote-e14',
      name: 'Remote E14',
      role: 'node',
      local: false,
      online: true,
      ownerId: 'owner-1',
      platform: 'linux/x64',
      lastSeen: new Date().toISOString(),
      capabilities: { pluginCall: true },
      plugins: [{ id: 'usage', version: '1.0.0', methods: ['usage.delta'] }],
    };

    // Epoch 1: 55 calls including 3 stale calls (seq 1..3) that will disappear in Epoch 2.
    const epoch1Calls: UsageDeltaCallItem[] = [
      makeDeltaCall(1, 'call-stale-1', 1000),
      makeDeltaCall(2, 'call-stale-2', 2000),
      makeDeltaCall(3, 'call-stale-3', 3000),
      ...Array.from({ length: 52 }, (_, i) => makeDeltaCall(i + 4, `call-keep-${i + 1}`, 100)),
    ];
    // Epoch 2: 52 kept calls only (1 call per page -> 52 pages > 50 maxSyncPagesPerRound).
    const epoch2Calls: UsageDeltaCallItem[] = Array.from({ length: 52 }, (_, i) =>
      makeDeltaCall(i + 1, `call-keep-${i + 1}`, 100),
    );

    let activeEpoch = 'epoch-1';
    let activeCalls = epoch1Calls;

    const mockHost = {
      listDevices: async () => [remoteDevice],
      callDevicePlugin: async (
        _deviceId: string,
        _pluginId: string,
        _method: string,
        rawParams: { sinceCursor?: number; limit?: number },
      ): Promise<UsageNodeDeltaResponse> => {
        const since = rawParams.sinceCursor ?? 0;
        const limit = rawParams.limit ?? 1;
        const filtered = activeCalls.filter((c) => c.syncSeq > since);
        const page = filtered.slice(0, limit);
        const hasMore = filtered.length > limit;
        const nextCursor = page.length > 0 ? page[page.length - 1]!.syncSeq : since;
        return {
          protocolVersion: 1,
          deviceId: remoteDevice.id,
          deviceName: remoteDevice.name,
          epoch: activeEpoch,
          calls: page,
          nextCursor,
          latestCursor: activeCalls[activeCalls.length - 1]?.syncSeq ?? 0,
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

    // Seed Epoch 1 in one round (pageLimit = 100).
    let store = await openStore();
    let sync = new UsageFederationSync(mockHost, store, {
      disableStartupScan: true,
      remoteSyncIntervalMs: 0,
      deltaPageLimit: 100,
    });
    const seedRes = await sync.syncSingleDevice(remoteDevice);
    assert.equal(seedRes.status, 'synced');
    const summaryBefore = await store.querySummary({ range: 'all' });
    assert.equal(summaryBefore.totals.callCount, 55);
    await sync.close();
    await store.close();

    // Switch remote node to Epoch 2 with deltaPageLimit = 1 (52 pages > 50-page round budget).
    activeEpoch = 'epoch-2';
    activeCalls = epoch2Calls;

    store = await openStore();
    sync = new UsageFederationSync(mockHost, store, {
      disableStartupScan: true,
      remoteSyncIntervalMs: 0,
      deltaPageLimit: 1,
    });
    const round1 = await sync.syncSingleDevice(remoteDevice);
    assert.equal(
      round1.status,
      'syncing',
      'must not publish synced before final page (hasMore=false)',
    );
    assert.equal(round1.pagesFetched, 50);

    const midState = await store.getDeviceSyncState(remoteDevice.id);
    assert.equal(midState?.status, 'syncing');
    assert.equal(
      midState?.nodeEpoch,
      'epoch-1',
      'committed nodeEpoch must stay at epoch-1 until complete',
    );
    assert.equal(midState?.pendingEpoch, 'epoch-2');
    assert.equal(
      midState?.pendingCursor,
      49,
      'page 1 detected epoch change from cursor>0 and restarted at 0, fetching 49 calls',
    );
    assert.ok((midState?.reconcileGeneration ?? 0) > 0);
    await sync.close();
    await store.close();

    // Simulate process restart with a brand-new store & federation instance.
    store = await openStore();
    sync = new UsageFederationSync(mockHost, store, {
      disableStartupScan: true,
      remoteSyncIntervalMs: 0,
      deltaPageLimit: 1,
    });
    const round2 = await sync.syncSingleDevice(remoteDevice);
    assert.equal(round2.status, 'synced');
    assert.equal(
      round2.pagesFetched,
      3,
      'should resume from pendingCursor=49 and fetch final 3 calls',
    );

    const finalState = await store.getDeviceSyncState(remoteDevice.id);
    assert.equal(finalState?.status, 'synced');
    assert.equal(finalState?.nodeEpoch, 'epoch-2');
    assert.equal(finalState?.pendingEpoch, null);
    assert.equal(finalState?.pendingCursor, 0);
    assert.equal(
      finalState?.reconcileGeneration,
      midState?.reconcileGeneration,
      'monotonic reconcile_generation high-water mark must be preserved after commit, never reset to 0',
    );

    const exported = await store.queryCallsForExport({ range: 'all' }, {}, 200);
    assert.equal(exported.length, 52, 'all 3 stale calls from epoch-1 must be 100% pruned');
    assert.ok(!exported.some((c) => c.callKey.includes('call-stale-')));

    const summaryAfter = await store.querySummary({ range: 'all' });
    assert.equal(summaryAfter.totals.callCount, 52);
    assert.equal(summaryAfter.totals.inputTokens, 52 * 100);
    await sync.close();
    await store.close();
  });
}

// ============================================================================
// E15 (P1-9): In-place truncation + full=true rescan + inode replacement + error visibility
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`E15 [${backend}]: in-place truncation + full=true rescan + inode replacement removes deleted calls atomically`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-e15-${backend}-`));
    const claudeRoot = join(dir, 'claude-home');
    const projDir = join(claudeRoot, 'projects', 'demo');
    await mkdir(projDir, { recursive: true });
    const logFile = join(projDir, 'sess-e15.jsonl');

    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store: UsageStoreLike =
      backend === 'sqlite'
        ? new UsageStore(join(dir, 'state'))
        : (() => new PostgresUsageStore(makeDirectPluginDb(pg!, 'usage_e15')))();
    if (store instanceof PostgresUsageStore) await store.init();

    t.after(async () => {
      await store.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const roots: PluginRuntimeRoot[] = [
      {
        agent: 'claude',
        label: 'Claude',
        sourcePrefix: 'claude.e15',
        rootDir: claudeRoot,
        identityNamespace: 'claude',
      },
    ];
    const resolver = new ProjectKeyResolver();
    const scanOnce = (full = false) =>
      scanRuntimeRootsIntoStore({
        store,
        roots,
        deviceId: 'local',
        providersById: new Map(),
        sessionProviderById: new Map(),
        projectResolver: resolver,
        full,
      });

    // 1. Initial scan with Call A (100 in) + Call B (200 in).
    const lineA = makeClaudeLine('msg-A', 100, 10) + '\n';
    const lineB = makeClaudeLine('msg-B', 200, 20) + '\n';
    await writeFile(logFile, lineA + lineB, 'utf8');
    await scanOnce(false);
    let summary = await store.querySummary({ range: 'all' });
    assert.equal(summary.totals.callCount, 2);
    assert.equal(summary.totals.inputTokens, 300);

    // 2. In-place truncate to keep only Call A, then run full=true rescan.
    await truncate(logFile, Buffer.byteLength(lineA, 'utf8'));
    const fullRes = await scanOnce(true);
    assert.equal(fullRes.updatedFiles, 1);
    summary = await store.querySummary({ range: 'all' });
    assert.equal(summary.totals.callCount, 1, 'deleted Call B must not survive full=true rescan');
    assert.equal(summary.totals.inputTokens, 100);
    const exportedAfterTrunc = await store.queryCallsForExport({ range: 'all' }, {}, 100);
    assert.equal(exportedAfterTrunc.length, 1);
    assert.ok(exportedAfterTrunc[0]!.callKey.includes('msg-A'));

    // 3. Inode replacement (write temp file with Call C and atomic rename), incremental scan (full=false).
    const lineC = makeClaudeLine('msg-C', 450, 50) + '\n';
    const tempFile = join(projDir, 'sess-e15.jsonl.tmp');
    await writeFile(tempFile, lineC, 'utf8');
    await rename(tempFile, logFile);
    await scanOnce(false);
    summary = await store.querySummary({ range: 'all' });
    assert.equal(summary.totals.callCount, 1);
    assert.equal(summary.totals.inputTokens, 450);
    const exportedAfterInode = await store.queryCallsForExport({ range: 'all' }, {}, 100);
    assert.equal(exportedAfterInode.length, 1);
    assert.ok(exportedAfterInode[0]!.callKey.includes('msg-C'));

    // 4. Error visibility (B3 + E6): corrupt JSONL during full=true rescan MUST NOT wipe valid
    // history or advance watermark, and MUST report failedFiles >= 1.
    const wmBeforeCorrupt = await store.getWatermark(logFile);
    assert.ok(wmBeforeCorrupt);
    await writeFile(logFile, '{"type":"assistant","message":{"usage":BROKEN_JSON}}\n', 'utf8');
    const corruptRes = await scanOnce(true);
    assert.equal(corruptRes.failedFiles, 1, 'corrupt JSONL must increment failedFiles');
    assert.equal(
      corruptRes.updatedFiles,
      0,
      'corrupt JSONL must not commit destructive replacement',
    );
    summary = await store.querySummary({ range: 'all' });
    assert.equal(
      summary.totals.callCount,
      1,
      'valid Call C history must survive corrupt full=true rescan intact',
    );
    assert.equal(summary.totals.inputTokens, 450);
    const wmAfterCorrupt = await store.getWatermark(logFile);
    assert.deepEqual(
      wmAfterCorrupt,
      wmBeforeCorrupt,
      'watermark must remain unchanged on corrupt scan',
    );

    // 5. Incomplete trailing line (valid JSON object prefix without trailing newline) is NOT
    // treated as corrupt; existing completed lines parse cleanly and trailing half-line waits.
    await writeFile(logFile, lineC + '{"type":"assistant","message":{"id":"in-progress"', 'utf8');
    const halfLineRes = await scanOnce(true);
    assert.equal(halfLineRes.failedFiles ?? 0, 0);
    assert.equal(halfLineRes.updatedFiles, 1);
    summary = await store.querySummary({ range: 'all' });
    assert.equal(summary.totals.callCount, 1);
    assert.equal(summary.totals.inputTokens, 450);
  });
}

// ============================================================================
// E19 (P1-13): Stale list RPC & failed refresh must never overwrite newer snapshot
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`E19 [${backend}]: late list RPC and late failed refresh never overwrite newer refresh snapshot (O(K) batch)`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-e19-${backend}-`));
    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store: QuotaMirrorStore =
      backend === 'sqlite'
        ? new QuotaStore(dir)
        : (() => new PostgresQuotaStore(makeDirectPluginDb(pg!, 'public')))();
    if (store instanceof PostgresQuotaStore) await store.init();

    t.after(async () => {
      await store.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const t1 = '2026-12-26T10:00:00.000Z';
    const t2 = '2026-12-26T10:05:00.000Z';
    const t3 = '2026-12-26T10:10:00.000Z';
    let clockMs = Date.parse(t1);

    const device: PierPluginDeviceInfo = {
      id: 'node-e19',
      name: 'Node E19',
      role: 'node',
      local: false,
      online: true,
      ownerId: 'owner-1',
      platform: 'linux/x64',
      lastSeen: t1,
      capabilities: { pluginCall: true },
      plugins: [
        {
          id: 'usage',
          version: '1.0.0',
          methods: ['usage.quota.list', 'usage.quota.read', 'usage.quota.refresh'],
        },
      ],
    };

    let releaseSlowList!: () => void;
    const slowListGate = new Promise<void>((resolve) => {
      releaseSlowList = resolve;
    });
    let releaseFailedRefresh!: () => void;
    const failedRefreshGate = new Promise<void>((resolve) => {
      releaseFailedRefresh = resolve;
    });

    let refreshMode: 't2-success' | 'hang-then-fail' | 't3-success' = 't2-success';
    let readSnapshotTime = t1;

    const host = {
      captureSubject: () => ({ id: 'admin-1', role: 'admin' }),
      getRequestPrincipal: () => ({ id: 'admin-1', role: 'admin' }),
      authorizeResource: async () => true,
      listDevices: async () => [device],
      callDevicePlugin: async (_deviceId: string, _pluginId: string, method: string) => {
        if (method === 'usage.quota.list') {
          await slowListGate;
          const v = makeQuotaView({ deviceId: device.id, observedAt: t1, usedPercent: 10 });
          return {
            version: 1,
            deviceId: device.id,
            sources: [v.target.sourceBindingId],
            views: [v],
          };
        }
        if (method === 'usage.quota.read') {
          const v = makeQuotaView({
            deviceId: device.id,
            observedAt: readSnapshotTime,
            usedPercent: readSnapshotTime === t1 ? 10 : 50,
          });
          return {
            version: 1,
            deviceId: device.id,
            sources: [v.target.sourceBindingId],
            views: [v],
          };
        }
        if (method === 'usage.quota.refresh') {
          if (refreshMode === 't2-success') {
            const v = makeQuotaView({ deviceId: device.id, observedAt: t2, usedPercent: 50 });
            return {
              version: 1,
              deviceId: device.id,
              sources: [v.target.sourceBindingId],
              views: [v],
            };
          }
          if (refreshMode === 'hang-then-fail') {
            await failedRefreshGate;
            throw new Error('simulated upstream timeout');
          }
          const v = makeQuotaView({ deviceId: device.id, observedAt: t3, usedPercent: 80 });
          return {
            version: 1,
            deviceId: device.id,
            sources: [v.target.sourceBindingId],
            views: [v],
          };
        }
        throw new Error(`unexpected method ${method}`);
      },
      log() {},
    } as unknown as PierPluginServerHost;

    const federation = new QuotaFederation(host, store, () => clockMs);

    // 1. Start slow `list` RPC at T1 (will resolve with T1 snapshot later).
    const slowListPromise = federation.list({});

    // 2. While `list` is in-flight, advance clock and run a successful `refresh` producing T2 (50%).
    clockMs = Date.parse(t2);
    const targetParams = {
      version: 1 as const,
      deviceId: device.id,
      sourceBindingId: 'claude.0123456789abcdef01234567',
      owner: { kind: 'runtime' as const, agent: 'claude' },
    };
    const refreshedT2 = await federation.refresh({}, targetParams);
    assert.equal(refreshedT2.current.kind, 'available');
    assert.equal(refreshedT2.current.snapshot.observedAt, t2);

    // 3. Release the earlier `list` RPC returning T1 (10%).
    releaseSlowList();
    const listResult = await slowListPromise;
    const listedView = listResult.devices[0]?.views[0];
    assert.equal(listedView?.current.kind, 'available');
    assert.equal(
      listedView?.current.snapshot.observedAt,
      t2,
      'late list RPC must not regress returned or stored snapshot from T2 to T1',
    );
    const storedAfterList = await store.readDevice(device.id);
    assert.equal(storedAfterList[0]?.current.kind, 'available');
    assert.equal(storedAfterList[0]?.current.snapshot.observedAt, t2);

    // 4. Start Refresh A (reads T2 baseline, then hangs and will fail), meanwhile Refresh B succeeds with T3 (80%).
    readSnapshotTime = t2;
    refreshMode = 'hang-then-fail';
    const failingRefreshPromise = federation.refresh({}, targetParams);
    await delay(20);

    clockMs = Date.parse(t3);
    refreshMode = 't3-success';
    const refreshedT3 = await federation.refresh({}, targetParams);
    assert.equal(refreshedT3.current.kind, 'available');
    assert.equal(refreshedT3.current.snapshot.observedAt, t3);

    // 5. Release failing Refresh A — it must NOT overwrite T3 with stale T2 baseline!
    releaseFailedRefresh();
    const failedOutcome = await failingRefreshPromise;
    assert.equal(failedOutcome.current.kind, 'available');
    assert.equal(failedOutcome.current.snapshot.observedAt, t3);

    const storedAfterFailure = await store.readDevice(device.id);
    assert.equal(storedAfterFailure[0]?.current.kind, 'available');
    assert.equal(
      storedAfterFailure[0]?.current.snapshot.observedAt,
      t3,
      'late failed refresh must never overwrite newer T3 snapshot with stale baseline',
    );

    // 6. Verify O(K) batch replaceDevice handles 40 targets cleanly.
    const bulkViews = Array.from({ length: 40 }, (_, i) =>
      makeQuotaView({
        deviceId: 'bulk-node',
        sourceBindingId: `claude.${i.toString(16).padStart(24, '0')}`,
        scopeId: `scope-${i}`,
        observedAt: t3,
        usedPercent: i,
      }),
    );
    await store.replaceDevice('bulk-node', bulkViews);
    const readBulk = await store.readDevice('bulk-node');
    assert.equal(readBulk.length, 40);
  });
}

// ============================================================================
// E22 (P2-1): Unified deadline & AbortSignal cancellation across RuntimeBroker
// ============================================================================
test(
  'E22: readQuota unified deadline and AbortSignal cancel propagate across RuntimeBroker with zero orphan reads',
  { skip: process.platform === 'win32', timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-e22-broker-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    const abortMarker = join(root, 'quota-aborted.txt');
    const modulePath = join(root, 'slow-quota-runtime.mjs');

    await writeFile(
      modulePath,
      `import { appendFileSync } from 'node:fs';
const root = ${JSON.stringify(root)};
const abortMarker = ${JSON.stringify(abortMarker)};
export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'slow-quota',
  label: 'Slow Quota Runtime',
  create() {
    return {
      source: root,
      adapter: {
        agent: 'slow-quota',
        quotaCapabilities: { passive: true, active: 'supported' },
        async list() { return []; },
        async lookup(id) {
          return { nativeId: id, cwd: root, title: id, updatedAt: new Date().toISOString() };
        },
        async read(id) {
          return {
            session: { nativeId: id, cwd: root, title: id, updatedAt: new Date().toISOString() },
            access: { mode: 'reply' },
            messages: [],
          };
        },
        async send(id) {
          return { nativeId: id };
        },
        async quotaScope() {
          return { quotaScopeId: 'scope-e22', accountGeneration: 'gen-1' };
        },
        async readQuota(options) {
          return await new Promise((resolve, reject) => {
            const onAbort = () => {
              appendFileSync(abortMarker, 'aborted\\n', 'utf8');
              clearTimeout(timer);
              reject(new Error('quota_aborted_in_broker'));
            };
            if (options?.signal?.aborted) {
              onAbort();
              return;
            }
            options?.signal?.addEventListener('abort', onAbort, { once: true });
            const timer = setTimeout(() => {
              options?.signal?.removeEventListener('abort', onAbort);
              resolve({ kind: 'unavailable', reason: 'not-observed' });
            }, 10_000);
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
    const daemonQuotaStore = new DaemonQuotaStore(state);
    const env = { PATH: process.env.PATH, HOME: root, PIER_STATE_DIR: state };
    let client: RuntimeBrokerClient | undefined;

    t.after(async () => {
      await client?.detachForShutdown().catch(() => undefined);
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
      daemonQuotaStore.close();
      journal.close();
      events.close();
      await rm(root, { recursive: true, force: true });
    });

    const socket = await openOrLaunchBrokerSocket(brokerEntry, { stateDir: state, env });
    client = new RuntimeBrokerClient(socket, {
      stateDir: state,
      env,
      journal: asJournalStorage(journal),
      events: asEventStorage(events),
      providers,
      servers: () => ({}),
    });
    await client.attach();
    assert.equal(
      client.bindings.length,
      1,
      `expected slow-quota binding to load; failures=${JSON.stringify(client.runtimeFailures)}`,
    );

    const service = new PierService(client.bindings, () => true);
    const quotaService = new DeviceQuotaService({
      deviceId: 'dev-e22',
      service,
      store: daemonQuotaStore,
      providers: {
        list: () => [],
        capabilities: () => ({ passive: false, active: 'unsupported' }),
        scope: async () => undefined,
        read: async () => ({ kind: 'unavailable', reason: 'unsupported' }),
      },
      timeoutMs: 10_000,
    });

    // 1. Unified deadline on list() (150ms < 10s inner timeout) cancels broker readQuota promptly.
    const started = performance.now();
    await assert.rejects(
      () => quotaService.list({ timeoutMs: 150 }),
      (err: unknown) => {
        assert.ok(
          err instanceof Error && /timeout|abort/i.test(`${err.name} ${err.message}`),
          `expected timeout/abort error, got: ${String(err)}`,
        );
        return true;
      },
    );
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2_500, `expected prompt deadline abort, got ${elapsed.toFixed(0)}ms`);

    // Wait briefly for broker-side abort listener to flush marker.
    const deadline1 = Date.now() + 3_000;
    while (!existsSync(abortMarker) && Date.now() < deadline1) {
      await delay(25);
    }
    assert.ok(existsSync(abortMarker), 'broker adapter must receive AbortSignal on list deadline');
    assert.ok(readFileSync(abortMarker, 'utf8').trim().split('\n').length >= 1);

    // 2. Explicit external AbortController on binding.readQuota propagates cancel over broker IPC.
    const countBefore = readFileSync(abortMarker, 'utf8').trim().split('\n').length;
    const ac = new AbortController();
    const binding = client.bindings[0]!;
    const callPromise = binding.adapter.readQuota!({ mode: 'refresh', signal: ac.signal });
    await delay(50);
    ac.abort(new Error('manual_cancel'));
    await assert.rejects(() => callPromise, /manual_cancel|abort/i);

    const deadline2 = Date.now() + 3_000;
    while (
      readFileSync(abortMarker, 'utf8').trim().split('\n').length <= countBefore &&
      Date.now() < deadline2
    ) {
      await delay(25);
    }
    assert.ok(
      readFileSync(abortMarker, 'utf8').trim().split('\n').length > countBefore,
      'broker adapter must abort in-flight readQuota when client AbortSignal fires',
    );
  },
);
