import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { makeDirectPluginDb } from '../../../tests/helpers/plugin-db.ts';
import { buildUsageObservabilityPath, UsageClient } from '../src/client.ts';
import { formatObservabilityText } from '../src/cli-format.ts';
import type { UsageCallRecord } from '../src/model.ts';
import {
  aggregateDailyPointsToWeeks,
  buildChannelBreakdown,
  buildWeekCalendarSpecs,
  buildWeeklyComparison,
  queryUsageObservability,
  startOfLocalCalendarDateMs,
} from '../src/observability-query.ts';
import { registerUsageServer } from '../src/server.ts';
import { DAY_MS } from '../src/store-helpers.ts';
import { UsageStore } from '../src/store.ts';
import { PostgresUsageStore } from '../src/store-postgres.ts';
import { usageTools } from '../src/tools.ts';

function makeCall(
  over: Partial<UsageCallRecord> & Pick<UsageCallRecord, 'callKey' | 'tsMs'>,
): UsageCallRecord {
  const inputTokens = over.inputTokens ?? 2000;
  const outputTokens = over.outputTokens ?? 500;
  const cacheReadTokens = over.cacheReadTokens ?? 18_000;
  const cacheWriteTokens = over.cacheWriteTokens ?? 1000;
  return {
    runtime: 'claude',
    channelId: 'native',
    channelKind: 'direct',
    rawModel: 'claude-sonnet-4-6',
    canonicalModel: 'claude-sonnet-4-6',
    deviceId: 'local',
    sessionId: 'claude.s-1',
    parentSessionId: null,
    projectKey: 'repo-obs',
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

test('observability-query: Monday week boundaries, rates, averages, and zero-call safety', () => {
  // Saturday 2026-12-26 16:00 Asia/Shanghai (2026-12-26 08:00 UTC)
  const nowMs = Date.parse('2026-12-26T08:00:00Z');
  const { specs } = buildWeekCalendarSpecs(4, 'Asia/Shanghai', nowMs);
  assert.equal(specs.length, 4);
  assert.equal(specs[3].weekStart, '2026-12-21');
  assert.equal(specs[3].weekEnd, '2026-12-27');
  assert.equal(specs[3].isCurrentWeek, true);
  assert.equal(specs[2].weekStart, '2026-12-14');
  assert.equal(specs[2].weekEnd, '2026-12-20');
  assert.equal(specs[2].isCurrentWeek, false);
  assert.equal(specs[0].weekStart, '2026-11-30');

  const weeks = aggregateDailyPointsToWeeks(
    [
      {
        date: '2026-12-15',
        calls: 10,
        inputTokens: 10_000,
        cacheReadTokens: 80_000,
        cacheWriteTokens: 10_000,
        outputTokens: 5_000,
        totalTokens: 105_000,
      },
      {
        date: '2026-12-22',
        calls: 8,
        inputTokens: 16_000,
        cacheReadTokens: 60_000,
        cacheWriteTokens: 4_000,
        outputTokens: 4_000,
        totalTokens: 84_000,
      },
    ],
    4,
    'Asia/Shanghai',
    nowMs,
  );

  // Empty weeks stay null-safe without NaN
  assert.equal(weeks[0].calls, 0);
  assert.equal(weeks[0].cacheHitRate, null);
  assert.equal(weeks[0].cacheWriteRate, null);
  assert.equal(weeks[0].avgInputPerCall, 0);
  assert.equal(weeks[0].avgUncachedInputPerCall, 0);
  assert.equal(weeks[0].avgOutputPerCall, 0);

  // Week 2 (2026-12-14): totalInput = 100k, cacheHitRate = 0.8, cacheWriteRate = 0.1
  assert.equal(weeks[2].cacheHitRate, 0.8);
  assert.equal(weeks[2].cacheWriteRate, 0.1);
  assert.equal(weeks[2].avgInputPerCall, 10_000);
  assert.equal(weeks[2].avgUncachedInputPerCall, 1_000);
  assert.equal(weeks[2].avgOutputPerCall, 500);

  // Current week (2026-12-21): totalInput = 80k, cacheHitRate = 0.75, avgUncached = 2000
  assert.equal(weeks[3].cacheHitRate, 0.75);
  assert.equal(weeks[3].avgInputPerCall, 10_000);
  assert.equal(weeks[3].avgUncachedInputPerCall, 2_000);

  const comp = buildWeeklyComparison(weeks);
  assert.equal(comp.currentWeekLowSample, false);
  assert.equal(comp.basis, 'current_week');
  assert.equal(comp.cacheHitRateDeltaPp, -5);
  assert.equal(comp.avgUncachedInputRatio, 2);
  assert.equal(comp.avgInputRatio, 1);
  assert.equal(comp.cacheSavedTokens, 60_000);
});

test('observability-query: low-sample Monday morning current week avoids false alarm spikes', () => {
  const nowMs = Date.parse('2026-12-21T01:00:00Z'); // Monday 09:00 Asia/Shanghai
  const weeks = aggregateDailyPointsToWeeks(
    [
      // Week -2 (2026-12-07)
      {
        date: '2026-12-09',
        calls: 20,
        inputTokens: 20_000,
        cacheReadTokens: 160_000,
        cacheWriteTokens: 20_000,
        outputTokens: 10_000,
        totalTokens: 210_000,
      },
      // Week -1 (2026-12-14)
      {
        date: '2026-12-16',
        calls: 25,
        inputTokens: 20_000,
        cacheReadTokens: 220_000,
        cacheWriteTokens: 10_000,
        outputTokens: 12_500,
        totalTokens: 262_500,
      },
      // Current week (2026-12-21): only 2 cold-start calls with 0% cache hit
      {
        date: '2026-12-21',
        calls: 2,
        inputTokens: 30_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 1_000,
        totalTokens: 31_000,
      },
    ],
    4,
    'Asia/Shanghai',
    nowMs,
  );

  const comp = buildWeeklyComparison(weeks);
  assert.equal(comp.currentWeekLowSample, true);
  assert.equal(comp.basis, 'latest_complete_week');
  assert.equal(comp.comparedWeekStart, '2026-12-14');
  assert.equal(comp.previousWeekStart, '2026-12-07');
  assert.equal(comp.comparedCacheHitRate, 0.88);
  assert.equal(comp.cacheHitRateDeltaPp, 8);
  assert.equal(comp.cacheSavedTokens, 0);
  assert.equal(comp.comparedCacheSavedTokens, 220_000);

  // 2-week window with low sample suppresses deltas cleanly
  const twoWeekComp = buildWeeklyComparison(weeks.slice(-2));
  assert.equal(twoWeekComp.currentWeekLowSample, true);
  assert.equal(twoWeekComp.cacheHitRateDeltaPp, null);
  assert.equal(twoWeekComp.avgUncachedInputRatio, null);

  // [P2-1] When previous week is empty (0 calls), do NOT fall back to an all-zero previous week
  const emptyPrevWeeks = aggregateDailyPointsToWeeks(
    [
      {
        date: '2026-12-21',
        calls: 2,
        inputTokens: 2_000,
        cacheReadTokens: 18_000,
        cacheWriteTokens: 0,
        outputTokens: 500,
        totalTokens: 20_500,
      },
    ],
    4,
    'Asia/Shanghai',
    nowMs,
  );
  const emptyPrevComp = buildWeeklyComparison(emptyPrevWeeks);
  assert.equal(emptyPrevComp.currentWeekLowSample, true);
  assert.equal(emptyPrevComp.basis, 'current_week');
  assert.equal(emptyPrevComp.comparedWeekStart, '2026-12-21');
  assert.equal(emptyPrevComp.comparedCacheHitRate, 0.9);
  assert.equal(emptyPrevComp.cacheSavedTokens, 18_000);
  assert.equal(emptyPrevComp.cacheHitRateDeltaPp, null);
});

test('observability-query: channelBreakdown flags healthy, low_cache_hit, cache_drop, uncached_input_spike, and insufficient', () => {
  const rows = buildChannelBreakdown(
    [
      // Healthy native channel
      {
        channelId: 'native',
        channelKind: 'direct',
        runtime: 'claude',
        canonicalModel: 'claude-sonnet-4-6',
        calls: 20,
        inputTokens: 20_000,
        cacheReadTokens: 170_000,
        cacheWriteTokens: 10_000,
        outputTokens: 8_000,
        totalTokens: 208_000,
      },
      // Proxy channel for same model: low_cache_hit + cache_drop + uncached_input_spike
      {
        channelId: 'provider:relay-x',
        channelKind: 'provider_custom',
        runtime: 'claude',
        canonicalModel: 'claude-sonnet-4-6',
        calls: 15,
        inputTokens: 90_000,
        cacheReadTokens: 45_000,
        cacheWriteTokens: 15_000,
        outputTokens: 6_000,
        totalTokens: 156_000,
      },
      // Low sample (< 10 calls) must stay 'insufficient' even with 10% hit rate
      {
        channelId: 'native',
        channelKind: 'direct',
        runtime: 'codex',
        canonicalModel: 'gpt-5-codex',
        calls: 9,
        inputTokens: 81_000,
        cacheReadTokens: 9_000,
        cacheWriteTokens: 0,
        outputTokens: 2_000,
        totalTokens: 92_000,
      },
    ],
    [
      {
        channelId: 'native',
        channelKind: 'direct',
        runtime: 'claude',
        canonicalModel: 'claude-sonnet-4-6',
        calls: 18,
        inputTokens: 18_000,
        cacheReadTokens: 153_000,
        cacheWriteTokens: 9_000,
        outputTokens: 7_200,
        totalTokens: 187_200,
      },
      {
        channelId: 'provider:relay-x',
        channelKind: 'provider_custom',
        runtime: 'claude',
        canonicalModel: 'claude-sonnet-4-6',
        calls: 12,
        inputTokens: 24_000, // avgUncached = 2000 -> spiked to 6000 (3x)
        cacheReadTokens: 84_000, // hitRate = 0.7 -> dropped to 0.3 (-40pp)
        cacheWriteTokens: 12_000,
        outputTokens: 4_800,
        totalTokens: 124_800,
      },
    ],
    {
      providersById: new Map([
        [
          'relay-x',
          {
            id: 'relay-x',
            label: 'Relay X',
            mode: 'proxy',
            source: 'custom',
            hasCredentials: true,
          },
        ],
      ]),
    },
  );

  assert.equal(rows.length, 3);
  // Same-model rows grouped together first (claude-sonnet-4-6 total 364k > gpt-5-codex 92k)
  assert.equal(rows[0].model, 'claude-sonnet-4-6');
  assert.equal(rows[0].channelId, 'native');
  assert.equal(rows[0].status, 'healthy');
  assert.deepEqual(rows[0].flags, []);

  assert.equal(rows[1].model, 'claude-sonnet-4-6');
  assert.equal(rows[1].channelLabel, 'Relay X');
  assert.equal(rows[1].status, 'watch');
  assert.deepEqual(rows[1].flags, ['low_cache_hit', 'cache_drop', 'uncached_input_spike']);
  assert.equal(rows[1].deltaPp, -40);

  assert.equal(rows[2].model, 'gpt-5-codex');
  assert.equal(rows[2].status, 'insufficient');
  assert.deepEqual(rows[2].flags, []);

  // [P2-2] Tiny uncached fluctuations below 500 tokens (10 -> 25 = 2.5x) must NOT false-alarm as spike
  const tinySpikeRows = buildChannelBreakdown(
    [
      {
        channelId: 'native',
        channelKind: 'direct',
        runtime: 'claude',
        canonicalModel: 'claude-haiku-4-5',
        calls: 20,
        inputTokens: 500, // avgUncached = 25 (< 500 threshold)
        cacheReadTokens: 199_500,
        cacheWriteTokens: 0,
        outputTokens: 2_000,
        totalTokens: 202_000,
      },
    ],
    [
      {
        channelId: 'native',
        channelKind: 'direct',
        runtime: 'claude',
        canonicalModel: 'claude-haiku-4-5',
        calls: 20,
        inputTokens: 200, // avgUncached = 10
        cacheReadTokens: 199_800,
        cacheWriteTokens: 0,
        outputTokens: 2_000,
        totalTokens: 202_000,
      },
    ],
  );
  assert.equal(tinySpikeRows[0].status, 'healthy');
  assert.deepEqual(tinySpikeRows[0].flags, []);
});

test('SQLite and Postgres UsageStore produce identical observability responses (admin + filters + restricted ACL)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-obs-parity-'));
  const sqliteStore = new UsageStore(dir);
  const pglite = new PGlite();
  const pgStore = new PostgresUsageStore(makeDirectPluginDb(pglite, 'usage_obs_test'));
  await pgStore.init();

  t.after(async () => {
    sqliteStore.close();
    pgStore.close();
    await pglite.close();
    await rm(dir, { recursive: true, force: true });
  });

  const nowMs = Date.parse('2026-12-26T08:00:00Z');
  const records: UsageCallRecord[] = [];
  // Seed 12 calls in current 7d window (native claude)
  for (let i = 0; i < 12; i++) {
    records.push(
      makeCall({
        callKey: `cur-native-${i}`,
        tsMs: nowMs - 2 * DAY_MS + i * 60_000,
        sessionId: i < 6 ? 'claude.alice' : 'claude.bob',
        channelId: 'native',
        channelKind: 'direct',
        runtime: 'claude',
        canonicalModel: 'claude-sonnet-4-6',
        inputTokens: 2000,
        cacheReadTokens: 18_000,
        cacheWriteTokens: 0,
        outputTokens: 600,
      }),
    );
  }
  // Seed 12 calls in previous 7d window (native claude + proxy relay)
  for (let i = 0; i < 12; i++) {
    records.push(
      makeCall({
        callKey: `prev-native-${i}`,
        tsMs: nowMs - 9 * DAY_MS + i * 60_000,
        sessionId: 'claude.alice',
        channelId: 'native',
        channelKind: 'direct',
        runtime: 'claude',
        canonicalModel: 'claude-sonnet-4-6',
        inputTokens: 2000,
        cacheReadTokens: 18_000,
        cacheWriteTokens: 0,
        outputTokens: 500,
      }),
    );
    records.push(
      makeCall({
        callKey: `cur-proxy-${i}`,
        tsMs: nowMs - 1 * DAY_MS + i * 60_000,
        sessionId: 'codex.alice',
        channelId: 'provider:gw-1',
        channelKind: 'provider_custom',
        runtime: 'codex',
        canonicalModel: 'claude-sonnet-4-6',
        deviceId: 'remote-dev-1',
        inputTokens: 8000,
        cacheReadTokens: 2000,
        cacheWriteTokens: 0,
        outputTokens: 400,
      }),
    );
  }
  // Older week call (5 weeks ago) to verify daily rollup split path
  records.push(
    makeCall({
      callKey: 'old-week-1',
      tsMs: nowMs - 36 * DAY_MS,
      sessionId: 'claude.alice',
      inputTokens: 5000,
      cacheReadTokens: 15_000,
      cacheWriteTokens: 0,
      outputTokens: 500,
    }),
  );

  sqliteStore.upsertCalls(records);
  await pgStore.upsertCalls(records);

  const opts = { nowMs };
  const [sqAll, pgAll] = await Promise.all([
    queryUsageObservability(sqliteStore, { weeks: 8, tz: 'Asia/Shanghai' }, opts),
    queryUsageObservability(pgStore, { weeks: 8, tz: 'Asia/Shanghai' }, opts),
  ]);
  assert.deepEqual(pgAll, sqAll);
  assert.equal(sqAll.weeks.length, 8);
  assert.equal(sqAll.channelBreakdown.length, 2);
  assert.equal(sqAll.channelBreakdown[0].status, 'healthy');
  assert.equal(sqAll.channelBreakdown[1].status, 'watch');
  assert.ok(sqAll.channelBreakdown[1].flags.includes('low_cache_hit'));

  // Filter parity (runtime + device)
  const [sqFiltered, pgFiltered] = await Promise.all([
    queryUsageObservability(
      sqliteStore,
      { weeks: 4, tz: 'UTC', runtime: 'codex', device: 'remote-dev-1' },
      opts,
    ),
    queryUsageObservability(
      pgStore,
      { weeks: 4, tz: 'UTC', runtime: 'codex', device: 'remote-dev-1' },
      opts,
    ),
  ]);
  assert.deepEqual(pgFiltered, sqFiltered);
  assert.equal(sqFiltered.channelBreakdown.length, 1);
  assert.equal(sqFiltered.channelBreakdown[0].runtime, 'codex');

  // Restricted non-admin user parity (only sees claude.alice)
  const aclOpts = { nowMs, visibleSessionIds: ['claude.alice'] };
  const [sqAcl, pgAcl] = await Promise.all([
    queryUsageObservability(sqliteStore, { weeks: 4, tz: 'Asia/Shanghai' }, aclOpts),
    queryUsageObservability(pgStore, { weeks: 4, tz: 'Asia/Shanghai' }, aclOpts),
  ]);
  assert.deepEqual(pgAcl, sqAcl);
  assert.equal(sqAcl.channelBreakdown.length, 1);
  assert.equal(sqAcl.channelBreakdown[0].calls, 6);
  assert.equal(sqAcl.channelBreakdown[0].status, 'insufficient');
});

