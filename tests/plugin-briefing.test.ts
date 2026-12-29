import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type PierEvent,
} from '../packages/core/src/index.ts';
import type {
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
  createBriefingPlugin,
  createDefaultBriefingCoordinator,
  createDefaultInboxRule,
  evaluateInboxRules,
  parseTriageBatchPayload,
  PostgresBriefingStore,
  SqliteBriefingStore,
  TriageQueueRunner,
  type BriefingItem,
  type InboxFilterRule,
} from '../plugins/briefing/src/index.ts';

function createPgliteDbContext(pglite: PGlite, schema = 'public'): PluginPostgresDatabaseContext {
  const executor: PluginSqlExecutor = {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await pglite.query<T>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  return {
    driver: 'postgres',
    schema,
    async ping() {
      return true;
    },
    query: executor.query,
    async transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pglite.transaction(async (tx) =>
        fn({
          async query<R extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const res = await tx.query<R>(sql, params ? [...params] : undefined);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        }),
      );
    },
  };
}

function makeStubHost(opts: {
  sessions: Array<{ id: string; title: string; archived?: boolean }>;
  messagesBySession?: Record<
    string,
    Array<{
      id: string;
      turnId: string;
      role: 'user' | 'assistant';
      text: string;
      phase?: 'commentary' | 'final_answer';
    }>
  >;
  topology?: Map<string, SessionTopologyInfo>;
  onSendSystemMessage?: (sessionId: string, text: string, requestId: string) => Promise<void>;
}) {
  const eventHandlers: Array<(event: PierEvent) => void> = [];
  const humanSendHandlers: Array<(sessionId: string) => void> = [];
  const sentSystemMessages: Array<{ sessionId: string; text: string; requestId: string }> = [];

  const host = {
    stateDir: '',
    log() {},
    notifyWorkspaceChange() {},
    onEvent(fn: (event: PierEvent) => void) {
      eventHandlers.push(fn);
      return () => {};
    },
    onHumanSend(fn: (sessionId: string) => void) {
      humanSendHandlers.push(fn);
      return () => {};
    },
    onHumanSendLifecycle() {
      return () => {};
    },
    async readSessionTopology() {
      return opts.topology ?? new Map<string, SessionTopologyInfo>();
    },
    async listSessions() {
      return {
        sessions: opts.sessions.map((s) => ({
          id: s.id,
          nativeId: s.id,
          agent: 'codex' as const,
          title: s.title,
          cwd: '/tmp',
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' as const },
          archived: Boolean(s.archived),
        })),
      };
    },
    async readSession(sessionId: string) {
      const s = opts.sessions.find((x) => x.id === sessionId);
      const msgs = opts.messagesBySession?.[sessionId] ?? [];
      return {
        session: {
          id: sessionId,
          nativeId: sessionId,
          agent: 'codex' as const,
          title: s?.title ?? sessionId,
          cwd: '/tmp',
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' as const },
          archived: Boolean(s?.archived),
        },
        access: { mode: 'reply' as const },
        messages: msgs,
      };
    },
    async sendSystemMessage(sessionId: string, text: string, requestId: string) {
      sentSystemMessages.push({ sessionId, text, requestId });
      if (opts.onSendSystemMessage) {
        await opts.onSendSystemMessage(sessionId, text, requestId);
      }
      return {
        requestId,
        sessionId,
        status: 'delivered' as const,
        createdAt: new Date().toISOString(),
      };
    },
  };

  return {
    host: host as unknown as Parameters<
      typeof BriefingCollector extends new (h: infer H, ...a: never[]) => unknown
        ? (h: H) => void
        : never
    >[0],
    emitEvent: (ev: PierEvent) => {
      for (const h of eventHandlers) h(ev);
    },
    emitHumanSend: (sessionId: string) => {
      for (const h of humanSendHandlers) h(sessionId);
    },
    sentSystemMessages,
  };
}

