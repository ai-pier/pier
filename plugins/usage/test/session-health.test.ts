import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import type { PierPluginServerHost, SessionHealthProvider } from '@ai-pier/core/plugin';
import { makeDirectPluginDb } from '../../../tests/helpers/plugin-db.ts';
import type { UsageCallRecord, UsageSessionResponse } from '../src/model.ts';
import { registerUsageServer } from '../src/server.ts';
import {
  SESSION_HEALTH_THRESHOLDS,
  detectCompactions,
  evaluateActiveContextDimension,
  evaluateCompactionDimension,
  evaluateDiskDimension,
  evaluateLifecycleDimension,
  evaluateSessionHealth,
  evaluateSessionHealthFromCalls,
  inferContextWindowTokens,
  withDiskSnapshot,
  type SessionHealthCallSample,
} from '../src/session-health.ts';
import {
  inferStorageKindFromSource,
  probeSessionDiskAsync,
  resolveAgyConversationDbPath,
} from '../src/session-health-disk.ts';
import { UsageStore } from '../src/store.ts';
import { PostgresUsageStore } from '../src/store-postgres.ts';

const MB = 1024 * 1024;
const BASE_TS = 1_800_000_000_000;

function makeCallRecord(
  over: Partial<UsageCallRecord> & Pick<UsageCallRecord, 'callKey' | 'sessionId'>,
): UsageCallRecord {
  const inputTokens = over.inputTokens ?? 1000;
  const outputTokens = over.outputTokens ?? 200;
  const cacheReadTokens = over.cacheReadTokens ?? 0;
  const cacheWriteTokens = over.cacheWriteTokens ?? 0;
  return {
    tsMs: BASE_TS,
    runtime: 'claude',
    channelId: 'native',
    channelKind: 'direct',
    rawModel: 'claude-sonnet-4-6',
    canonicalModel: 'claude-sonnet-4-6',
    deviceId: 'local',
    parentSessionId: null,
    projectKey: 'repo-a',
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite1hTokens: null,
    reasoningTokens: null,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    accuracy: 'exact',
    sourceKind: 'claude_jsonl',
    ...over,
  };
}

function makeSample(
  index: number,
  activeTokens: number,
  over: Partial<SessionHealthCallSample> = {},
): SessionHealthCallSample {
  return {
    callKey: `c-${index}`,
    tsMs: BASE_TS + index * 1000,
    runtime: 'claude',
    rawModel: 'claude-sonnet-4-6',
    canonicalModel: 'claude-sonnet-4-6',
    inputTokens: Math.min(2000, activeTokens),
    cacheReadTokens: Math.max(0, activeTokens - 2000),
    cacheWriteTokens: 0,
    ...over,
  };
}

test('activeContext thresholds cover 200k, Codex medium (221k-450k), and Agy large (>450k) windows', () => {
  // 200k tier (<= 220k)
  assert.equal(evaluateActiveContextDimension(79_999, 200_000).level, 'healthy');
  assert.equal(evaluateActiveContextDimension(80_000, 200_000).level, 'warn');
  assert.equal(evaluateActiveContextDimension(139_999, 220_000).level, 'warn');
  assert.equal(evaluateActiveContextDimension(140_000, 220_000).level, 'retire');

  // Medium-large tier (221k - 450k, e.g. Codex 272k)
  assert.equal(evaluateActiveContextDimension(119_999, 221_000).level, 'healthy');
  assert.equal(evaluateActiveContextDimension(120_000, 272_000).level, 'warn');
  assert.equal(evaluateActiveContextDimension(189_999, 450_000).level, 'warn');
  assert.equal(evaluateActiveContextDimension(190_000, 450_000).level, 'retire');

  // Ultra-large tier (> 450k, e.g. Agy 512k - 1M)
  assert.equal(evaluateActiveContextDimension(179_999, 451_000).level, 'healthy');
  assert.equal(evaluateActiveContextDimension(180_000, 512_000).level, 'warn');
  assert.equal(evaluateActiveContextDimension(319_999, 1_000_000).level, 'warn');
  assert.equal(evaluateActiveContextDimension(320_000, 1_000_000).level, 'retire');

  // Ratio precision and model/runtime window inference
  const dim = evaluateActiveContextDimension(100_000, 200_000);
  assert.equal(dim.ratio, 0.5);
  assert.equal(
    inferContextWindowTokens({ runtime: 'claude', canonicalModel: 'claude-sonnet-4-6' }),
    200_000,
  );
  assert.equal(
    inferContextWindowTokens({ runtime: 'claude', rawModel: 'claude-sonnet-4-6[1m]' }),
    1_000_000,
  );
  assert.equal(
    inferContextWindowTokens({ runtime: 'codex', canonicalModel: 'gpt-5-codex' }),
    272_000,
  );
  assert.equal(
    inferContextWindowTokens({ runtime: 'agy-app', canonicalModel: 'claude-sonnet-4-6' }),
    512_000,
  );
  assert.equal(
    inferContextWindowTokens({ runtime: 'agy', canonicalModel: 'gemini-2.5-pro' }),
    1_000_000,
  );
});