test('HTTP /api/plugins/usage/observability enforces auth/403, weeks bounds, filters, client, CLI formatter, and deferred MCP tool', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-obs-http-'));
  const app = Fastify();
  let currentRole: 'admin' | 'user' | 'share' = 'admin';
  let allowResource = true;

  const host: PierPluginServerHost = {
    pluginId: 'usage',
    stateDir: dir,
    options: { disableStartupScan: true, localDeviceId: 'dev-local' },
    log() {},
    registerRoutes(register: (api: unknown) => void) {
      app.register(
        async (scoped) => {
          register(scoped);
        },
        { prefix: '/api' },
      );
    },
    registerAgentTool() {},
    registerSessionHealthProvider() {},
    getRequestPrincipal() {
      if (currentRole === 'share') return null;
      return currentRole === 'admin'
        ? { id: 'admin', role: 'admin' }
        : { id: 'user-a', role: 'user' };
    },
    async authorizeResource() {
      return allowResource;
    },
    async authorizeSession() {
      return currentRole !== 'share';
    },
    async listSessionsForRequest() {
      return {
        sessions: [
          {
            id: 'claude.user-a',
            agent: 'claude',
            title: 'User A',
            updatedAt: new Date().toISOString(),
          },
        ],
        issues: [],
      };
    },
    listProviders: () => [],
    listRuntimeRoots: () => [],
    listDevices: async () => [
      {
        id: 'dev-local',
        name: 'Local Hub',
        role: 'hub',
        local: true,
        online: true,
        capabilities: ['usage'],
      },
    ],
    getWorkspaceRole: async () => ({ role: 'hub' }),
    callDevicePlugin: async () => {
      throw new Error('not used');
    },
    onEvent: () => () => {},
  } as unknown as PierPluginServerHost;

  const srv = await registerUsageServer(host, {
    disableStartupScan: true,
    localDeviceId: 'dev-local',
    pollIntervalMs: 0,
    remoteSyncIntervalMs: 0,
  });
  await app.ready();
  t.after(async () => {
    await app.close();
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  });

  const nowMs = Date.now();
  await srv.store.upsertCalls([
    ...Array.from({ length: 12 }, (_, i) =>
      makeCall({
        callKey: `http-a-${i}`,
        tsMs: nowMs - 3600_000 + i * 1000,
        deviceId: 'dev-local',
        sessionId: 'claude.user-a',
        runtime: 'claude',
        channelId: 'native',
        inputTokens: 1500,
        cacheReadTokens: 13_500,
        cacheWriteTokens: 0,
      }),
    ),
    makeCall({
      callKey: 'http-other',
      tsMs: nowMs - 3600_000,
      deviceId: 'dev-local',
      sessionId: 'codex.other',
      runtime: 'codex',
      channelId: 'native',
      canonicalModel: 'gpt-5-codex',
    }),
  ]);

  // 1. Admin happy path
  const okRes = await app.inject({
    method: 'GET',
    url: '/api/plugins/usage/observability?weeks=4&tz=Asia/Shanghai&device=local',
  });
  assert.equal(okRes.statusCode, 200);
  const body = okRes.json();
  assert.equal(body.window.weeks, 4);
  assert.equal(body.window.tz, 'Asia/Shanghai');
  assert.equal(body.weeks.length, 4);
  assert.equal(body.channelBreakdown.length, 2);

  // CLI text formatter smoke check
  const formatted = formatObservabilityText(body);
  assert.match(formatted, /AI Pier Usage Observability \(4w · Asia\/Shanghai\)/);
  assert.match(formatted, /claude-sonnet-4-6/);

  // 2. Parameter bounds check
  for (const bad of ['weeks=1', 'weeks=27', 'weeks=abc']) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/plugins/usage/observability?${bad}`,
    });
    assert.equal(res.statusCode, 400, `expected 400 for ${bad}`);
  }

  // 3. Share visitor -> 403
  currentRole = 'share';
  const shareRes = await app.inject({ method: 'GET', url: '/api/plugins/usage/observability' });
  assert.equal(shareRes.statusCode, 403);

  // 4. Restricted user -> only sees claude.user-a; forbidden scope -> 403
  currentRole = 'user';
  allowResource = true;
  const userRes = await app.inject({
    method: 'GET',
    url: '/api/plugins/usage/observability?weeks=4',
  });
  assert.equal(userRes.statusCode, 200);
  const userBody = userRes.json();
  assert.equal(userBody.channelBreakdown.length, 1);
  assert.equal(userBody.channelBreakdown[0].runtime, 'claude');

  allowResource = false;
  const deniedRes = await app.inject({ method: 'GET', url: '/api/plugins/usage/observability' });
  assert.equal(deniedRes.statusCode, 403);

  // 5. UsageClient path builder & deferred MCP tool contract
  assert.equal(
    buildUsageObservabilityPath({ weeks: 12, runtime: 'claude', channel: 'native' }),
    '/api/plugins/usage/observability?weeks=12&runtime=claude&channel=native',
  );
  let capturedPath = '';
  const client = new UsageClient({
    async requestJson<T>(path: string) {
      capturedPath = path;
      return body as T;
    },
  });
  await client.observability({ weeks: 6, model: 'claude-sonnet-4-6' });
  assert.equal(capturedPath, '/api/plugins/usage/observability?weeks=6&model=claude-sonnet-4-6');

  const obsTool = usageTools.find((tool) => tool.name === 'usage_observability');
  assert.ok(obsTool, 'usage_observability tool must be registered');
  assert.equal(obsTool.access, 'read');
  assert.equal(obsTool.exposure, 'deferred');
  assert.equal(obsTool.annotations?.readOnlyHint, true);
  let toolUrl = '';
  await obsTool.handler(
    { weeks: 8, runtime: 'claude' },
    {
      access: 'read',
      async request(req) {
        toolUrl = req.url;
        return {};
      },
    },
  );
  assert.equal(toolUrl, '/api/plugins/usage/observability?weeks=8&runtime=claude');
});

test('[P1-1 & P2-4] timezone fidelity: America/New_York 8w historical+current, Asia/Shanghai admin vs user 02:00 CST, cross-year, DST & Asia/Kolkata UTC+5:30', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-obs-tz-'));
  const sqliteStore = new UsageStore(dir);
  const pglite = new PGlite();
  const pgStore = new PostgresUsageStore(makeDirectPluginDb(pglite, 'usage_obs_tz_test'));
  await pgStore.init();

  t.after(async () => {
    sqliteStore.close();
    pgStore.close();
    await pglite.close();
    await rm(dir, { recursive: true, force: true });
  });

  // [P2-4] Half-hour timezone (Asia/Kolkata UTC+5:30) and DST spring-forward (America/New_York 2026-03-08)
  assert.equal(
    startOfLocalCalendarDateMs(2026, 12, 26, 'Asia/Kolkata'),
    Date.parse('2026-12-25T18:30:00Z'),
  );
  assert.equal(
    startOfLocalCalendarDateMs(2026, 3, 9, 'America/New_York') -
      startOfLocalCalendarDateMs(2026, 3, 8, 'America/New_York'),
    23 * 3600_000,
  );

  // 1. America/New_York 8w: oldest Monday (2026-11-02 10:00 EST) + current Monday (2026-12-21 10:00 EST)
  const nyNowMs = Date.parse('2026-12-26T17:00:00Z'); // Sat 2026-12-26 12:00 EST
  const nyRecords: UsageCallRecord[] = [
    makeCall({
      callKey: 'ny-oldest-mon',
      tsMs: Date.parse('2026-11-02T15:00:00Z'), // Mon 2026-11-02 10:00 EST (oldest week Monday)
      sessionId: 'claude.ny',
      inputTokens: 1000,
      cacheReadTokens: 9000,
      cacheWriteTokens: 0,
    }),
    makeCall({
      callKey: 'ny-cur-mon',
      tsMs: Date.parse('2026-12-21T15:00:00Z'), // Mon 2026-12-21 10:00 EST (current week Monday)
      sessionId: 'claude.ny',
      inputTokens: 2000,
      cacheReadTokens: 8000,
      cacheWriteTokens: 0,
    }),
    // 2. Asia/Shanghai Monday 02:00 CST = Sunday 2026-12-20 18:00 UTC
    makeCall({
      callKey: 'sh-mon-0200',
      tsMs: Date.parse('2026-12-20T18:00:00Z'),
      sessionId: 'claude.sh',
      inputTokens: 1500,
      cacheReadTokens: 8500,
      cacheWriteTokens: 0,
    }),
    // 3. Cross-year week (2026-12-28 Mon .. 2027-01-03 Sun)
    makeCall({
      callKey: 'ny-dec31',
      tsMs: Date.parse('2026-12-31T20:00:00Z'), // Thu 2026-12-31 15:00 EST
      sessionId: 'claude.xyear',
    }),
    makeCall({
      callKey: 'ny-jan01',
      tsMs: Date.parse('2027-01-01T20:00:00Z'), // Fri 2027-01-01 15:00 EST
      sessionId: 'claude.xyear',
    }),
  ];
  sqliteStore.upsertCalls(nyRecords);
  await pgStore.upsertCalls(nyRecords);

  // America/New_York 8 weeks: oldest Monday NOT dropped, current Monday NOT shifted to previous week
  const [sqNyAdmin, pgNyAdmin, sqNyUser, pgNyUser] = await Promise.all([
    queryUsageObservability(sqliteStore, { weeks: 8, tz: 'America/New_York' }, { nowMs: nyNowMs }),
    queryUsageObservability(pgStore, { weeks: 8, tz: 'America/New_York' }, { nowMs: nyNowMs }),
    queryUsageObservability(
      sqliteStore,
      { weeks: 8, tz: 'America/New_York' },
      { nowMs: nyNowMs, visibleSessionIds: ['claude.ny'] },
    ),
    queryUsageObservability(
      pgStore,
      { weeks: 8, tz: 'America/New_York' },
      { nowMs: nyNowMs, visibleSessionIds: ['claude.ny'] },
    ),
  ]);
  assert.deepEqual(pgNyAdmin, sqNyAdmin);
  assert.deepEqual(pgNyUser, sqNyUser);
  assert.equal(sqNyAdmin.weeks[0].weekStart, '2026-11-02');
  assert.equal(sqNyAdmin.weeks[0].calls, 1, 'oldest NY Monday must not be shifted/dropped');
  assert.equal(sqNyAdmin.weeks[7].weekStart, '2026-12-21');
  assert.equal(sqNyAdmin.weeks[7].calls, 1, 'current NY Monday must land in current week');
  assert.equal(sqNyUser.weeks[0].calls, 1);
  assert.equal(sqNyUser.weeks[7].calls, 1);

  // Asia/Shanghai Monday 02:00 CST: Admin (rollups) and regular user (usage_calls) MUST agree
  const shNowMs = Date.parse('2026-12-26T08:00:00Z');
  const [sqShAdmin, pgShAdmin, sqShUser, pgShUser] = await Promise.all([
    queryUsageObservability(sqliteStore, { weeks: 8, tz: 'Asia/Shanghai' }, { nowMs: shNowMs }),
    queryUsageObservability(pgStore, { weeks: 8, tz: 'Asia/Shanghai' }, { nowMs: shNowMs }),
    queryUsageObservability(
      sqliteStore,
      { weeks: 8, tz: 'Asia/Shanghai' },
      { nowMs: shNowMs, visibleSessionIds: ['claude.sh'] },
    ),
    queryUsageObservability(
      pgStore,
      { weeks: 8, tz: 'Asia/Shanghai' },
      { nowMs: shNowMs, visibleSessionIds: ['claude.sh'] },
    ),
  ]);
  assert.deepEqual(pgShAdmin, sqShAdmin);
  assert.deepEqual(pgShUser, sqShUser);
  // Both admin and regular user place Monday 02:00 CST in week 2026-12-21 (NOT 2026-12-14)
  assert.equal(sqShUser.weeks[7].weekStart, '2026-12-21');
  assert.equal(sqShUser.weeks[7].calls, 1);
  assert.equal(sqShUser.weeks[6].calls, 0);
  // Admin week 2026-12-21 includes both ny-cur-mon (Dec 21 23:00 CST) and sh-mon-0200 (Dec 21 02:00 CST)
  assert.equal(sqShAdmin.weeks[7].calls, 2);

  // Cross-year week (2026-12-28 .. 2027-01-03)
  const xYearNowMs = Date.parse('2027-01-02T17:00:00Z');
  const [sqXYear, pgXYear] = await Promise.all([
    queryUsageObservability(
      sqliteStore,
      { weeks: 3, tz: 'America/New_York' },
      { nowMs: xYearNowMs, visibleSessionIds: ['claude.xyear'] },
    ),
    queryUsageObservability(
      pgStore,
      { weeks: 3, tz: 'America/New_York' },
      { nowMs: xYearNowMs, visibleSessionIds: ['claude.xyear'] },
    ),
  ]);
  assert.deepEqual(pgXYear, sqXYear);
  assert.equal(sqXYear.weeks[2].weekStart, '2026-12-28');
  assert.equal(sqXYear.weeks[2].weekEnd, '2027-01-03');
  assert.equal(sqXYear.weeks[2].calls, 2);

  // 7-day channel window across DST transition aligns to exact local 00:00:00
  const dstNowMs = Date.parse('2026-03-10T16:00:00Z'); // Tue 2026-03-10 12:00 EDT (after Sun Mar 8 DST)
  const dstRes = await queryUsageObservability(
    sqliteStore,
    { weeks: 2, tz: 'America/New_York' },
    { nowMs: dstNowMs },
  );
  // 2026-03-10 minus 6 calendar days = 2026-03-04 00:00:00 EST (UTC-5 = 05:00Z), NOT 04:00Z
  assert.equal(dstRes.window.currentWindowSince, '2026-03-04T05:00:00.000Z');
});
