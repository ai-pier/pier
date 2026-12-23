import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type PierEvent,
} from '../packages/core/src/index.ts';
import type {
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
  SessionTopologyInfo,
} from '../packages/core/src/plugin.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierService } from '../packages/core/src/service.ts';
import {
  BriefingCollector,
  BriefingDigestRunner,
  BriefingScheduler,
  BriefingService,
  computeNextScheduledDigest,
  createBriefingPlugin,
  DEFAULT_BRIEFING_PROMPT,
  nextCronRun,
  parseCoordinatorDigestPayload,
  parseCronExpression,
  PostgresBriefingStore,
  SqliteBriefingStore,
  truncateUtf8,
  type BriefingStoreLike,
} from '../plugins/briefing/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';

const execFileAsync = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');

function createPgliteContext(pg: PGlite, schema = 'public'): PluginPostgresDatabaseContext {
  const exec: PluginSqlExecutor = {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await pg.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  return {
    driver: 'postgres',
    schema,
    query: exec.query,
    async transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pg.transaction(async (tx) =>
        fn({
          async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const res = await tx.query<TRow>(sql, params ? [...params] : undefined);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        }),
      );
    },
    async ping() {
      await pg.query('SELECT 1');
      return true;
    },
  };
}

async function runSymmetricStoreSuite(store: BriefingStoreLike) {
  const owner = 'admin';
  const defCfg = await store.getConfig(owner);
  assert.equal(defCfg.deterministicOnly, false);
  assert.equal(defCfg.debounceSeconds, 300);
  assert.equal(defCfg.defaultPrompt, DEFAULT_BRIEFING_PROMPT);

  const savedCfg = await store.saveConfig({
    ...defCfg,
    coordinatorSessionId: 'codex.aaaa.coord',
    morningEnabled: true,
    morningTime: '09:30',
    eveningEnabled: true,
    eveningTime: '21:30',
    notifyDigestEnabled: true,
  });
  assert.equal(savedCfg.coordinatorSessionId, 'codex.aaaa.coord');
  assert.equal(savedCfg.morningEnabled, true);
  assert.equal(savedCfg.notifyDigestEnabled, true);

  const item1 = await store.upsertItem({
    ownerId: owner,
    dedupeKey: 'det:approval:s1',
    sessionId: 's1',
    sessionTitle: 'API Refactor',
    groupId: 'g1',
    groupTitle: 'Core Platform',
    source: 'deterministic',
    priority: 'urgent',
    reason: 'approval.requested',
    title: 'Approve rm command',
    summary: 'Needs approval to clean build dir',
    suggestedOptions: ['Approve', 'Reject'],
  });
  const item2 = await store.upsertItem({
    ownerId: owner,
    dedupeKey: 'coord:s2:digest',
    sessionId: 's2',
    sessionTitle: 'Docs Sync',
    source: 'coordinator',
    priority: 'digest',
    reason: 'coordinator_digest',
    title: 'Docs updated',
    summary: 'Minor progress update',
  });
  const counts = await store.countItems(owner);
  assert.equal(counts.urgent, 1);
  assert.equal(counts.digest, 1);
  // Progress digest must NEVER count toward actionable red badge!
  assert.equal(counts.actionable, 1);

  const pastIso = new Date(Date.now() - 10_000).toISOString();
  await store.updateItemStatus(owner, item1.id, { status: 'snoozed', snoozedUntil: pastIso });
  assert.equal((await store.countItems(owner)).snoozed, 1);
  const woken = await store.wakeSnoozedItems(owner, new Date().toISOString());
  assert.equal(woken, 1);
  assert.equal((await store.getItem(owner, item1.id))?.status, 'open');

  // Watermarks & deduplicated buffer
  const b1 = await store.appendBuffer({
    ownerId: owner,
    sessionId: 's1',
    sessionTitle: 'API Refactor',
    turnId: 't1',
    excerpt: 'Completed phase 1',
    eventAt: new Date().toISOString(),
  });
  const b1Dup = await store.appendBuffer({
    ownerId: owner,
    sessionId: 's1',
    sessionTitle: 'API Refactor',
    turnId: 't1',
    excerpt: 'Duplicate turn',
    eventAt: new Date().toISOString(),
  });
  assert.equal(b1.inserted, true);
  assert.equal(b1Dup.inserted, false);
  assert.equal(await store.countUnconsumedBuffer(owner), 1);
  await store.setWatermark(owner, 's1', 't1', new Date().toISOString());
  assert.equal((await store.getWatermark(owner, 's1'))?.lastProcessedTurnId, 't1');
  await store.markBufferConsumed(owner, [b1.entry!.id], new Date().toISOString());
  assert.equal(await store.countUnconsumedBuffer(owner), 0);

  // Memories & Audits
  const mem = await store.upsertMemory({
    ownerId: owner,
    key: 'quiet-hours',
    title: 'Quiet Hours',
    content: 'Do not notify after 22:00',
    updatedBy: 'admin',
  });
  assert.equal(mem.key, 'quiet-hours');
  assert.equal((await store.listMemories(owner)).length, 1);
  assert.equal(await store.deleteMemory(owner, 'quiet-hours'), true);
  assert.equal((await store.listMemories(owner)).length, 0);

  const audit = await store.recordAudit({
    ownerId: owner,
    sessionId: 's2',
    sessionTitle: 'Docs Sync',
    action: 'auto_advance',
    summary: 'Auto-approved docs sync per policy',
  });
  assert.equal(audit.action, 'auto_advance');
  assert.equal((await store.listAudits(owner)).length, 1);

  // Auto-resolve by session
  const resolvedCount = await store.resolveItemsBySession(owner, 's1', 'human_send');
  assert.equal(resolvedCount, 1);
  assert.equal((await store.getItem(owner, item1.id))?.status, 'resolved');
  assert.equal((await store.getItem(owner, item2.id))?.status, 'open');
}