test('compaction thresholds distinguish standard vs large windows and post-compact floor creep', () => {
  // Standard window (<= 220k): warn >= 2, retire >= 3
  assert.equal(evaluateCompactionDimension({ count: 0, contextWindow: 200_000 }).level, 'healthy');
  assert.equal(evaluateCompactionDimension({ count: 1, contextWindow: 200_000 }).level, 'healthy');
  assert.equal(evaluateCompactionDimension({ count: 2, contextWindow: 200_000 }).level, 'warn');
  assert.equal(evaluateCompactionDimension({ count: 3, contextWindow: 200_000 }).level, 'retire');

  // Large window (> 220k): warn >= 2, retire >= 4
  assert.equal(evaluateCompactionDimension({ count: 2, contextWindow: 272_000 }).level, 'warn');
  assert.equal(evaluateCompactionDimension({ count: 3, contextWindow: 272_000 }).level, 'warn');
  assert.equal(evaluateCompactionDimension({ count: 4, contextWindow: 272_000 }).level, 'retire');
  assert.equal(evaluateCompactionDimension({ count: 3, contextWindow: 512_000 }).level, 'warn');
  assert.equal(evaluateCompactionDimension({ count: 4, contextWindow: 512_000 }).level, 'retire');

  // Post-compact floor drift triggers independently of count
  assert.equal(
    evaluateCompactionDimension({
      count: 1,
      postCompactFloorTokens: 39_999,
      contextWindow: 512_000,
    }).level,
    'healthy',
  );
  assert.equal(
    evaluateCompactionDimension({
      count: 1,
      postCompactFloorTokens: 40_000,
      contextWindow: 512_000,
    }).level,
    'warn',
  );
  assert.equal(
    evaluateCompactionDimension({
      count: 1,
      postCompactFloorTokens: 54_999,
      contextWindow: 512_000,
    }).level,
    'warn',
  );
  assert.equal(
    evaluateCompactionDimension({
      count: 1,
      postCompactFloorTokens: 55_000,
      contextWindow: 512_000,
    }).level,
    'retire',
  );
});

