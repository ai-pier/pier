import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { PierEvent } from '@ai-pier/core';
import type { PierPluginServerHost, PluginRuntimeRoot } from '@ai-pier/core/plugin';
import { UsageCollector } from '../src/collector.ts';
import { UsageStore } from '../src/store.ts';
import type { StoredDeviceSyncState, UsageStoreLike } from '../src/store-types.ts';

function makeEvent(type: PierEvent['type']): PierEvent {
  return {
    cursor: 1,
    sessionId: 'device.remote-1.codex.sess-1',
    agent: 'codex',
    observedAt: new Date().toISOString(),
    source: 'snapshot',
    type,
  };
}

interface MockHostControls {
  host: PierPluginServerHost;
  setRoots(roots: PluginRuntimeRoot[]): void;
  setListRootsError(error: Error | undefined): void;
  emitEvent(event: PierEvent): void;
  logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }>;
  counts: {
    listSessions: number;
    listProviders: number;
    listDevices: number;
  };
}

function createMockHost(
  stateDir: string,
  initialRoots: PluginRuntimeRoot[] = [],
): MockHostControls {
  let roots = [...initialRoots];
  let listRootsError: Error | undefined;
  const listeners = new Set<(event: PierEvent, meta: { cwd: string }) => void>();
  const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const counts = {
    listSessions: 0,
    listProviders: 0,
    listDevices: 0,
  };

  const unsupported = (name: string) => () => {
    throw new Error(`Unexpected host call in collector unit test: ${name}`);
  };

  const host: PierPluginServerHost = {
    stateDir,
    options: {},
    workspace: unsupported('workspace'),
    onWorkspaceChange: unsupported('onWorkspaceChange'),
    captureSubject: unsupported('captureSubject'),
    requestAs: unsupported('requestAs'),
    watchEvents: unsupported('watchEvents'),
    registerAgentTool: unsupported('registerAgentTool'),
    registerRoutes: unsupported('registerRoutes'),
    registerWebSocket: unsupported('registerWebSocket'),
    issueStreamTicket: unsupported('issueStreamTicket'),
    consumeStreamTicket: unsupported('consumeStreamTicket'),
    async listDevices() {
      counts.listDevices += 1;
      return [
        {
          id: 'hub-local',
          name: 'Pure Hub',
          role: 'hub',
          local: true,
          online: true,
          plugins: [],
          capabilities: {},
        },
      ];
    },
    getWorkspaceRole: unsupported('getWorkspaceRole'),
    callDevicePlugin: unsupported('callDevicePlugin'),
    openDeviceStream: unsupported('openDeviceStream'),
    getRequestPrincipal: unsupported('getRequestPrincipal'),
    authorizeResource: unsupported('authorizeResource'),
    authorizeSession: unsupported('authorizeSession'),
    listSessionsForRequest: unsupported('listSessionsForRequest'),
    listProviders() {
      counts.listProviders += 1;
      return [];
    },
    listRuntimeRoots() {
      if (listRootsError) throw listRootsError;
      return [...roots];
    },
    registerAttentionProvider: unsupported('registerAttentionProvider'),
    emitPluginEvent: unsupported('emitPluginEvent'),
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onHumanSend: unsupported('onHumanSend'),
    onHumanSendLifecycle: unsupported('onHumanSendLifecycle'),
    readOperation: unsupported('readOperation'),
    onSessionCreated: unsupported('onSessionCreated'),
    registerCreatePromptContributor: unsupported('registerCreatePromptContributor'),
    registerSendPromptContributor: unsupported('registerSendPromptContributor'),
    notifyWorkspaceChange: unsupported('notifyWorkspaceChange'),
    async listSessions() {
      counts.listSessions += 1;
      return { sessions: [], issues: [] };
    },
    readSession: unsupported('readSession'),
    readSessionConfiguration: unsupported('readSessionConfiguration'),
    creationCapabilities: unsupported('creationCapabilities'),
    permissionModes: unsupported('permissionModes'),
    sendSystemMessage: unsupported('sendSystemMessage'),
    createSession: unsupported('createSession'),
    log(level, msg, fields) {
      logs.push({ level, msg, fields });
    },
  };

  return {
    host,
    setRoots(next) {
      roots = [...next];
    },
    setListRootsError(error) {
      listRootsError = error;
    },
    emitEvent(event) {
      for (const listener of [...listeners]) {
        listener(event, { cwd: '/remote/workspace' });
      }
    },
    logs,
    counts,
  };
}