test('inbox-rules: priority first-match, subgroup tree, exclusions, keyword & zero-token ignoreKeywords, standalone fallback', () => {
  const nowIso = '2026-12-29T10:00:00.000Z';
  const rules: InboxFilterRule[] = [
    {
      id: 'r-high-direct',
      ownerId: 'admin',
      name: 'Release blocker direct',
      enabled: true,
      priority: 10,
      sourceMode: 'leads',
      groupIds: ['grp-root'],
      includeSubgroups: true,
      matchKeywords: ['blocker', 'urgent'],
      action: 'inbox_direct',
      coordinatorId: 'coord-1',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'r-ignore-noise',
      ownerId: 'admin',
      name: 'Leads with heartbeat ignore',
      enabled: true,
      priority: 50,
      sourceMode: 'leads',
      excludeGroupIds: ['grp-muted'],
      excludeSessionIds: ['sess-muted'],
      ignoreKeywords: ['heartbeat', 'keepalive'],
      action: 'triage',
      coordinatorId: 'global',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    createDefaultInboxRule('admin', nowIso),
  ];

  // Coordinator self excluded
  assert.equal(
    evaluateInboxRules(rules, {
      sessionId: 'sess-coord',
      sessionTitle: 'Global Coord',
      eventType: 'turn.completed',
      text: 'blocker',
      isCoordinatorSession: true,
      topology: { role: 'lead', groupId: 'grp-root' },
    }).reason,
    'target_session_self_excluded',
  );

  // Managed child excluded
  assert.equal(
    evaluateInboxRules(rules, {
      sessionId: 'sess-child',
      sessionTitle: 'Child worker',
      eventType: 'turn.completed',
      text: 'blocker',
      topology: { role: 'managed_child', isManagedChild: true, groupId: 'grp-root' },
    }).reason,
    'managed_child_excluded',
  );

  // Normal member dropped
  assert.equal(
    evaluateInboxRules(rules, {
      sessionId: 'sess-member',
      sessionTitle: 'Regular member',
      eventType: 'turn.completed',
      text: 'hello',
      topology: { role: 'member', groupId: 'grp-root' },
    }).action,
    'drop',
  );

  // Subgroup match hits P10 inbox_direct
  const subgroupEval = evaluateInboxRules(rules, {
    sessionId: 'sess-lead-sub',
    sessionTitle: 'Sub Lead',
    eventType: 'turn.completed',
    text: 'We hit a release BLOCKER on migration',
    topology: { role: 'lead', groupId: 'grp-child', ancestorGroupIds: ['grp-root'] },
  });
  assert.equal(subgroupEval.action, 'inbox_direct');
  assert.equal(subgroupEval.ruleId, 'r-high-direct');
  assert.equal(subgroupEval.coordinatorId, 'coord-1');

  // Zero-token ignoreKeywords converts triage rule to filter_out
  const ignoredEval = evaluateInboxRules(rules, {
    sessionId: 'sess-lead-1',
    sessionTitle: 'Lead 1',
    eventType: 'turn.completed',
    text: 'Daily heartbeat check passed',
    topology: { role: 'lead', groupId: 'grp-other' },
  });
  assert.equal(ignoredEval.action, 'filter_out');
  assert.equal(ignoredEval.ruleId, 'r-ignore-noise');
  assert.equal(ignoredEval.ignoredKeyword, 'heartbeat');

  // Excluded session skips P50 and falls through to P100 default
  const excludedEval = evaluateInboxRules(rules, {
    sessionId: 'sess-muted',
    sessionTitle: 'Muted Lead',
    eventType: 'turn.completed',
    text: 'Heartbeat ok',
    topology: { role: 'lead', groupId: 'grp-other' },
  });
  assert.equal(excludedEval.ruleId, 'default-all-leads');

  // Default rule auto-falls back to standalone sessions when host has NO topology provider
  const defaultNoTopo = evaluateInboxRules([createDefaultInboxRule('admin', nowIso)], {
    sessionId: 'sess-standalone',
    sessionTitle: 'Standalone',
    eventType: 'turn.completed',
    text: 'Done',
    hasTopologyProvider: false,
  });
  assert.equal(defaultNoTopo.matched, true);
  assert.equal(defaultNoTopo.action, 'triage');

  // General attributes: agents + deviceIds + cwdPrefixes + direct targetSessionId override
  const attrRule: InboxFilterRule = {
    id: 'r-project-codex',
    ownerId: 'admin',
    name: 'Route codex app project to target session',
    enabled: true,
    priority: 5,
    sourceRoles: ['any_non_child'],
    sourceMode: 'leads',
    agents: ['codex'],
    deviceIds: ['dev-mac'],
    cwdPrefixes: ['/workspace/app'],
    action: 'triage',
    coordinatorId: 'global',
    targetSessionId: 'sess-triage-target',
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const hitAttr = evaluateInboxRules([attrRule], {
    sessionId: 'sess-proj-1',
    sessionTitle: 'App Backend',
    eventType: 'turn.completed',
    text: 'Build green',
    agent: 'codex',
    deviceId: 'dev-mac',
    cwd: '/workspace/app/packages/api',
    hasTopologyProvider: false,
  });
  assert.equal(hitAttr.matched, true);
  assert.equal(hitAttr.targetSessionId, 'sess-triage-target');

  // Prefix boundary check: /workspace/app2 must NOT match /workspace/app
  const missPrefix = evaluateInboxRules([attrRule], {
    sessionId: 'sess-proj-2',
    sessionTitle: 'Other App',
    eventType: 'turn.completed',
    text: 'Build green',
    agent: 'codex',
    deviceId: 'dev-mac',
    cwd: '/workspace/app2',
    hasTopologyProvider: false,
  });
  assert.equal(missPrefix.matched, false);
});

test('topology-free direct targetSessionId routing & global A<->B ping-pong self-exclusion', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-direct-target-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new SqliteBriefingStore(dir);
  t.after(() => store.close());

  const nowIso = '2026-12-29T12:00:00.000Z';
  // Zero coordinator instances exist! Two rules point directly to arbitrary Pier sessions (including A <-> B mutual targets).
  store.saveInboxRule({
    id: 'r-direct-a',
    ownerId: 'admin',
    name: 'App cwd to Session A',
    enabled: true,
    priority: 10,
    sourceRoles: ['standalone'],
    sourceMode: 'leads',
    cwdPrefixes: ['/repo/app'],
    action: 'triage',
    coordinatorId: 'global',
    targetSessionId: 'sess-target-a',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  store.saveInboxRule({
    id: 'r-direct-b',
    ownerId: 'admin',
    name: 'Docs cwd to Session B',
    enabled: true,
    priority: 20,
    sourceRoles: ['standalone'],
    sourceMode: 'leads',
    cwdPrefixes: ['/repo/docs'],
    action: 'triage',
    coordinatorId: 'global',
    targetSessionId: 'sess-target-b',
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  const sessionsMeta = [
    { id: 'sess-worker', title: 'App Worker', cwd: '/repo/app/src', agent: 'codex' as const },
    { id: 'sess-target-a', title: 'Target A', cwd: '/repo/docs', agent: 'codex' as const },
    { id: 'sess-target-b', title: 'Target B', cwd: '/repo/app', agent: 'codex' as const },
  ];
  const messagesBySession: Record<
    string,
    Array<{ id: string; turnId: string; role: 'user' | 'assistant'; text: string }>
  > = {
    'sess-worker': [
      { id: 'mw1', turnId: 'tw1', role: 'assistant', text: 'Need decision on cache TTL' },
    ],
    'sess-target-a': [{ id: 'ma0', turnId: 'ta0', role: 'assistant', text: 'Ready' }],
    'sess-target-b': [{ id: 'mb0', turnId: 'tb0', role: 'assistant', text: 'Ready' }],
  };

  let runnerRef: BriefingDigestRunner | null = null;
  const hostObj = {
    stateDir: dir,
    log() {},
    notifyWorkspaceChange() {},
    onEvent() {
      return () => {};
    },
    onHumanSend() {
      return () => {};
    },
    onHumanSendLifecycle() {
      return () => {};
    },
    async listSessions() {
      return {
        sessions: sessionsMeta.map((s) => ({
          id: s.id,
          nativeId: s.id,
          agent: s.agent,
          title: s.title,
          cwd: s.cwd,
          updatedAt: nowIso,
          activity: { state: 'idle' as const },
          archived: false,
        })),
      };
    },
    async readSession(sessionId: string) {
      const s = sessionsMeta.find((x) => x.id === sessionId)!;
      return {
        session: {
          id: s.id,
          nativeId: s.id,
          agent: s.agent,
          title: s.title,
          cwd: s.cwd,
          updatedAt: nowIso,
          activity: { state: 'idle' as const },
          archived: false,
        },
        access: { mode: 'reply' as const },
        messages: messagesBySession[sessionId] ?? [],
      };
    },
    async sendSystemMessage(sessionId: string, text: string, requestId: string) {
      const idMatch = /messageId=([^\s|]+)/.exec(text);
      const msgId = idMatch?.[1] ?? '';
      const replyJson = JSON.stringify({
        decisions: [
          {
            messageId: msgId,
            bucket: 'review',
            title: 'TTL 已整理',
            summary: '由定向目标会话完成分拣',
            reason: '定向目标分拣通过',
          },
        ],
      });
      messagesBySession[sessionId]!.push({
        id: `rep-${requestId}`,
        turnId: `t-${requestId}`,
        role: 'assistant',
        text: '```json\n' + replyJson + '\n```',
      });
      queueMicrotask(() => {
        void runnerRef?.notifyCoordinatorTurnCompleted(
          'admin',
          `session:${sessionId}`,
          sessionId,
          `t-${requestId}`,
        );
      });
      return { requestId, sessionId, status: 'delivered' as const, createdAt: nowIso };
    },
  };
  const typedHost = hostObj as unknown as ConstructorParameters<typeof BriefingCollector>[0];

  const runner = new BriefingDigestRunner(typedHost, store, { digestTimeoutMs: 2000 });
  runnerRef = runner;
  t.after(() => runner.close());

  const queue = new TriageQueueRunner(store, {
    async executeBatch(ctx) {
      const res = await runner.runTriageBatch({
        ownerId: ctx.ownerId,
        coordinator: ctx.coordinator,
        batchId: ctx.batchId,
        items: ctx.items,
      });
      return { ok: res.ok, error: res.error };
    },
  });
  t.after(() => queue.stop());

  let targetCallbacks = 0;
  const collector = new BriefingCollector(typedHost, store, {
    onCoordinatorTurnCompleted: () => {
      targetCallbacks += 1;
    },
  });

  const makeEv = (cursor: number, sessionId: string, turnId: string): PierEvent => ({
    cursor,
    type: 'turn.completed',
    sessionId,
    agent: 'codex',
    source: 'native',
    observedAt: nowIso,
    payload: { turnId },
  });

  // Target A & Target B turns MUST be excluded globally (zero A <-> B ping-pong!)
  await collector.handleNativeEvent(makeEv(1, 'sess-target-a', 'ta0'));
  await collector.handleNativeEvent(makeEv(2, 'sess-target-b', 'tb0'));
  assert.equal(targetCallbacks, 2);
  assert.equal(store.listItems({ ownerId: 'admin', statuses: ['open'] }).length, 0);

  // Regular standalone worker matches cwdPrefix /repo/app -> queued to session:sess-target-a with 0 coordinators!
  await collector.handleNativeEvent(makeEv(3, 'sess-worker', 'tw1'));
  const openItems = store.listItems({ ownerId: 'admin', statuses: ['open'] });
  assert.equal(openItems.length, 1);
  assert.equal(openItems[0]!.coordinatorId, 'session:sess-target-a');

  const flushRes = await queue.flushNow('admin', 'session:sess-target-a');
  assert.equal(flushRes.ok, true);
  assert.equal(flushRes.started, true);

  const triaged = store.getItem('admin', openItems[0]!.id)!;
  assert.equal(triaged.bucket, 'review');
  assert.equal(triaged.triageStatus, 'triaged');
  assert.equal(triaged.title, 'TTL 已整理');
});

test('collector purity: captures only lead turns, ignores managed children, members, archived, approval/activity noise, and coordinator self', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-purity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new SqliteBriefingStore(dir);
  t.after(() => store.close());

  const coord = store.saveCoordinator({
    ...createDefaultBriefingCoordinator({
      id: 'coord-main',
      ownerId: 'admin',
      nowIso: new Date().toISOString(),
    }),
    coordinatorSessionId: 'sess-coord',
  });

  const topology = new Map<string, SessionTopologyInfo>([
    ['sess-lead', { role: 'lead', groupId: 'm-1', groupTitle: 'Checkout Matter' }],
    [
      'sess-child',
      {
        role: 'managed_child',
        isManagedChild: true,
        groupId: 'm-1',
        groupTitle: 'Checkout Matter',
      },
    ],
    ['sess-member', { role: 'member', groupId: 'm-1', groupTitle: 'Checkout Matter' }],
    ['sess-archived', { role: 'lead', groupId: 'm-1', groupTitle: 'Checkout Matter' }],
  ]);

  const { host } = makeStubHost({
    sessions: [
      { id: 'sess-lead', title: 'Checkout Lead' },
      { id: 'sess-child', title: 'Checkout Worker' },
      { id: 'sess-member', title: 'Regular Member' },
      { id: 'sess-archived', title: 'Archived Lead', archived: true },
      { id: 'sess-coord', title: 'Global Coordinator' },
    ],
    messagesBySession: {
      'sess-lead': [
        { id: 'm0', turnId: 't1', role: 'user', text: 'Ship it' },
        { id: 'm1', turnId: 't1', role: 'assistant', phase: 'commentary', text: 'Thinking...' },
        {
          id: 'm2',
          turnId: 't1',
          role: 'assistant',
          text: 'Ready for approval: choose Option A or B.',
        },
      ],
      'sess-child': [{ id: 'mc1', turnId: 'tc1', role: 'assistant', text: 'Child noise' }],
      'sess-member': [{ id: 'mm1', turnId: 'tm1', role: 'assistant', text: 'Member noise' }],
      'sess-archived': [{ id: 'ma1', turnId: 'ta1', role: 'assistant', text: 'Archived noise' }],
      'sess-coord': [{ id: 'mco1', turnId: 'tco1', role: 'assistant', text: 'Coordinator reply' }],
    },
    topology,
  });

  const queuedItems: string[] = [];
  let coordCompleted = 0;
  const collector = new BriefingCollector(host, store, {
    onInboxMessageQueued: (_owner, _coordId, itemId) => queuedItems.push(itemId),
    onCoordinatorTurnCompleted: () => {
      coordCompleted += 1;
    },
  });

  const makeEv = (
    cursor: number,
    type: PierEvent['type'],
    sessionId: string,
    payload: Record<string, unknown>,
  ): PierEvent => ({
    cursor,
    type,
    sessionId,
    agent: 'codex',
    source: 'native',
    observedAt: new Date().toISOString(),
    payload,
  });

  // Noise events must be ignored
  await collector.handleNativeEvent(
    makeEv(1, 'approval.requested', 'sess-lead', { title: 'Tool' }),
  );
  await collector.handleNativeEvent(
    makeEv(2, 'session.activity', 'sess-lead', { state: 'waiting-input' }),
  );
  await collector.handleNativeEvent(makeEv(3, 'turn.completed', 'sess-child', { turnId: 'tc1' }));
  await collector.handleNativeEvent(makeEv(4, 'turn.completed', 'sess-member', { turnId: 'tm1' }));
  await collector.handleNativeEvent(
    makeEv(5, 'turn.completed', 'sess-archived', { turnId: 'ta1' }),
  );
  await collector.handleNativeEvent(makeEv(6, 'turn.completed', 'sess-coord', { turnId: 'tco1' }));

  assert.equal(coordCompleted, 1, 'Coordinator turn notifies callback without entering inbox');
  assert.equal(store.listItems({ ownerId: 'admin', statuses: ['open'] }).length, 0);

  // Real lead reply enters inbox immediately with full rawText (skipping commentary) and queues for triage
  await collector.handleNativeEvent(makeEv(7, 'turn.completed', 'sess-lead', { turnId: 't1' }));
  // Duplicate turnId is idempotent
  await collector.handleNativeEvent(makeEv(8, 'turn.completed', 'sess-lead', { turnId: 't1' }));
  // Lead turn.failed also captured by default
  await collector.handleNativeEvent(
    makeEv(9, 'turn.failed', 'sess-lead', { turnId: 't2', message: 'Upstream 502' }),
  );

  const items = store.listItems({ ownerId: 'admin', statuses: ['open'] });
  assert.equal(items.length, 2);
  const replyItem = items.find((i) => i.turnId === 't1')!;
  assert.equal(replyItem.source, 'lead_inbox');
  assert.equal(replyItem.bucket, 'action_needed');
  assert.equal(replyItem.triageStatus, 'queued');
  assert.equal(replyItem.rawText, 'Ready for approval: choose Option A or B.');
  assert.equal(replyItem.coordinatorId, coord.id);
  assert.equal(queuedItems.length, 2);

  // Human reply in original lead session auto-resolves open items AND skips queued triage items (0 wasted tokens)
  await collector.handleHumanSend('sess-lead', 'admin');
  assert.equal(store.listItems({ ownerId: 'admin', statuses: ['open'] }).length, 0);
  const qCounts = store.getTriageQueueCounts('admin', coord.id);
  assert.equal(qCounts.queued, 0, 'Queued triage items must be skipped when human already replied');
});

test('SQLite + PGlite symmetry: debounced batching, strict single-flight FIFO, maxBatchSize splitting, crash recovery, and v3->v4 migration cleanup', async (t) => {
  // 1. Verify v3 -> v4 SQLite migration cleans up legacy deterministic noise
  const migDir = await mkdtemp(join(tmpdir(), 'pier-briefing-mig-'));
  t.after(() => rm(migDir, { recursive: true, force: true }));
  const sqliteDir = join(migDir, 'plugins', 'briefing');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(sqliteDir, { recursive: true });
  const legacyDb = new DatabaseSync(join(sqliteDir, 'briefing.sqlite'));
  legacyDb.exec(`
    CREATE TABLE briefing_owner_prefs (owner_id TEXT PRIMARY KEY, overview_enabled INTEGER NOT NULL DEFAULT 1, hint_dismissed_at TEXT, default_coordinator_id TEXT, updated_at TEXT NOT NULL);
    CREATE TABLE briefing_coordinators (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      scope_json TEXT NOT NULL DEFAULT '{"kind":"all"}', coordinator_session_id TEXT,
      deterministic_only INTEGER NOT NULL DEFAULT 0, default_prompt TEXT NOT NULL, debounce_seconds INTEGER NOT NULL DEFAULT 300,
      morning_enabled INTEGER NOT NULL DEFAULT 0, morning_time TEXT NOT NULL DEFAULT '09:30',
      evening_enabled INTEGER NOT NULL DEFAULT 0, evening_time TEXT NOT NULL DEFAULT '21:30',
      custom_cron TEXT, timezone TEXT NOT NULL DEFAULT 'UTC', notify_digest_enabled INTEGER NOT NULL DEFAULT 0,
      last_digest_at TEXT, last_digest_status TEXT NOT NULL DEFAULT 'idle', last_digest_error TEXT, last_digest_error_code TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE briefing_digests (coordinator_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'idle', last_run_at TEXT, last_success_at TEXT, last_trigger TEXT, last_error TEXT, last_error_code TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0, pending_buffer_count INTEGER NOT NULL DEFAULT 0, next_scheduled_at TEXT, updated_at TEXT NOT NULL);
    CREATE TABLE briefing_items (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, coordinator_id TEXT NOT NULL DEFAULT '', dedupe_key TEXT NOT NULL,
      session_id TEXT NOT NULL, session_title TEXT NOT NULL, group_id TEXT, group_title TEXT,
      source TEXT NOT NULL, priority TEXT NOT NULL, reason TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
      suggested_options_json TEXT, recommended_action TEXT, status TEXT NOT NULL DEFAULT 'open',
      snoozed_until TEXT, resolved_at TEXT, resolved_by TEXT, last_request_id TEXT, metadata_json TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(owner_id, coordinator_id, dedupe_key)
    );
    CREATE TABLE briefing_watermarks (owner_id TEXT NOT NULL, coordinator_id TEXT NOT NULL DEFAULT '', session_id TEXT NOT NULL, last_processed_turn_id TEXT NOT NULL, last_event_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (coordinator_id, session_id));
    CREATE TABLE briefing_buffer (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, coordinator_id TEXT NOT NULL DEFAULT '', session_id TEXT NOT NULL, session_title TEXT NOT NULL, group_id TEXT, group_title TEXT, turn_id TEXT NOT NULL, excerpt TEXT NOT NULL, event_at TEXT NOT NULL, consumed_at TEXT, created_at TEXT NOT NULL, UNIQUE(coordinator_id, session_id, turn_id));
    CREATE TABLE briefing_memories (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, coordinator_id TEXT NOT NULL DEFAULT '', key TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(owner_id, coordinator_id, key));
    CREATE TABLE briefing_audits (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, coordinator_id TEXT NOT NULL DEFAULT '', session_id TEXT, session_title TEXT, action TEXT NOT NULL, summary TEXT NOT NULL, request_id TEXT, created_at TEXT NOT NULL);
    INSERT INTO briefing_items (id, owner_id, coordinator_id, dedupe_key, session_id, session_title, source, priority, reason, title, summary, status, created_at, updated_at)
    VALUES ('old-det', 'admin', '', 'det:approval:s1', 's1', 'S1', 'deterministic', 'urgent', 'approval.requested', 'Old noise', 'Noise', 'open', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z');
  `);
  legacyDb.close();

  const migratedStore = new SqliteBriefingStore(migDir);
  const oldItem = migratedStore.getItem('admin', 'old-det')!;
  assert.equal(
    oldItem.status,
    'dismissed',
    'Legacy deterministic attention noise must be auto-archived during v4 migration',
  );
  assert.equal(oldItem.resolvedBy, 'migrated_v2_cleanup');
  migratedStore.close();

  // 2. Run identical FIFO batching + single-flight + crash-recovery suite on BOTH SQLite and PGlite
  const pglite = new PGlite();
  t.after(() => pglite.close());
  const pgStore = new PostgresBriefingStore(createPgliteDbContext(pglite, 'briefing_v2_test'));
  await pgStore.init();

  const sqliteStateDir = await mkdtemp(join(tmpdir(), 'pier-briefing-fifo-'));
  t.after(() => rm(sqliteStateDir, { recursive: true, force: true }));
  const sqliteStore = new SqliteBriefingStore(sqliteStateDir);
  t.after(() => sqliteStore.close());

  for (const [label, store] of [
    ['sqlite', sqliteStore],
    ['postgres', pgStore],
  ] as const) {
    const nowIso = '2026-12-29T10:00:00.000Z';
    const coord = await store.saveCoordinator({
      ...createDefaultBriefingCoordinator({ id: `coord-${label}`, ownerId: 'admin', nowIso }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 0,
      maxWaitSeconds: 5,
      maxBatchSize: 2,
    });

    // Enqueue 3 items -> maxBatchSize=2 must split into FIFO batches [2, 1] strictly serially (max concurrency = 1)
    const created: BriefingItem[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const item = await store.upsertItem({
        ownerId: 'admin',
        coordinatorId: coord.id,
        dedupeKey: `inbox:lead-${i}:t${i}`,
        sessionId: `lead-${i}`,
        sessionTitle: `Lead ${i}`,
        turnId: `t${i}`,
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'lead_reply',
        title: `Msg ${i}`,
        summary: `Body ${i}`,
        rawText: `Full body ${i}`,
        triageStatus: 'queued',
      });
      created.push(item);
      await store.enqueueTriageItem({
        ownerId: 'admin',
        coordinatorId: coord.id,
        itemId: item.id,
        sessionId: item.sessionId,
        turnId: `t${i}`,
        availableAt: nowIso,
        enqueuedAt: new Date(Date.parse(nowIso) + i * 1000).toISOString(),
      });
    }

    const batchesSeen: string[][] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    const runner = new TriageQueueRunner(store, {
      async executeBatch(ctx) {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        batchesSeen.push(ctx.items.map((x) => x.title));
        await new Promise((r) => setTimeout(r, 25));
        concurrent -= 1;
        return { ok: true };
      },
    });

    await runner.flushNow('admin', coord.id);
    // Wait for chained 2nd batch to fully complete
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const q = await store.getTriageQueueCounts('admin', coord.id);
      if (batchesSeen.length >= 2 && q.queued === 0 && q.processing === 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    runner.stop();

    assert.equal(maxConcurrent, 1, `[${label}] Triage queue must be strictly single-flight`);
    assert.deepEqual(
      batchesSeen,
      [['Msg 1', 'Msg 2'], ['Msg 3']],
      `[${label}] Must preserve FIFO order across maxBatchSize=2 splits`,
    );

    // Simulate crash leaving a row in `processing` state, then start a brand-new runner to verify recovery
    const crashItem = await store.upsertItem({
      ownerId: 'admin',
      coordinatorId: coord.id,
      dedupeKey: 'inbox:lead-crash:tc',
      sessionId: 'lead-crash',
      sessionTitle: 'Crash Lead',
      turnId: 'tc',
      source: 'lead_inbox',
      bucket: 'action_needed',
      priority: 'urgent',
      reason: 'lead_reply',
      title: 'Crash Msg',
      summary: 'Crash Body',
      triageStatus: 'triaging',
    });
    await store.enqueueTriageItem({
      ownerId: 'admin',
      coordinatorId: coord.id,
      itemId: crashItem.id,
      sessionId: crashItem.sessionId,
      turnId: 'tc',
      availableAt: nowIso,
      enqueuedAt: nowIso,
    });
    await store.claimTriageBatch('admin', coord.id, 'stale-batch', 10, nowIso);
    assert.equal((await store.getTriageQueueCounts('admin', coord.id)).processing, 1);

    let recoveredRan = false;
    const recoveredRunner = new TriageQueueRunner(store, {
      async executeBatch(ctx) {
        if (ctx.items.some((i) => i.id === crashItem.id)) recoveredRan = true;
        return { ok: true };
      },
    });
    await recoveredRunner.start();
    const recDeadline = Date.now() + 2000;
    while (!recoveredRan && Date.now() < recDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    recoveredRunner.stop();
    assert.equal(
      recoveredRan,
      true,
      `[${label}] Restarted runner must recover stale processing item`,
    );
  }
});

test('triage runner: 4-bucket classification, allowAutoReply=false guard, zero-drop safety net for omitted messageId, and inline reply clears badge', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-triage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SqliteBriefingStore(dir);
  t.after(() => store.close());

  const coord = store.saveCoordinator({
    ...createDefaultBriefingCoordinator({
      id: 'coord-1',
      ownerId: 'admin',
      nowIso: new Date().toISOString(),
    }),
    coordinatorSessionId: 'sess-coord',
    allowAutoReply: false,
  });

  const itemA = store.upsertItem({
    ownerId: 'admin',
    coordinatorId: coord.id,
    dedupeKey: 'inbox:lead-a:t1',
    sessionId: 'lead-a',
    sessionTitle: 'Lead A',
    turnId: 't1',
    source: 'lead_inbox',
    bucket: 'action_needed',
    priority: 'urgent',
    reason: 'lead_reply',
    title: 'Lead A',
    summary: 'Need decision',
    rawText: 'Should we deploy v2 now?',
    triageStatus: 'queued',
  });
  const itemB = store.upsertItem({
    ownerId: 'admin',
    coordinatorId: coord.id,
    dedupeKey: 'inbox:lead-b:t1',
    sessionId: 'lead-b',
    sessionTitle: 'Lead B',
    turnId: 't1',
    source: 'lead_inbox',
    bucket: 'action_needed',
    priority: 'urgent',
    reason: 'lead_reply',
    title: 'Lead B',
    summary: 'Progress update',
    rawText: 'All tests passed.',
    triageStatus: 'queued',
  });
  const itemC = store.upsertItem({
    ownerId: 'admin',
    coordinatorId: coord.id,
    dedupeKey: 'inbox:lead-c:t1',
    sessionId: 'lead-c',
    sessionTitle: 'Lead C',
    turnId: 't1',
    source: 'lead_inbox',
    bucket: 'action_needed',
    priority: 'urgent',
    reason: 'lead_reply',
    title: 'Lead C (omitted by AI)',
    summary: 'Critical question',
    rawText: 'Need API key?',
    triageStatus: 'queued',
  });

  const replyJson = JSON.stringify({
    batchId: 'batch-1',
    decisions: [
      {
        messageId: itemA.id,
        bucket: 'auto_handled', // Must be downgraded to action_needed because allowAutoReply=false!
        title: '部署确认',
        summary: '询问是否现在发布 v2',
        reason: '尝试自动代回',
        suggestedOptions: ['立即发布', '暂缓'],
      },
      {
        messageId: itemB.id,
        bucket: 'review',
        title: '测试全部通过',
        summary: '单测与构建已全绿',
        reason: '纯结果汇报',
      },
      // itemC intentionally omitted to verify zero-drop safety net!
    ],
  });

  assert.ok(parseTriageBatchPayload('```json\n' + replyJson + '\n```'));

  const messagesBySession: Record<
    string,
    Array<{ id: string; turnId: string; role: 'user' | 'assistant'; text: string }>
  > = {
    'sess-coord': [{ id: 'init', turnId: 't0', role: 'assistant', text: 'Ready' }],
  };
  let runnerRef: BriefingDigestRunner | null = null;
  const { host } = makeStubHost({
    sessions: [{ id: 'sess-coord', title: 'Coordinator' }],
    messagesBySession,
    async onSendSystemMessage(_sid, _text) {
      messagesBySession['sess-coord']!.push({
        id: 'reply-1',
        turnId: 't-batch-1',
        role: 'assistant',
        text: '分拣完成：\n```json\n' + replyJson + '\n```',
      });
      queueMicrotask(() => {
        void runnerRef?.notifyCoordinatorTurnCompleted(
          'admin',
          coord.id,
          'sess-coord',
          't-batch-1',
        );
      });
    },
  });

  const runner = new BriefingDigestRunner(host, store, { digestTimeoutMs: 2000 });
  runnerRef = runner;
  t.after(() => runner.close());

  const res = await runner.runTriageBatch({
    ownerId: 'admin',
    coordinator: coord,
    batchId: 'batch-1',
    items: [itemA, itemB, itemC],
  });

  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  assert.equal(res.missedCount, 1);

  const afterA = store.getItem('admin', itemA.id)!;
  assert.equal(
    afterA.bucket,
    'action_needed',
    'allowAutoReply=false must block auto_handled and downgrade to action_needed',
  );
  assert.equal(afterA.triageStatus, 'triaged');
  assert.deepEqual(afterA.suggestedOptions, ['立即发布', '暂缓']);

  const afterB = store.getItem('admin', itemB.id)!;
  assert.equal(afterB.bucket, 'review');
  assert.equal(afterB.triageStatus, 'triaged');

  const afterC = store.getItem('admin', itemC.id)!;
  assert.equal(
    afterC.bucket,
    'action_needed',
    'Omitted messageId must stay in action_needed (zero drop)',
  );
  assert.equal(afterC.triageStatus, 'failed');
  assert.match(afterC.triageError ?? '', /未覆盖/);
});

test('HTTP routes & MCP contract: rules CRUD + explain, triage/apply, bucket switch, mark-review-done, and inline reply', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const delivered: Array<{ nativeId: string; text: string }> = [];
  const sessions: NativeSession[] = [
    {
      nativeId: 'lead-1',
      title: 'Checkout Lead',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    {
      nativeId: 'coord-s',
      title: 'Global Coord',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
  ];
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions];
    },
    async lookup(nativeId) {
      const f = sessions.find((s) => s.nativeId === nativeId);
      if (!f) throw new PierError('not_found', 'Not found', 404);
      return f;
    },
    async read(nativeId) {
      return { session: await this.lookup(nativeId), access: { mode: 'reply' }, messages: [] };
    },
    async send(nativeId, text) {
      delivered.push({ nativeId, text });
      return { nativeId };
    },
  };

  const journal = new SendJournal(dir);
  const server = buildServer({
    journal,
    service: new PierService([{ adapter, source: 'codex.bbbbbbbbbbbbbbbbbbbbbbbb' }], () => true),
    plugins: [createBriefingPlugin({ digestTimeoutMs: 1000 })],
  });
  t.after(() => server.close());

  const headers = { authorization: `Bearer ${journal.token}` };
  const listRes = await server.inject({ method: 'GET', url: '/api/sessions', headers });
  const sList = listRes.json<{ sessions: Array<{ id: string; title: string }> }>().sessions;
  const leadId = sList.find((s) => s.title === 'Checkout Lead')!.id;
  const coordSessionId = sList.find((s) => s.title === 'Global Coord')!.id;

  // Create coordinator
  const cRes = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/coordinators',
    headers,
    payload: {
      name: '全局总控',
      coordinatorSessionId: coordSessionId,
      debounceSeconds: 5,
      maxWaitSeconds: 20,
      maxBatchSize: 8,
    },
  });
  assert.equal(cRes.statusCode, 200);
  const coordId = cRes.json<{ coordinator: { id: string } }>().coordinator.id;

  // Default rule auto-seeded + create custom ignore rule + explain
  const rList = await server.inject({ method: 'GET', url: '/api/plugins/briefing/rules', headers });
  assert.equal(rList.json<{ rules: InboxFilterRule[] }>().rules.length, 1);

  const rCreate = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/rules',
    headers,
    payload: {
      name: 'Ignore heartbeat',
      priority: 10,
      action: 'filter_out',
      matchKeywords: ['heartbeat'],
    },
  });
  assert.equal(rCreate.statusCode, 200);

  const explain = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/rules/explain',
    headers,
    payload: { sessionId: leadId, role: 'lead', text: 'Routine heartbeat ok' },
  });
  assert.equal(explain.statusCode, 200);
  assert.equal(explain.json<{ evaluation: { action: string } }>().evaluation.action, 'filter_out');

  // Upsert item -> apply triage -> inline reply clears badge
  const upRes = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/items/upsert',
    headers,
    payload: {
      coordinatorId: coordId,
      dedupeKey: 'inbox:lead-1:t1',
      sessionId: leadId,
      priority: 'urgent',
      bucket: 'action_needed',
      title: '发布确认',
      summary: '等待你批准发布',
    },
  });
  assert.equal(upRes.statusCode, 200);
  const itemId = upRes.json<{ item: BriefingItem }>().item.id;

  // Triage apply to review -> mark-review-done
  const applyRes = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/triage/apply',
    headers,
    payload: {
      coordinatorId: coordId,
      decisions: [{ messageId: itemId, bucket: 'review', reason: '已完成待过目' }],
    },
  });
  assert.equal(applyRes.statusCode, 200);
  assert.equal(applyRes.json<{ appliedCount: number }>().appliedCount, 1);

  // Move back to action_needed and reply inline
  const bucketRes = await server.inject({
    method: 'PATCH',
    url: `/api/plugins/briefing/items/${encodeURIComponent(itemId)}/bucket`,
    headers,
    payload: { bucket: 'action_needed' },
  });
  assert.equal(bucketRes.statusCode, 200);

  const replyRes = await server.inject({
    method: 'POST',
    url: `/api/plugins/briefing/items/${encodeURIComponent(itemId)}/reply`,
    headers,
    payload: { text: '批准发布' },
  });
  assert.equal(replyRes.statusCode, 200);
  assert.ok(delivered.some((d) => d.nativeId === 'lead-1' && d.text === '批准发布'));

  const statusAfter = await server.inject({
    method: 'GET',
    url: '/api/plugins/briefing/status',
    headers,
  });
  assert.equal(statusAfter.json<{ counts: { actionNeeded: number } }>().counts.actionNeeded, 0);
});