test('detectCompactions tracks sawtooth drops, Agy checkpoints without double-count, and ignores side-call dips', () => {
  // Standard Claude sawtooth with a transient 3k Haiku classifier dip in the middle
  const claudeCalls: SessionHealthCallSample[] = [
    makeSample(0, 30_000),
    makeSample(1, 95_000),
    makeSample(2, 160_000),
    makeSample(3, 3_000), // transient side-call dip
    makeSample(4, 165_000), // immediately rebounds -> not a compaction!
    makeSample(5, 38_000), // compaction #1
    makeSample(6, 110_000),
    makeSample(7, 162_000),
    makeSample(8, 56_000), // compaction #2 (floor creep to 56k)
  ];
  const claudeComp = detectCompactions(claudeCalls, 200_000);
  assert.equal(claudeComp.count, 2);
  assert.equal(claudeComp.postCompactFloorTokens, 56_000);

  // Agy with explicit CHECKPOINT step followed by drop -> single compaction (no double count)
  const agyCalls: SessionHealthCallSample[] = [
    makeSample(0, 40_000, { runtime: 'agy-app', callKey: 'agy:c1:PLANNER:1:t0' }),
    makeSample(1, 514_000, { runtime: 'agy-app', callKey: 'agy:c1:PLANNER:2:t1' }),
    makeSample(2, 514_000, { runtime: 'agy-app', callKey: 'agy:c1:CHECKPOINT:3:t2' }),
    makeSample(3, 45_000, { runtime: 'agy-app', callKey: 'agy:c1:PLANNER:4:t3' }),
    makeSample(4, 515_000, { runtime: 'agy-app', callKey: 'agy:c1:PLANNER:5:t4' }),
    makeSample(5, 515_000, { runtime: 'agy-app', callKey: 'agy:c1:CHECKPOINT:6:t5' }),
  ];
  const agyComp = detectCompactions(agyCalls, 512_000);
  assert.equal(agyComp.count, 2);
  assert.equal(agyComp.postCompactFloorTokens, 45_000);
});

test('disk and lifecycle thresholds enforce JSONL vs SQLite sizes and turns/calls bounds', () => {
  // JSONL: warn 15 MB, retire 50 MB
  assert.equal(
    evaluateDiskDimension({ bytes: 15 * MB - 1, storageKind: 'jsonl' }).level,
    'healthy',
  );
  assert.equal(evaluateDiskDimension({ bytes: 15 * MB, storageKind: 'jsonl' }).level, 'warn');
  assert.equal(evaluateDiskDimension({ bytes: 50 * MB - 1, storageKind: 'jsonl' }).level, 'warn');
  assert.equal(evaluateDiskDimension({ bytes: 50 * MB, storageKind: 'jsonl' }).level, 'retire');

  // SQLite: warn 30 MB, retire 80 MB
  assert.equal(
    evaluateDiskDimension({ bytes: 30 * MB - 1, storageKind: 'sqlite' }).level,
    'healthy',
  );
  assert.equal(evaluateDiskDimension({ bytes: 30 * MB, storageKind: 'sqlite' }).level, 'warn');
  assert.equal(evaluateDiskDimension({ bytes: 80 * MB - 1, storageKind: 'sqlite' }).level, 'warn');
  assert.equal(evaluateDiskDimension({ bytes: 80 * MB, storageKind: 'sqlite' }).level, 'retire');

  // Unknown stays healthy to prevent false positives
  assert.equal(evaluateDiskDimension({ bytes: 200 * MB, storageKind: 'unknown' }).level, 'healthy');

  // Lifecycle: turns 50/100, calls 250/600
  assert.equal(evaluateLifecycleDimension({ humanTurns: 49, callCount: 249 }).level, 'healthy');
  assert.equal(evaluateLifecycleDimension({ humanTurns: 50 }).level, 'warn');
  assert.equal(evaluateLifecycleDimension({ callCount: 250 }).level, 'warn');
  assert.equal(evaluateLifecycleDimension({ humanTurns: 99, callCount: 599 }).level, 'warn');
  assert.equal(evaluateLifecycleDimension({ humanTurns: 100 }).level, 'retire');
  assert.equal(evaluateLifecycleDimension({ callCount: 600 }).level, 'retire');
});