function createSpiedStore(inner: UsageStore): {
  store: UsageStoreLike;
  counts: {
    getDeviceSyncState: number;
    getNodeStatusSnapshot: number;
    upsertDeviceSyncState: number;
    setMeta: number;
  };
} {
  const counts = {
    getDeviceSyncState: 0,
    getNodeStatusSnapshot: 0,
    upsertDeviceSyncState: 0,
    setMeta: 0,
  };

  const store: UsageStoreLike = {
    close: () => inner.close(),
    setMeta: (key, value) => {
      counts.setMeta += 1;
      return inner.setMeta(key, value);
    },
    getMeta: (key) => inner.getMeta(key),
    getEpoch: () => inner.getEpoch(),
    bumpEpoch: () => inner.bumpEpoch(),
    getLatestSyncSeq: () => inner.getLatestSyncSeq(),
    getNodeStatusSnapshot: () => {
      counts.getNodeStatusSnapshot += 1;
      return inner.getNodeStatusSnapshot();
    },
    queryDelta: (opts) => inner.queryDelta(opts),
    upsertDeviceSyncState: (state: StoredDeviceSyncState) => {
      counts.upsertDeviceSyncState += 1;
      return inner.upsertDeviceSyncState(state);
    },
    getDeviceSyncState: (deviceId) => {
      counts.getDeviceSyncState += 1;
      return inner.getDeviceSyncState(deviceId);
    },
    listDeviceSyncStates: () => inner.listDeviceSyncStates(),
    listHistoricalDeviceIds: () => inner.listHistoricalDeviceIds(),
    queryDevice30dTotals: (opts) => inner.queryDevice30dTotals(opts),
    getWatermark: (filePath) => inner.getWatermark(filePath),
    saveWatermark: (wm) => inner.saveWatermark(wm),
    resetAllWatermarks: () => inner.resetAllWatermarks(),
    deleteCallsBySourceFile: (sourceFile, sourceKind) =>
      inner.deleteCallsBySourceFile(sourceFile, sourceKind),
    commitFileScan: (commitInput) => inner.commitFileScan(commitInput),
    allocateReconcileGeneration: () => inner.allocateReconcileGeneration(),
    beginDeviceEpochReconcile: (d, g, s) => inner.beginDeviceEpochReconcile(d, g, s),
    commitDeviceEpochReconcile: (d, g, s) => inner.commitDeviceEpochReconcile(d, g, s),
    pruneDeviceCallsExcept: (deviceId, keepCallKeys) =>
      inner.pruneDeviceCallsExcept(deviceId, keepCallKeys),
    deleteCallsByDevice: (deviceId) => inner.deleteCallsByDevice(deviceId),
    upsertCalls: (records, opts) => inner.upsertCalls(records, opts),
    pruneRetention: (nowMs, opts) => inner.pruneRetention(nowMs, opts),
    querySummary: (query, opts) => inner.querySummary(query, opts),
    queryTimeseries: (query, opts) => inner.queryTimeseries(query, opts),
    querySession: (sessionId, opts) => inner.querySession(sessionId, opts),
    querySessions: (query, opts) => inner.querySessions(query, opts),
    queryChannels: (opts) => inner.queryChannels(opts),
    queryCallsForExport: (query, opts, limit) => inner.queryCallsForExport(query, opts, limit),
  };

  return { store, counts };
}