test('cron parser & schedule calculator support 5-field cron, DST transitions, and strict edge-case guards', () => {
  const parsed = parseCronExpression('30 9 * * 1-5');
  assert.equal(parsed.normalized, '30 9 * * 1-5');
  assert.throws(() => parseCronExpression('bad cron'));

  // Impossible calendar dates must be rejected
  assert.throws(
    () => parseCronExpression('0 9 30 2 *'),
    (err: unknown) => err instanceof Error && /cannot match any calendar date/i.test(err.message),
  );
  assert.throws(
    () => parseCronExpression('0 9 31 4 *'),
    (err: unknown) => err instanceof Error && /cannot match any calendar date/i.test(err.message),
  );

  // Single-value + step syntax (e.g. 5/10) must be rejected instead of silently misparsed
  assert.throws(
    () => parseCronExpression('5/10 * * * *'),
    (err: unknown) => err instanceof Error && /use "\*\/10"/i.test(err.message),
  );
  assert.throws(
    () => parseCronExpression('0 2/4 * * *'),
    (err: unknown) => err instanceof Error && /use "\*\/4"/i.test(err.message),
  );

  // Invalid timezone must fail with invalid_timezone
  assert.throws(
    () => nextCronRun('0 9 * * *', 'Mars/Olympus_Mons', Date.parse('2026-12-23T00:00:00Z')),
    (err: unknown) =>
      err instanceof Error && (err as { code?: string }).code === 'invalid_timezone',
  );

  // Iteration cap protection must prevent runaway search loops
  assert.throws(
    () =>
      nextCronRun('0 9 29 2 *', 'UTC', Date.parse('2026-03-01T00:00:00Z'), { maxIterations: 1 }),
    (err: unknown) =>
      err instanceof Error && (err as { code?: string }).code === 'unreachable_cron_schedule',
  );

  // UTC fast path
  assert.equal(
    nextCronRun('15 10 * * *', 'UTC', Date.parse('2026-12-23T09:00:00Z')),
    '2026-12-23T10:15:00.000Z',
  );

  // America/New_York spring-forward: 2026-03-08 clocks jump 02:00 EST -> 03:00 EDT (07:00Z)
  // 02:30 does not exist on 2026-03-08; next real 02:30 is 2026-03-09 02:30 EDT (06:30Z)
  assert.equal(
    nextCronRun('30 2 * * *', 'America/New_York', Date.parse('2026-03-08T06:00:00Z')),
    '2026-03-09T06:30:00.000Z',
  );
  // 03:00 on spring-forward day fires at 07:00Z (EDT = UTC-4)
  assert.equal(
    nextCronRun('0 3 * * *', 'America/New_York', Date.parse('2026-03-08T06:00:00Z')),
    '2026-03-08T07:00:00.000Z',
  );

  // America/New_York fall-back: 2026-11-01 01:30 occurs twice — first at 05:30Z (EDT), then 06:30Z (EST)
  const nyFallFirst = nextCronRun(
    '30 1 * * *',
    'America/New_York',
    Date.parse('2026-11-01T05:00:00Z'),
  );
  assert.equal(nyFallFirst, '2026-11-01T05:30:00.000Z');
  const nyFallSecond = nextCronRun('30 1 * * *', 'America/New_York', Date.parse(nyFallFirst));
  assert.equal(nyFallSecond, '2026-11-01T06:30:00.000Z');

  // Europe/London spring-forward (2026-03-29 01:00 GMT -> 02:00 BST) & fall-back (2026-10-25 01:30 BST -> 01:30 GMT)
  assert.equal(
    nextCronRun('30 1 * * *', 'Europe/London', Date.parse('2026-03-29T00:30:00Z')),
    '2026-03-30T00:30:00.000Z',
  );
  const lonFallFirst = nextCronRun(
    '30 1 * * *',
    'Europe/London',
    Date.parse('2026-10-25T00:00:00Z'),
  );
  assert.equal(lonFallFirst, '2026-10-25T00:30:00.000Z');
  const lonFallSecond = nextCronRun('30 1 * * *', 'Europe/London', Date.parse(lonFallFirst));
  assert.equal(lonFallSecond, '2026-10-25T01:30:00.000Z');

  // 2026-12-23T00:00:00Z is 08:00 Asia/Shanghai
  const baseMs = Date.parse('2026-12-23T00:00:00Z');
  const next = computeNextScheduledDigest(
    {
      morningEnabled: true,
      morningTime: '09:30',
      eveningEnabled: true,
      eveningTime: '21:30',
      timezone: 'Asia/Shanghai',
    },
    baseMs,
  );
  assert.ok(next);
  assert.equal(next.trigger, 'morning');
  assert.equal(next.nextRunAt, '2026-12-23T01:30:00.000Z');

  const customNext = nextCronRun('0 14 * * *', 'Asia/Shanghai', baseMs);
  assert.equal(customNext, '2026-12-23T06:00:00.000Z');
});