test('evaluateSessionHealth aggregates highest level, handles missing/malformed fields, and never leaks paths', () => {
  // Empty calls -> undefined (safe no-data handling)
  assert.equal(evaluateSessionHealthFromCalls({ callsAscending: [] }), undefined);

  // Negative / NaN inputs degrade safely
  const safe = evaluateSessionHealth({
    activeContextTokens: Number.NaN,
    contextWindow: -10,
    compactionCount: -2,
    postCompactFloorTokens: Number.NaN,
    diskBytes: -5,
    humanTurns: -1,
    callCount: Number.NaN,
  });
  assert.equal(safe.level, 'healthy');
  assert.equal(safe.dimensions.activeContext.tokens, 0);
  assert.equal(safe.dimensions.activeContext.contextWindow, 200_000);
  assert.equal(safe.dimensions.compaction.postCompactFloorTokens, undefined);
  assert.equal(safe.dimensions.lifecycle.humanTurns, undefined);
  assert.equal(safe.dimensions.lifecycle.callCount, undefined);
  assert.deepEqual(safe.reasons, []);

  // Multi-dimension: retire sorts ahead of warn; reasons contain bilingual labels without paths
  const combined = evaluateSessionHealth({
    activeContextTokens: 95_000, // warn (200k)
    contextWindow: 200_000,
    compactionCount: 1,
    diskBytes: 55 * MB, // retire (jsonl)
    storageKind: 'jsonl',
    callCount: 260, // warn
  });
  assert.equal(combined.level, 'retire');
  assert.equal(combined.reasons.length, 3);
  assert.equal(combined.reasons[0]?.dimension, 'disk');
  assert.equal(combined.reasons[0]?.level, 'retire');
  for (const r of combined.reasons) {
    assert.ok(r.labelZh.length > 0 && r.labelEn.length > 0);
    assert.doesNotMatch(r.labelZh + r.labelEn, /\/Users\/|\/home\/|\/data00\/|C:\\/i);
  }

  // withDiskSnapshot upgrades level cleanly
  const upgraded = withDiskSnapshot(
    evaluateSessionHealth({ activeContextTokens: 20_000, contextWindow: 200_000 }),
    { bytes: SESSION_HEALTH_THRESHOLDS.disk.jsonlRetireBytes, storageKind: 'jsonl' },
  );
  assert.equal(upgraded.level, 'retire');
  assert.equal(upgraded.dimensions.disk.level, 'retire');
});

test('probeSessionDiskAsync stats single transcript or Agy SQLite db and stays fail-safe on errors/timeouts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-health-disk-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const jsonlPath = join(dir, 'session-1.jsonl');
  await writeFile(jsonlPath, 'x'.repeat(4096));
  const jsonlDisk = await probeSessionDiskAsync({
    sourceFile: jsonlPath,
    sourceKind: 'claude_jsonl',
  });
  assert.deepEqual(jsonlDisk, { bytes: 4096, storageKind: 'jsonl' });

  // Agy transcript resolves sibling conversations/<convId>.db as sqlite
  const convId = '11111111-2222-3333-4444-555555555555';
  const agyTranscript = join(dir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  const agyDb = join(dir, 'conversations', `${convId}.db`);
  await mkdir(join(dir, 'brain', convId, '.system_generated', 'logs'), { recursive: true });
  await mkdir(join(dir, 'conversations'), { recursive: true });
  await writeFile(agyTranscript, '{"a":1}\n');
  await writeFile(agyDb, Buffer.alloc(12_345));

  assert.equal(resolveAgyConversationDbPath(agyTranscript), agyDb);
  const agyDisk = await probeSessionDiskAsync({
    sourceFile: agyTranscript,
    sourceKind: 'agy_transcript',
  });
  assert.deepEqual(agyDisk, { bytes: 12_345, storageKind: 'sqlite' });

  // Missing file falls back to watermarkFileSize without throwing
  const fallbackDisk = await probeSessionDiskAsync({
    sourceFile: join(dir, 'missing.jsonl'),
    sourceKind: 'codex_token_usage_record',
    watermarkFileSize: 20 * MB,
  });
  assert.deepEqual(fallbackDisk, { bytes: 20 * MB, storageKind: 'jsonl' });

  // Hanging stat times out fail-safe and falls back gracefully
  const timedOut = await probeSessionDiskAsync(
    { sourceFile: jsonlPath, sourceKind: 'claude_jsonl', watermarkFileSize: 8192 },
    {
      timeoutMs: 25,
      statFn: () => new Promise(() => {}),
    },
  );
  assert.deepEqual(timedOut, { bytes: 8192, storageKind: 'jsonl' });
  assert.equal(inferStorageKindFromSource('/tmp/foo.sqlite', undefined), 'sqlite');
});