test('pure Hub with zero local roots skips event-triggered scans and avoids repeated listSessions/snapshot/upsert writes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-collector-hub-'));
  const inner = new UsageStore(dir);
  const { store, counts: storeCounts } = createSpiedStore(inner);
  const mock = createMockHost(dir, []);
  const collector = new UsageCollector(mock.host, store, {
    debounceMs: 15,
    pollIntervalMs: 30,
    disableStartupScan: false,
  });

  t.after(async () => {
    await collector.close();
    inner.close();
    await rm(dir, { recursive: true, force: true });
  });

  collector.start();

  // Wait for startup scan to persist the initial local empty device_sync_state once.
  const deadline = Date.now() + 2000;
  while (storeCounts.upsertDeviceSyncState === 0 && Date.now() < deadline) {
    await delay(10);
  }
  assert.equal(
    storeCounts.upsertDeviceSyncState,
    1,
    'startup should persist local empty state once',
  );
  assert.equal(storeCounts.getNodeStatusSnapshot, 1);
  assert.equal(storeCounts.setMeta, 1);
  assert.equal(mock.counts.listSessions, 0, 'zero-root startup must never call host.listSessions');
  assert.equal(mock.counts.listProviders, 0, 'zero-root startup must not call host.listProviders');

  const initialState = inner.getDeviceSyncState('hub-local');
  assert.ok(initialState);
  assert.equal(initialState.isLocal, true);
  assert.equal(initialState.status, 'local');
  assert.equal(initialState.filesTracked, 0);
  assert.deepEqual(initialState.runtimesScanned, []);

  // Burst remote events while roots remain empty -> must not trigger scans or DB writes.
  const lookupsBeforeBurst = storeCounts.getDeviceSyncState;
  for (let i = 0; i < 20; i += 1) {
    mock.emitEvent(makeEvent('session.updated'));
    mock.emitEvent(makeEvent('turn.completed'));
  }

  // Let several 30ms poll intervals and 15ms debounce windows elapse.
  await delay(120);

  assert.equal(
    mock.counts.listSessions,
    0,
    'polls & events with zero roots must skip listSessions',
  );
  assert.equal(
    storeCounts.getNodeStatusSnapshot,
    1,
    'short-circuited polls must not re-scan usage_calls via getNodeStatusSnapshot',
  );
  assert.equal(
    storeCounts.upsertDeviceSyncState,
    1,
    'short-circuited polls must not re-write device_sync_state',
  );
  assert.equal(
    storeCounts.setMeta,
    1,
    'short-circuited polls must not re-write usage_meta.last_scan_at',
  );
  assert.ok(
    storeCounts.getDeviceSyncState > lookupsBeforeBurst,
    'poll loop should still check persisted sync state',
  );

  // Explicit full rescan under zero roots still avoids host.listSessions() while refreshing state.
  const fullRes = await collector.scan({ full: true });
  assert.equal(fullRes.scannedFiles, 0);
  assert.equal(
    mock.counts.listSessions,
    0,
    'full rescan with zero roots must still skip listSessions',
  );
  assert.equal(storeCounts.upsertDeviceSyncState, 2);
});