test('SQLite and PostgreSQL stores are 100% symmetric', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sqlite = new SqliteBriefingStore(dir);
  t.after(() => sqlite.close());
  await runSymmetricStoreSuite(sqlite);

  const pg = new PGlite();
  t.after(() => pg.close());
  const pgStore = new PostgresBriefingStore(createPgliteContext(pg, 'briefing_test'));
  await pgStore.init();
  t.after(() => pgStore.close());
  await runSymmetricStoreSuite(pgStore);
});

test('Layer 1 deterministic collector enforces 2KB cap, watermark dedupe, anti-recursion, topology child filtering, and auto-resolve', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-collector-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SqliteBriefingStore(dir);
  t.after(() => store.close());

  const coordId = 'codex.aaaa.coordinator';
  const leadId = 'codex.aaaa.lead';
  const childId = 'codex.aaaa.child';
  const archivedId = 'codex.aaaa.archived';

  const cfg = store.getConfig('admin');
  store.saveConfig({ ...cfg, coordinatorSessionId: coordId });

  const topology = new Map<string, SessionTopologyInfo>([
    [leadId, { groupId: 'grp-1', groupTitle: 'Payments', role: 'lead', isManagedChild: false }],
    [
      childId,
      { groupId: 'grp-1', groupTitle: 'Payments', role: 'managed_child', isManagedChild: true },
    ],
  ]);

  const hugeConclusion = '完成阶段性重构。'.repeat(500);
  assert.ok(Buffer.byteLength(hugeConclusion, 'utf8') > 4096);

  const nativeListeners: Array<(e: PierEvent, meta: { cwd: string }) => void> = [];
  const pluginListeners: Array<(e: PierEvent) => void> = [];
  const humanSendListeners: Array<(sid: string) => void> = [];

  const stubHost = {
    stateDir: dir,
    options: {},
    onEvent(fn: (e: PierEvent, meta: { cwd: string }) => void) {
      nativeListeners.push(fn);
      return () => {};
    },
    onPluginEvent(fn: (e: PierEvent) => void) {
      pluginListeners.push(fn);
      return () => {};
    },
    onHumanSend(fn: (sid: string) => void) {
      humanSendListeners.push(fn);
      return () => {};
    },
    onHumanSendLifecycle() {
      return () => {};
    },
    async readSessionTopology() {
      return topology;
    },
    async listSessions() {
      return {
        sessions: [
          {
            id: coordId,
            agent: 'codex',
            title: 'Global Coord',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
          {
            id: leadId,
            agent: 'codex',
            title: 'Payments Lead',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
          {
            id: childId,
            agent: 'codex',
            title: 'Managed Worker',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
          {
            id: archivedId,
            agent: 'codex',
            title: 'Old Task',
            cwd: '/tmp',
            archived: true,
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
        ],
        issues: [],
      };
    },
    async readSession(sessionId: string) {
      return {
        session: {
          id: sessionId,
          agent: 'codex',
          title: sessionId,
          cwd: '/tmp',
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' as const },
        },
        access: { mode: 'reply' as const },
        messages: [
          { id: 'm1', turnId: 'turn-1', role: 'user' as const, text: 'Run task' },
          { id: 'm2', turnId: 'turn-1', role: 'assistant' as const, text: hugeConclusion },
        ],
      };
    },
    log() {},
  } as unknown as PierPluginServerHost;

  let coordTurnCompletedCalls = 0;
  const collector = new BriefingCollector(stubHost, store, {
    onCoordinatorTurnCompleted: () => {
      coordTurnCompletedCalls += 1;
    },
  });
  collector.start();
  t.after(() => collector.stop());

  const mkEvent = (
    cursor: number,
    source: 'native' | 'plugin',
    type: PierEvent['type'],
    sessionId: string,
    payload: Record<string, unknown>,
  ): PierEvent => ({
    cursor,
    source,
    type,
    sessionId,
    agent: 'codex',
    observedAt: new Date().toISOString(),
    payload,
  });

  // 1. Coordinator's own turn.completed must NEVER enqueue into buffer (anti-recursion)
  await collector.handleNativeEvent(
    mkEvent(1, 'native', 'turn.completed', coordId, { turnId: 'turn-c1' }),
  );
  assert.equal(coordTurnCompletedCalls, 1);
  assert.equal(store.countUnconsumedBuffer('admin'), 0);

  // 2. Managed child & archived sessions must be skipped from soft buffer
  await collector.handleNativeEvent(
    mkEvent(2, 'native', 'turn.completed', childId, { turnId: 'turn-ch1' }),
  );
  await collector.handleNativeEvent(
    mkEvent(3, 'native', 'turn.completed', archivedId, { turnId: 'turn-ar1' }),
  );
  assert.equal(store.countUnconsumedBuffer('admin'), 0);

  // 3. Lead session turn.completed is buffered with <= 2KB truncation & group metadata, and deduplicated by turnId
  await collector.handleNativeEvent(
    mkEvent(4, 'native', 'turn.completed', leadId, { turnId: 'turn-1' }),
  );
  await collector.handleNativeEvent(
    mkEvent(5, 'native', 'turn.completed', leadId, { turnId: 'turn-1' }),
  );
  const buffered = store.listUnconsumedBuffer('admin');
  assert.equal(buffered.length, 1);
  assert.equal(buffered[0]!.groupTitle, 'Payments');
  assert.ok(Buffer.byteLength(buffered[0]!.excerpt, 'utf8') <= 2052);
  assert.ok(truncateUtf8(hugeConclusion, 2048).endsWith('…'));

  // 4. Hard events enqueue immediately & human send auto-resolves
  await collector.handleNativeEvent(
    mkEvent(6, 'native', 'approval.requested', leadId, {
      title: 'Run migration',
      choices: ['Approve', 'Deny'],
    }),
  );
  await collector.handlePluginEvent(
    mkEvent(7, 'plugin', 'plugin.matters.delegation.escalated', leadId, {
      delegationId: 'del-1',
      title: 'Schema decision',
      reason: 'Pick A or B',
      options: ['Plan A', 'Plan B'],
    }),
  );
  assert.equal(store.countItems('admin').urgent, 2);

  await collector.handleHumanSend(leadId);
  assert.equal(store.countItems('admin').urgent, 0);
});

test('Layer 2 digest runner supports 0-model mode, fail-visible degradation, structured parsing, and digest_ready notification', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-digest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SqliteBriefingStore(dir);
  t.after(() => store.close());

  const coordId = 'codex.aaaa.coord';
  const workId = 'codex.aaaa.work';
  const emittedEvents: Array<{ type: string; payload?: Record<string, unknown> }> = [];
  let shouldFailSend = false;

  const coordReply = [
    '已完成增量梳理，结论如下：',
    '```json',
    JSON.stringify({
      items: [
        {
          dedupeKey: 'coord:work:release',
          sessionId: workId,
          priority: 'urgent',
          title: '确认灰度发布比例',
          summary: '集成测试全部通过，请选择灰度比例',
          suggestedOptions: ['方案 A：先放 10%', '方案 B：直接全量'],
          recommendedAction: '推荐方案 A',
        },
        {
          dedupeKey: 'coord:work:progress',
          sessionId: workId,
          priority: 'digest',
          title: '依赖清理进度同步',
          summary: '无须人工操作',
        },
      ],
      autoHandled: [
        {
          sessionId: workId,
          action: 'auto_docs_sync',
          summary: '依据策略记忆自动推进纯文档同步',
        },
      ],
    }),
    '```',
  ].join('\n');

  assert.ok(parseCoordinatorDigestPayload(coordReply));

  let coordMessages = [{ id: 'init-1', turnId: 't0', role: 'assistant' as const, text: 'Ready' }];

  const stubHost = {
    stateDir: dir,
    options: {},
    onEvent: () => () => {},
    onPluginEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    async listSessions() {
      return {
        sessions: [
          {
            id: coordId,
            agent: 'codex',
            title: 'Coordinator',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
          {
            id: workId,
            agent: 'codex',
            title: 'Release Lead',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
        ],
        issues: [],
      };
    },
    async readSession(sessionId: string) {
      return {
        session: {
          id: sessionId,
          agent: 'codex',
          title: sessionId,
          cwd: '/tmp',
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' as const },
        },
        access: { mode: 'reply' as const },
        messages: coordMessages,
      };
    },
    async sendSystemMessage(sessionId: string) {
      if (shouldFailSend) {
        throw new PierError('provider_down', 'Upstream model gateway 503', 503);
      }
      coordMessages = [
        ...coordMessages,
        {
          id: `reply-${Date.now()}`,
          turnId: 't-digest',
          role: 'assistant' as const,
          text: coordReply,
        },
      ];
      return { sessionId, requestId: 'req-1', delivery: 'start' as const };
    },
    emitPluginEvent(ev: { type: string; payload?: Record<string, unknown> }) {
      emittedEvents.push(ev);
    },
    log() {},
  } as unknown as PierPluginServerHost;

  const collector = new BriefingCollector(stubHost, store);
  const runner = new BriefingDigestRunner(stubHost, store, collector, { digestTimeoutMs: 2000 });
  t.after(() => runner.close());

  // Seed a deterministic item + soft buffer
  store.upsertItem({
    ownerId: 'admin',
    dedupeKey: 'det:failed:work',
    sessionId: workId,
    sessionTitle: 'Release Lead',
    source: 'deterministic',
    priority: 'failed',
    reason: 'turn.failed',
    title: 'Build failed',
    summary: 'Rate limit exceeded',
  });
  store.appendBuffer({
    ownerId: 'admin',
    sessionId: workId,
    sessionTitle: 'Release Lead',
    turnId: 't-work-1',
    excerpt: 'Tests passed, awaiting canary decision.',
    eventAt: new Date().toISOString(),
  });

  // 1. Unbound coordinator fails visibly without losing buffer or deterministic items
  const failUnbound = await runner.runDigest('admin', 'manual', { force: true });
  assert.equal(failUnbound.ok, false);
  assert.equal(failUnbound.errorCode, 'coordinator_not_configured');
  assert.equal(store.countUnconsumedBuffer('admin'), 1);
  assert.equal(store.countItems('admin').failed, 1);

  // 2. Deterministic-only (0-model) succeeds cleanly with 0 model calls
  store.saveConfig({ ...store.getConfig('admin'), deterministicOnly: true });
  const detResult = await runner.runDigest('admin', 'manual', { force: true });
  assert.equal(detResult.ok, true);
  assert.equal(detResult.deterministicOnly, true);

  // 3. Bind coordinator + simulate model channel outage -> fail-visible error
  store.saveConfig({
    ...store.getConfig('admin'),
    deterministicOnly: false,
    coordinatorSessionId: coordId,
    notifyDigestEnabled: true,
  });
  shouldFailSend = true;
  const failOutage = await runner.runDigest('admin', 'manual', { force: true });
  assert.equal(failOutage.ok, false);
  assert.equal(failOutage.errorCode, 'provider_down');
  assert.equal(store.getDigestState('admin').consecutiveFailures, 1);

  // 4. Recover channel -> morning digest parses structured JSON, writes items + audits, consumes buffer, emits briefing.digest_ready!
  shouldFailSend = false;
  const okResult = await runner.runDigest('admin', 'morning', { force: true });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.persistedItemsCount, 2);
  assert.equal(okResult.autoHandledCount, 1);
  assert.equal(okResult.consumedBufferCount, 1);
  assert.equal(store.countUnconsumedBuffer('admin'), 0);
  assert.equal(store.listAudits('admin').length, 1);
  assert.equal(emittedEvents.length, 1);
  assert.equal(emittedEvents[0]!.type, 'briefing.digest_ready');
  assert.equal(emittedEvents[0]!.payload?.urgentCount, 1);

  // Verify scheduler debounce arming without idle polling
  const scheduler = new BriefingScheduler(store, {
    onTriggerDigest: async () => {},
  });
  t.after(() => scheduler.stop());
  assert.equal(scheduler.hasPendingDebounce('admin'), false);
  await scheduler.notifyBufferAppended('admin');
  assert.equal(scheduler.hasPendingDebounce('admin'), true);
  scheduler.cancelDebounce('admin');
  assert.equal(scheduler.hasPendingDebounce('admin'), false);
});

test('Full HTTP + MCP + CLI + Multi-tenant isolation + Matters topology integration', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-int-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const delivered: Array<{ nativeId: string; text: string }> = [];
  const sessions: NativeSession[] = [
    {
      nativeId: 's-lead',
      title: 'Checkout Lead',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    {
      nativeId: 's-coord',
      title: 'Global Coordinator',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
  ];
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [...sessions];
    },
    async lookup(nativeId) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('not_found', 'Not found', 404);
      return found;
    },
    async read(nativeId) {
      const session = await this.lookup(nativeId);
      return {
        session,
        access: { mode: 'reply' },
        messages: [
          { id: 'm1', turnId: 't1', role: 'user', text: 'start' },
          { id: 'm2', turnId: 't1', role: 'assistant', text: 'ready' },
        ],
      };
    },
    async send(nativeId, text) {
      await this.lookup(nativeId);
      delivered.push({ nativeId, text });
      return { nativeId };
    },
    async create(cwd, text) {
      const nativeId = `created-${sessions.length + 1}`;
      sessions.push({
        nativeId,
        title: text.slice(0, 32),
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
  };

  const journal = new SendJournal(dir);
  const service = new PierService(
    [{ adapter, source: 'codex.aaaaaaaaaaaaaaaaaaaaaaaa' }],
    () => true,
  );
  const server = buildServer({
    journal,
    service,
    plugins: [createMattersPlugin(), createBriefingPlugin({ digestTimeoutMs: 1000 })],
    policy: {
      resolvePrincipal: (req) => {
        if (req.headers.authorization === 'Bearer user-a') return { role: 'user', id: 'user-a' };
        if (req.headers.authorization === 'Bearer user-b') return { role: 'user', id: 'user-b' };
        return undefined;
      },
      authorizeResource: async (principal, _action, resource) =>
        principal.role === 'admin' || resource.ownerId === principal.id,
      authorizeSession: async (principal, _action, ctx) =>
        principal.role === 'admin' ||
        (principal.id === 'user-a' && ctx.sessionId.endsWith('s-lead')),
    },
  });
  t.after(() => server.close());
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const adminHeaders = { authorization: `Bearer ${journal.token}` };

  const catalogRes = await server.inject({
    method: 'GET',
    url: '/api/sessions',
    headers: adminHeaders,
  });
  const catalog = catalogRes.json<{ sessions: Array<{ id: string; title: string }> }>();
  const leadId = catalog.sessions.find((s) => s.title === 'Checkout Lead')!.id;
  const coordId = catalog.sessions.find((s) => s.title === 'Global Coordinator')!.id;

  // Bind coordinator via PATCH /api/plugins/briefing/config
  const cfgRes = await server.inject({
    method: 'PATCH',
    url: '/api/plugins/briefing/config',
    headers: adminHeaders,
    payload: { coordinatorSessionId: coordId, morningEnabled: true, morningTime: '09:30' },
  });
  assert.equal(cfgRes.statusCode, 200);

  // Upsert coordinator item via MCP tool endpoint
  const mcpUpsert = await server.inject({
    method: 'POST',
    url: '/api/agent/tools/briefing_upsert_item',
    headers: adminHeaders,
    payload: {
      dedupeKey: 'coord:checkout:1',
      sessionId: leadId,
      priority: 'urgent',
      title: '支付网关方案拍板',
      summary: '请在方案 A 与方案 B 中选择',
      suggestedOptions: ['方案 A', '方案 B'],
    },
  });
  assert.equal(mcpUpsert.statusCode, 200);
  const itemId = mcpUpsert.json<{ item: { id: string } }>().item.id;

  // Multi-tenant isolation: user-b cannot reply to admin's item or read admin's config/items
  const userBList = await server.inject({
    method: 'GET',
    url: '/api/plugins/briefing/items',
    headers: { authorization: 'Bearer user-b' },
  });
  assert.equal(userBList.statusCode, 200);
  assert.equal(userBList.json<{ items: unknown[] }>().items.length, 0);

  const userBReply = await server.inject({
    method: 'POST',
    url: `/api/plugins/briefing/items/${itemId}/reply`,
    headers: { authorization: 'Bearer user-b' },
    payload: { text: 'hijack' },
  });
  assert.equal(userBReply.statusCode, 404);

  // Unauthenticated request fails closed (401/403)
  const unauthRes = await server.inject({ method: 'GET', url: '/api/plugins/briefing/status' });
  assert.ok(unauthRes.statusCode === 401 || unauthRes.statusCode === 403);

  // Inline reply delivers to target session with stable requestId and auto-resolves item
  const replyRes = await server.inject({
    method: 'POST',
    url: `/api/plugins/briefing/items/${itemId}/reply`,
    headers: adminHeaders,
    payload: { text: '方案 A', requestId: 'req-inline-1' },
  });
  assert.equal(replyRes.statusCode, 200);
  assert.equal(replyRes.json<{ item: { status: string } }>().item.status, 'resolved');
  assert.ok(delivered.some((d) => d.nativeId === 's-lead' && d.text === '方案 A'));

  // Coordinator chat delivers to coordinator session
  const chatRes = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/coordinator/chat',
    headers: adminHeaders,
    payload: { text: '1 按方案 A 发下去，以后纯文档同步直接推' },
  });
  assert.equal(chatRes.statusCode, 200);
  assert.ok(delivered.some((d) => d.nativeId === 's-coord'));

  // CLI parity smoke test via real subprocess with PIER_PLUGINS
  const cliEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_PORT: new URL(baseUrl).port,
    PIER_TOKEN: journal.token,
    PIER_STATE_DIR: dir,
    PIER_PLUGINS: resolve('plugins/briefing'),
  };
  const statusCli = await execFileAsync(
    process.execPath,
    [cliEntry, 'briefing', 'status', '--json'],
    {
      env: cliEnv,
    },
  );
  const parsedStatus = JSON.parse(statusCli.stdout) as {
    ownerId: string;
    config: { coordinatorSessionId: string };
  };
  assert.equal(parsedStatus.ownerId, 'admin');
  assert.equal(parsedStatus.config.coordinatorSessionId, coordId);

  // Avoid unused import warning for BriefingService type verification
  assert.equal(typeof BriefingService, 'function');
});