test('SQLite and Postgres UsageStore compute identical health unaffected by limit=1 or subagent calls', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-health-stores-'));
  const sqliteStore = new UsageStore(dir);
  const pglite = new PGlite();
  const pgStore = new PostgresUsageStore(makeDirectPluginDb(pglite, 'usage_health_test'));
  await pgStore.init();

  t.after(async () => {
    sqliteStore.close();
    await pgStore.close();
    await pglite.close();
    await rm(dir, { recursive: true, force: true });
  });

  const srcPath = join(dir, 'rollout-codex.jsonl');
  const records: UsageCallRecord[] = [
    makeCallRecord({
      callKey: 'm1',
      sessionId: 'codex.s1',
      tsMs: BASE_TS + 1000,
      runtime: 'codex',
      canonicalModel: 'gpt-5-codex',
      rawModel: 'gpt-5-codex',
      inputTokens: 5000,
      cacheReadTokens: 215_000,
      sourceFile: srcPath,
      sourceKind: 'codex_token_usage_record',
    }),
    makeCallRecord({
      callKey: 'm2',
      sessionId: 'codex.s1',
      tsMs: BASE_TS + 2000,
      runtime: 'codex',
      canonicalModel: 'gpt-5-codex',
      rawModel: 'gpt-5-codex',
      inputTokens: 2000,
      cacheReadTokens: 43_000, // compaction #1 -> floor 45k (warn)
      sourceFile: srcPath,
      sourceKind: 'codex_token_usage_record',
    }),
    makeCallRecord({
      callKey: 'm3',
      sessionId: 'codex.s1',
      tsMs: BASE_TS + 3000,
      runtime: 'codex',
      canonicalModel: 'gpt-5-codex',
      rawModel: 'gpt-5-codex',
      inputTokens: 3000,
      cacheReadTokens: 130_000, // activeContext = 133k (warn for 272k)
      sourceFile: srcPath,
      sourceKind: 'codex_token_usage_record',
    }),
    // Subagent call with tiny context MUST NOT pollute main session activeContext or compaction!
    makeCallRecord({
      callKey: 'sub1',
      sessionId: 'codex.sub1',
      parentSessionId: 'codex.s1',
      tsMs: BASE_TS + 4000,
      runtime: 'codex',
      canonicalModel: 'gpt-5-codex',
      rawModel: 'gpt-5-codex',
      inputTokens: 1500,
      cacheReadTokens: 500,
      sourceFile: join(dir, 'sub.jsonl'),
      sourceKind: 'codex_token_usage_record',
    }),
  ];

  const wm = {
    filePath: srcPath,
    runtime: 'codex',
    rootDir: dir,
    inode: '1',
    byteOffset: 18 * MB,
    fileSize: 18 * MB,
    mtimeMs: BASE_TS,
    parserStateJson: null,
    updatedAt: new Date(BASE_TS).toISOString(),
  };

  sqliteStore.upsertCalls(records);
  sqliteStore.saveWatermark(wm);
  await pgStore.upsertCalls(records);
  await pgStore.saveWatermark(wm);

  const sqliteRes = sqliteStore.querySession('codex.s1', { limit: 1, includeSubagents: true });
  const pgRes = await pgStore.querySession('codex.s1', { limit: 1, includeSubagents: true });

  assert.ok(sqliteRes.health);
  assert.deepEqual(pgRes.health, sqliteRes.health);
  assert.equal(sqliteRes.health.level, 'warn');
  assert.equal(sqliteRes.health.dimensions.activeContext.tokens, 133_000);
  assert.equal(sqliteRes.health.dimensions.activeContext.contextWindow, 272_000);
  assert.equal(sqliteRes.health.dimensions.activeContext.level, 'warn');
  assert.equal(sqliteRes.health.dimensions.compaction.count, 1);
  assert.equal(sqliteRes.health.dimensions.compaction.postCompactFloorTokens, 45_000);
  assert.equal(sqliteRes.health.dimensions.compaction.level, 'warn');
  assert.equal(sqliteRes.health.dimensions.disk.bytes, 18 * MB);
  assert.equal(sqliteRes.health.dimensions.disk.storageKind, 'jsonl');
  assert.equal(sqliteRes.health.dimensions.disk.level, 'warn');
  assert.equal(sqliteRes.health.dimensions.lifecycle.callCount, 3);

  // Unknown session without data returns undefined health safely
  assert.equal(sqliteStore.querySession('missing-session').health, undefined);
  assert.equal((await pgStore.querySession('missing-session')).health, undefined);

  // Same-millisecond tie-breaking symmetry: SQLite (ts_ms ASC, call_key ASC) vs Postgres
  const sameTsRecords: UsageCallRecord[] = [
    makeCallRecord({
      callKey: 'k1',
      sessionId: 'claude.same-ts',
      tsMs: BASE_TS + 9999,
      inputTokens: 10_000,
      cacheReadTokens: 150_000, // 160k peak first (k1 < k2)
    }),
    makeCallRecord({
      callKey: 'k2',
      sessionId: 'claude.same-ts',
      tsMs: BASE_TS + 9999,
      inputTokens: 4_000,
      cacheReadTokens: 38_000, // 42k post-compaction floor second (k2 > k1)
    }),
  ];
  sqliteStore.upsertCalls(sameTsRecords);
  await pgStore.upsertCalls(sameTsRecords);
  const sqliteSameTs = sqliteStore.querySession('claude.same-ts');
  const pgSameTs = await pgStore.querySession('claude.same-ts');
  assert.ok(sqliteSameTs.health);
  assert.deepEqual(
    pgSameTs.health,
    sqliteSameTs.health,
    'Postgres must sort same-ms calls by call_key ASC identically to SQLite',
  );
  assert.equal(sqliteSameTs.health.dimensions.activeContext.tokens, 42_000);
  assert.equal(sqliteSameTs.health.dimensions.compaction.count, 1);
  assert.equal(sqliteSameTs.health.dimensions.compaction.postCompactFloorTokens, 42_000);
});