test('UsageCollector automatically resumes scanning when a local runtime root is dynamically added', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-collector-dynamic-'));
  const claudeRoot = join(dir, 'claude-home');
  const claudeFile = join(claudeRoot, 'projects', 'demo', 'sess-1.jsonl');
  await mkdir(join(claudeRoot, 'projects', 'demo'), { recursive: true });
  await writeFile(
    claudeFile,
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-1',
      cwd: dir,
      timestamp: new Date().toISOString(),
      message: {
        id: 'msg_dynamic_1',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 120, output_tokens: 80, cache_read_input_tokens: 400 },
      },
    }) + '\n',
  );

  const inner = new UsageStore(dir);
  const { store, counts: storeCounts } = createSpiedStore(inner);
  const mock = createMockHost(dir, []);
  const collector = new UsageCollector(mock.host, store, {
    debounceMs: 20,
    pollIntervalMs: 0,
    disableStartupScan: true,
  });

  t.after(async () => {
    await collector.close();
    inner.close();
    await rm(dir, { recursive: true, force: true });
  });

  collector.start();

  // First empty scan persists empty state once; second scan short-circuits.
  await collector.scan();
  await collector.scan();
  assert.equal(mock.counts.listSessions, 0);
  assert.equal(storeCounts.upsertDeviceSyncState, 1);

  // Emitting session.updated with zero roots does not wake a scan.
  mock.emitEvent(makeEvent('session.updated'));
  await delay(50);
  assert.equal(storeCounts.getDeviceSyncState, 2, 'zero-root event must not schedule a scan');

  // Dynamically mount a local Claude root and emit session.updated -> scan wakes up automatically!
  mock.setRoots([
    {
      agent: 'claude',
      label: 'Claude Code',
      sourcePrefix: 'claude.local',
      rootDir: claudeRoot,
      identityNamespace: 'claude',
    },
  ]);
  mock.emitEvent(makeEvent('session.updated'));

  const deadline = Date.now() + 2000;
  while (storeCounts.upsertDeviceSyncState < 2 && Date.now() < deadline) {
    await delay(10);
  }

  assert.equal(storeCounts.upsertDeviceSyncState, 2, 'event after mounting root must trigger scan');
  assert.equal(mock.counts.listSessions, 1, 'non-empty roots must build session provider map');

  const populatedState = inner.getDeviceSyncState('hub-local');
  assert.equal(populatedState?.filesTracked, 1);
  assert.deepEqual(populatedState?.runtimesScanned, ['claude']);
  assert.equal(populatedState?.callsSyncedTotal, 1);

  // Removing all roots updates device_sync_state back to empty once without listSessions, then short-circuits again.
  mock.setRoots([]);
  const afterRemoval1 = await collector.scan();
  assert.equal(afterRemoval1.scannedFiles, 0);
  assert.equal(mock.counts.listSessions, 1, 'transition back to zero roots must skip listSessions');
  assert.equal(storeCounts.upsertDeviceSyncState, 3);
  const emptyAgain = inner.getDeviceSyncState('hub-local');
  assert.equal(emptyAgain?.filesTracked, 0);
  assert.deepEqual(emptyAgain?.runtimesScanned, []);

  const snapshotsBeforeShortCircuit = storeCounts.getNodeStatusSnapshot;
  await collector.scan();
  assert.equal(storeCounts.upsertDeviceSyncState, 3, 'subsequent zero-root scan short-circuits');
  assert.equal(storeCounts.getNodeStatusSnapshot, snapshotsBeforeShortCircuit);
});

test('removing the last root runs one event-driven transition scan to persist empty state, then short-circuits', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-collector-last-root-'));
  const claudeRoot = join(dir, 'claude-home');
  await mkdir(join(claudeRoot, 'projects', 'demo'), { recursive: true });
  await writeFile(
    join(claudeRoot, 'projects', 'demo', 'sess-1.jsonl'),
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-1',
      cwd: dir,
      timestamp: new Date().toISOString(),
      message: {
        id: 'msg_last_root_1',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 50, output_tokens: 25 },
      },
    }) + '\n',
  );

  const inner = new UsageStore(dir);
  const { store, counts: storeCounts } = createSpiedStore(inner);
  const mock = createMockHost(dir, [
    {
      agent: 'claude',
      label: 'Claude Code',
      sourcePrefix: 'claude.local',
      rootDir: claudeRoot,
      identityNamespace: 'claude',
    },
  ]);
  const collector = new UsageCollector(mock.host, store, {
    debounceMs: 15,
    pollIntervalMs: 0,
    disableStartupScan: true,
  });

  t.after(async () => {
    await collector.close();
    inner.close();
    await rm(dir, { recursive: true, force: true });
  });

  collector.start();
  await collector.scan();
  assert.equal(inner.getDeviceSyncState('hub-local')?.filesTracked, 1);
  assert.equal(storeCounts.upsertDeviceSyncState, 1);

  // Remove the last root and fire only an event (no explicit scan() call).
  mock.setRoots([]);
  mock.emitEvent(makeEvent('session.updated'));

  const deadline = Date.now() + 2000;
  while (storeCounts.upsertDeviceSyncState < 2 && Date.now() < deadline) {
    await delay(10);
  }
  assert.equal(
    storeCounts.upsertDeviceSyncState,
    2,
    'event after removing last root must execute one transition scan to clear persisted state',
  );
  const cleared = inner.getDeviceSyncState('hub-local');
  assert.equal(cleared?.filesTracked, 0);
  assert.deepEqual(cleared?.runtimesScanned, []);

  // Subsequent zero-root events must now short-circuit without scheduling another scan.
  const lookupsAfterClear = storeCounts.getDeviceSyncState;
  mock.emitEvent(makeEvent('session.updated'));
  await delay(50);
  assert.equal(storeCounts.getDeviceSyncState, lookupsAfterClear);
  assert.equal(storeCounts.upsertDeviceSyncState, 2);
});