test('HTTP GET /api/plugins/usage/sessions/:id enriches health via on-demand file stat without leaking paths', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-health-http-'));
  const app = Fastify();

  let registeredHealthProvider: SessionHealthProvider | undefined;
  const stubHost: PierPluginServerHost = {
    stateDir: dir,
    options: {},
    workspace: () => ({ id: 'usage-test', role: 'hub' }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => ({ id: 'admin', role: 'admin' }),
    requestAs: async () => {
      throw new Error('unused');
    },
    watchEvents: () => () => {},
    registerAgentTool() {},
    registerRoutes(register) {
      void app.register(
        async (scoped) => {
          await register(scoped);
        },
        { prefix: '/api' },
      );
    },
    registerWebSocket() {
      throw new Error('unused');
    },
    issueStreamTicket() {
      throw new Error('unused');
    },
    consumeStreamTicket() {
      return undefined;
    },
    listDevices: async () => [],
    getWorkspaceRole: async () => ({ role: 'hub' }),
    callDevicePlugin: async () => {
      throw new Error('unused');
    },
    openDeviceStream: async () => {
      throw new Error('unused');
    },
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' }),
    authorizeResource: async () => true,
    authorizeSession: async () => true,
    listSessionsForRequest: async () => ({ sessions: [], issues: [] }),
    listProviders: () => [],
    listRuntimeRoots: () => [],
    registerAttentionProvider() {},
    registerSessionHealthProvider(provider) {
      registeredHealthProvider = provider;
    },
    emitPluginEvent() {},
    onEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    readOperation: async () => undefined,
    onSessionCreated: () => () => {},
    registerCreatePromptContributor() {},
    registerSendPromptContributor() {},
    notifyWorkspaceChange() {},
    listSessions: async () => ({ sessions: [], issues: [] }),
    readSession: async () => {
      throw new Error('unused');
    },
    readSessionConfiguration: async () => {
      throw new Error('unused');
    },
    creationCapabilities: () => ({ pierMcp: false }),
    permissionModes: async () => [],
    sendSystemMessage: async () => {
      throw new Error('unused');
    },
    createSession: async () => {
      throw new Error('unused');
    },
    log() {},
  };

  const serverHandle = await registerUsageServer(stubHost, {
    disableStartupScan: true,
    pollIntervalMs: 0,
    remoteSyncIntervalMs: 0,
  });
  await app.ready();

  t.after(async () => {
    await app.close();
    await serverHandle.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Create a real local transcript file so live on-demand stat picks up its size even without a watermark
  const liveFile = join(dir, 'secret-workspace-transcript.jsonl');
  await writeFile(liveFile, Buffer.alloc(16 * MB));

  await serverHandle.store.upsertCalls([
    makeCallRecord({
      callKey: 'http-c1',
      sessionId: 'claude.http-s1',
      inputTokens: 10_000,
      cacheReadTokens: 135_000, // 145k -> retire on 200k
      sourceFile: liveFile,
      sourceKind: 'claude_jsonl',
    }),
  ]);

  const okRes = await app.inject({
    method: 'GET',
    url: '/api/plugins/usage/sessions/claude.http-s1?limit=1',
  });
  assert.equal(okRes.statusCode, 200);
  const rawBody = okRes.body;
  assert.equal(rawBody.includes(liveFile), false, 'HTTP response must never leak local file paths');
  assert.equal(rawBody.includes('secret-workspace-transcript'), false);

  const body = JSON.parse(rawBody) as UsageSessionResponse;
  assert.ok(body.health);
  assert.equal(body.health.level, 'retire');
  assert.equal(body.health.dimensions.activeContext.tokens, 145_000);
  assert.equal(body.health.dimensions.activeContext.level, 'retire');
  assert.equal(body.health.dimensions.disk.bytes, 16 * MB);
  assert.equal(body.health.dimensions.disk.storageKind, 'jsonl');
  assert.equal(body.health.dimensions.disk.level, 'warn');

  // Remote-device session MUST NOT stat local disk even if sourceFile matches a local path
  await serverHandle.store.upsertCalls([
    makeCallRecord({
      callKey: 'http-remote-c1',
      sessionId: 'claude.remote-s1',
      deviceId: 'remote-node-99',
      inputTokens: 5_000,
      cacheReadTokens: 20_000,
      sourceFile: liveFile,
      sourceKind: 'claude_jsonl',
    }),
  ]);
  const remoteRes = await app.inject({
    method: 'GET',
    url: '/api/plugins/usage/sessions/claude.remote-s1',
  });
  assert.equal(remoteRes.statusCode, 200);
  const remoteBody = JSON.parse(remoteRes.body) as UsageSessionResponse;
  assert.ok(remoteBody.health);
  assert.equal(remoteBody.health.dimensions.disk.bytes, 0);
  assert.equal(remoteBody.health.dimensions.disk.storageKind, 'unknown');

  // Empty / unknown session stays backward-compatible without crashing
  const emptyRes = await app.inject({
    method: 'GET',
    url: '/api/plugins/usage/sessions/no-data-session',
  });
  assert.equal(emptyRes.statusCode, 200);
  const emptyBody = JSON.parse(emptyRes.body) as UsageSessionResponse;
  assert.equal(emptyBody.totals.callCount, 0);
  assert.equal(emptyBody.health, undefined);

  // Verify live SessionHealthProvider bridge for downstream plugins (e.g. @ai-pier/plugin-succession)
  assert.ok(registeredHealthProvider, 'registerUsageServer must register a SessionHealthProvider');
  const localSnap = await registeredHealthProvider('claude.http-s1');
  assert.ok(localSnap);
  assert.equal(localSnap.level, 'retire_recommended');
  assert.equal(localSnap.activeContextTokens, 145_000);
  assert.equal(localSnap.diskBytes, 16 * MB);
  assert.equal(localSnap.agent, 'claude');

  const remoteSnap = await registeredHealthProvider('claude.remote-s1');
  assert.ok(remoteSnap);
  assert.equal(remoteSnap.diskBytes, 0);

  const missingSnap = await registeredHealthProvider('no-data-session');
  assert.equal(missingSnap, undefined);
});