test('concurrent full scans serialize strictly and close() prevents post-close writes and waiting scans', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-collector-full-race-'));
  const inner = new UsageStore(dir);
  const { store, counts: storeCounts } = createSpiedStore(inner);
  const mock = createMockHost(dir, []);

  let activeExecutions = 0;
  let peakExecutions = 0;
  let blockGate: (() => void) | undefined;
  let holdSnapshot = false;

  const origGetSnapshot = store.getNodeStatusSnapshot;
  store.getNodeStatusSnapshot = async () => {
    activeExecutions += 1;
    peakExecutions = Math.max(peakExecutions, activeExecutions);
    try {
      if (holdSnapshot) {
        await new Promise<void>((resolve) => {
          blockGate = resolve;
        });
      } else {
        await delay(15);
      }
      return await origGetSnapshot();
    } finally {
      activeExecutions -= 1;
    }
  };

  const collector = new UsageCollector(mock.host, store, {
    debounceMs: 15,
    pollIntervalMs: 0,
    disableStartupScan: true,
  });

  t.after(async () => {
    blockGate?.();
    await collector.close();
    inner.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Launch 3 concurrent full scans: they must run strictly one at a time.
  const [r1, r2, r3] = await Promise.all([
    collector.scan({ full: true }),
    collector.scan({ full: true }),
    collector.scan({ full: true }),
  ]);
  assert.equal(r1.scannedFiles, 0);
  assert.equal(r2.scannedFiles, 0);
  assert.equal(r3.scannedFiles, 0);
  assert.equal(peakExecutions, 1, 'concurrent full scans must never overlap execution');
  assert.equal(storeCounts.upsertDeviceSyncState, 3);

  // Now hold one scan inside getNodeStatusSnapshot, queue a waiting full scan, then close().
  holdSnapshot = true;
  const inFlight = collector.scan({ full: true });
  await delay(10);
  const waitingFull = collector.scan({ full: true });
  const closePromise = collector.close();
  blockGate?.();
  await Promise.all([inFlight, waitingFull, closePromise]);

  // Neither the aborted in-flight scan nor the waiting full scan may write after close().
  assert.equal(
    storeCounts.upsertDeviceSyncState,
    3,
    'close() must prevent aborted and waiting scans from writing device_sync_state',
  );
});

test('resolveRoots() throwing inside debounced timer is caught and logged without uncaughtException', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-collector-roots-err-'));
  const inner = new UsageStore(dir);
  const { store } = createSpiedStore(inner);
  const mock = createMockHost(dir, []);
  const collector = new UsageCollector(mock.host, store, {
    debounceMs: 15,
    pollIntervalMs: 0,
    disableStartupScan: true,
  });

  t.after(async () => {
    await collector.close();
    inner.close();
    await rm(dir, { recursive: true, force: true });
  });

  collector.start();

  // Trigger debounce timer while roots are healthy, then make host.listRuntimeRoots() throw before timer fires.
  mock.emitEvent(makeEvent('session.updated'));
  mock.setListRootsError(new Error('runtime registry unavailable'));
  await delay(50);

  assert.equal(
    mock.logs.some(
      (entry) =>
        entry.level === 'warn' &&
        entry.msg === 'pier.usage.event_scan_failed' &&
        String(entry.fields?.error).includes('runtime registry unavailable'),
    ),
    true,
    'debounced timer resolveRoots() failure must be logged via host.log warn',
  );

  // Also ensure direct onEvent throwing resolveRoots() is caught and logged cleanly.
  const countBefore = mock.logs.length;
  mock.emitEvent(makeEvent('turn.completed'));
  assert.ok(mock.logs.length > countBefore);
});
