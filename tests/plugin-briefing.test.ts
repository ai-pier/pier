import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type PierEvent,
  type Session,
} from '../packages/core/src/index.ts';
import {
  detectSensitiveSecret,
  formatCoordinatorAssistPrompt,
  PierClient,
} from '../packages/sdk/src/index.ts';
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
  briefingMemoryKeyPattern,
  BriefingService,
  buildTriageBatchPrompt,
  createBriefingPlugin,
  createDefaultBriefingCoordinator,
  createDefaultInboxRule,
  evaluateInboxRules,
  GLOBAL_COORDINATOR_ID,
  makeDirectTargetRouteId,
  parseTriageBatchPayload,
  PostgresBriefingStore,
  SqliteBriefingStore,
  TriageQueueRunner,
  type BriefingItem,
  type InboxFilterRule,
} from '../plugins/briefing/src/index.ts';
import { parseIntOpt, registerCli } from '../plugins/briefing/src/cli.ts';
import {
  detectBriefingSensitiveSecret,
  detectBriefingSensitiveSecretText,
} from '../plugins/briefing/src/web/briefing-secret-guard.ts';
import { reconcileStaleTriageDispatch } from '../plugins/briefing/src/service-rules.ts';
import {
  buildBriefingStateSummary,
  describeRuleSummary,
  getBatchingAssistPresets,
  getHomeAssistPresets,
  getMemoryAssistPresets,
  getRulesAssistPresets,
  getUnboundAssistPresets,
} from '../plugins/briefing/src/web/briefing-assist-presets.ts';
import { deriveMemoryKey } from '../plugins/briefing/src/web/types.ts';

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
  hasTopologyProvider?: boolean;
  onSendSystemMessage?: (sessionId: string, text: string, requestId: string) => Promise<void>;
}) {
  const eventHandlers: Array<(event: PierEvent) => void> = [];
  const humanSendHandlers: Array<(sessionId: string) => void> = [];
  const humanLifecycleHandlers: Array<
    (ev: { sessionId: string; phase: 'dispatching' | 'delivered' | 'failed' }) => void
  > = [];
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
    onHumanSendLifecycle(
      fn: (ev: { sessionId: string; phase: 'dispatching' | 'delivered' | 'failed' }) => void,
    ) {
      humanLifecycleHandlers.push(fn);
      return () => {};
    },
    async readSessionTopology() {
      return opts.topology ?? new Map<string, SessionTopologyInfo>();
    },
    async readSessionTopologyOverview() {
      const items = opts.topology ?? new Map<string, SessionTopologyInfo>();
      const hasProvider = opts.hasTopologyProvider ?? items.size > 0;
      return {
        available: hasProvider,
        hasProvider,
        providerCount: hasProvider ? 1 : 0,
        items,
      };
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
    emitHumanSendLifecycle: (ev: {
      sessionId: string;
      phase: 'dispatching' | 'delivered' | 'failed';
    }) => {
      for (const h of humanLifecycleHandlers) h(ev);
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

  const itemsAfterT1 = store.listItems({ ownerId: 'admin', statuses: ['open'] });
  assert.equal(itemsAfterT1.length, 1);
  const replyItem = itemsAfterT1[0]!;
  assert.equal(replyItem.turnId, 't1');
  assert.equal(replyItem.source, 'lead_inbox');
  assert.equal(replyItem.bucket, 'action_needed');
  assert.equal(replyItem.triageStatus, 'queued');
  assert.equal(replyItem.rawText, 'Ready for approval: choose Option A or B.');
  assert.equal(replyItem.coordinatorId, coord.id);

  // Lead turn.failed on a newer turn supersedes the earlier open turn & skips its queued triage row
  await collector.handleNativeEvent(
    makeEv(9, 'turn.failed', 'sess-lead', { turnId: 't2', message: 'Upstream 502' }),
  );

  const openAfterT2 = store.listItems({ ownerId: 'admin', statuses: ['open'] });
  assert.equal(openAfterT2.length, 1);
  assert.equal(openAfterT2[0]!.turnId, 't2');
  const resolvedT1 = store.getItem('admin', replyItem.id)!;
  assert.equal(resolvedT1.status, 'resolved');
  assert.equal(resolvedT1.resolvedBy, 'superseded_by_newer_turn');
  const queueAfterT2 = store.listTriageQueue('admin', coord.id);
  assert.equal(queueAfterT2.find((q) => q.itemId === replyItem.id)!.status, 'skipped');
  assert.equal(queueAfterT2.find((q) => q.itemId === openAfterT2[0]!.id)!.status, 'queued');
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
    INSERT INTO briefing_buffer (id, owner_id, coordinator_id, session_id, session_title, turn_id, excerpt, event_at, consumed_at, created_at)
    VALUES ('buf-legacy-v3', 'admin', '', 's1', 'S1', 't0', 'old unconsumed', '2026-12-20T00:00:00Z', NULL, '2026-12-20T00:00:00Z');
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
  assert.equal(
    migratedStore.countUnconsumedBuffer('admin', ''),
    0,
    'v5 migration must archive unconsumed legacy buffer rows',
  );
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
    await store.claimTriageBatch(
      'admin',
      coord.id,
      'stale-batch',
      'briefing-stale-batch',
      10,
      nowIso,
    );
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

test('P0-1 adversarial child process: slow sendSystemMessage timeout & mid-send turn_failed produce 0 unhandledRejection and exit 0', () => {
  const runnerPath = resolve('plugins/briefing/src/digest-runner.ts');
  const storePath = resolve('plugins/briefing/src/store-sqlite.ts');
  const modelPath = resolve('plugins/briefing/src/model.ts');
  const script = `
    import { mkdtempSync, rmSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { BriefingDigestRunner } from ${JSON.stringify(runnerPath)};
    import { SqliteBriefingStore } from ${JSON.stringify(storePath)};
    import { createDefaultBriefingCoordinator } from ${JSON.stringify(modelPath)};

    const dir = mkdtempSync(join(tmpdir(), 'pier-p0-1-'));
    const store = new SqliteBriefingStore(dir);
    try {
      const coord = store.saveCoordinator({
        ...createDefaultBriefingCoordinator({ id: 'c1', ownerId: 'admin', nowIso: new Date().toISOString() }),
        coordinatorSessionId: 'sess-c',
      });
      const item = store.upsertItem({
        ownerId: 'admin', coordinatorId: 'c1', dedupeKey: 'k1', sessionId: 's1', sessionTitle: 'S1',
        source: 'lead_inbox', bucket: 'action_needed', priority: 'urgent', reason: 'session_reply',
        title: 'T', summary: 'S', triageStatus: 'queued',
      });

      // Scenario A: sendSystemMessage slower than digestTimeoutMs (200ms vs 350ms)
      let runner;
      const slowHost = {
        log() {}, notifyWorkspaceChange() {},
        async readSession() { return { session: { id: 'sess-c', activity: { state: 'idle' } }, messages: [] }; },
        async sendSystemMessage() { await new Promise((r) => setTimeout(r, 350)); return { requestId: 'r1', sessionId: 'sess-c', status: 'delivered', createdAt: new Date().toISOString() }; },
      };
      runner = new BriefingDigestRunner(slowHost, store, { digestTimeoutMs: 200 });
      const resA = await runner.runTriageBatch({ ownerId: 'admin', coordinator: coord, batchId: 'b-timeout', items: [item] });
      if (resA.ok !== false || resA.errorCode !== 'digest_timeout') throw new Error('Expected digest_timeout');
      runner.close();

      // Scenario B: turn_failed arrives while sendSystemMessage is still pending
      let runnerB;
      const failMidSendHost = {
        log() {}, notifyWorkspaceChange() {},
        async readSession() { return { session: { id: 'sess-c', activity: { state: 'idle' } }, messages: [] }; },
        async sendSystemMessage() {
          setTimeout(() => runnerB.notifyCoordinatorTurnFailed('admin', 'c1', 'sess-c', 'Model crashed mid-send'), 30);
          await new Promise((r) => setTimeout(r, 150));
          return { requestId: 'r2', sessionId: 'sess-c', status: 'delivered', createdAt: new Date().toISOString() };
        },
      };
      runnerB = new BriefingDigestRunner(failMidSendHost, store, { digestTimeoutMs: 2000 });
      const resB = await runnerB.runTriageBatch({ ownerId: 'admin', coordinator: coord, batchId: 'b-fail', items: [item] });
      if (resB.ok !== false || resB.errorCode !== 'coordinator_turn_failed') throw new Error('Expected coordinator_turn_failed');
      runnerB.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  `;
  const proc = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', script],
    {
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  assert.equal(proc.status, 0, `Child process crashed (status=${proc.status}):\n${proc.stderr}`);
  assert.doesNotMatch(proc.stderr, /UnhandledPromiseRejection|ERR_UNHANDLED_REJECTION/);
});

test('P0-2, P0-3, P1-6, P1-7, P1-8, P1-9, P2-1 HTTP/MCP security, scope enforcement, direct routes, SQL counts, and strict validation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-r1-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let failSendBusy = false;
  const delivered: Array<{ nativeId: string; text: string }> = [];
  const sessions: NativeSession[] = [
    {
      nativeId: 'lead-a',
      title: 'Lead A',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    {
      nativeId: 'coord-1',
      title: 'Coord 1',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    {
      nativeId: 'coord-2',
      title: 'Coord 2',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    {
      nativeId: 'direct-z',
      title: 'Direct Z',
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
      if (failSendBusy) throw new PierError('session_busy', 'Session is busy', 409);
      delivered.push({ nativeId, text });
      return { nativeId };
    },
  };

  const journal = new SendJournal(dir);
  const server = buildServer({
    journal,
    service: new PierService([{ adapter, source: 'codex.dddddddddddddddddddddddd' }], () => true),
    plugins: [createBriefingPlugin({ digestTimeoutMs: 1000 })],
  });
  t.after(() => server.close());

  const headers = { authorization: `Bearer ${journal.token}` };
  const sList = (await server.inject({ method: 'GET', url: '/api/sessions', headers })).json<{
    sessions: Array<{ id: string; title: string }>;
  }>().sessions;
  const leadAId = sList.find((s) => s.title === 'Lead A')!.id;
  const coord1SessId = sList.find((s) => s.title === 'Coord 1')!.id;
  const coord2SessId = sList.find((s) => s.title === 'Coord 2')!.id;
  const directZSessId = sList.find((s) => s.title === 'Direct Z')!.id;

  const coord1Id = (
    await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/coordinators',
      headers,
      payload: { name: 'C1', coordinatorSessionId: coord1SessId, allowAutoReply: false },
    })
  ).json<{ coordinator: { id: string } }>().coordinator.id;

  const coord2Id = (
    await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/coordinators',
      headers,
      payload: { name: 'C2', coordinatorSessionId: coord2SessId, allowAutoReply: false },
    })
  ).json<{ coordinator: { id: string } }>().coordinator.id;

  // P0-3: Reject nonexistent coordinatorId on rule create/update with 400
  const badRule = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/rules',
    headers,
    payload: { name: 'Bad Target', coordinatorId: 'nonexistent-coord' },
  });
  assert.equal(badRule.statusCode, 400);

  // Create item owned by coord1
  const item1Id = (
    await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        coordinatorId: coord1Id,
        dedupeKey: 'inbox:lead-a:r1',
        sessionId: leadAId,
        priority: 'urgent',
        bucket: 'action_needed',
        title: 'Approve deploy',
        summary: 'Need approval',
      },
    })
  ).json<{ item: BriefingItem }>().item.id;

  // P0-2: Real MCP tool calls via /api/agent/tools/* with authentic x-pier-mcp-session-id header:
  //       MUST return 403 when allowAutoReply=false (0 adapter send, 0 audit write)
  const agentReplyBlocked = await server.inject({
    method: 'POST',
    url: '/api/agent/tools/briefing_dispatch_reply',
    headers: { ...headers, 'x-pier-mcp-session-id': coord1SessId },
    payload: { id: item1Id, text: 'Unauthorized auto reply' },
  });
  assert.equal(agentReplyBlocked.statusCode, 403);
  assert.equal(delivered.length, 0, 'Must NOT dispatch adapter send when allowAutoReply=false');

  const agentAuditBlocked = await server.inject({
    method: 'POST',
    url: '/api/agent/tools/briefing_audit_record',
    headers: { ...headers, 'x-pier-mcp-session-id': coord1SessId },
    payload: { coordinatorId: coord1Id, action: 'auto_reply', summary: 'Sneaky audit' },
  });
  assert.equal(agentAuditBlocked.statusCode, 403);

  // P0-2 positive + negative caller comparison:
  //   allowAutoReply=true rejects mismatched caller (coord2SessId -> 403) and allows matching caller (coord1SessId -> 200)
  const itemAutoId = (
    await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        coordinatorId: coord1Id,
        dedupeKey: 'inbox:lead-a:auto-ok',
        sessionId: leadAId,
        priority: 'urgent',
        bucket: 'action_needed',
        title: 'Auto reply test',
        summary: 'Test authorized auto reply',
      },
    })
  ).json<{ item: BriefingItem }>().item.id;

  await server.inject({
    method: 'PATCH',
    url: `/api/plugins/briefing/coordinators/${encodeURIComponent(coord1Id)}`,
    headers,
    payload: { allowAutoReply: true },
  });
  const wrongCallerBlocked = await server.inject({
    method: 'POST',
    url: '/api/agent/tools/briefing_dispatch_reply',
    headers: { ...headers, 'x-pier-mcp-session-id': coord2SessId },
    payload: { id: itemAutoId, text: 'Wrong caller auto reply' },
  });
  assert.equal(wrongCallerBlocked.statusCode, 403);
  assert.equal(delivered.length, 0);

  const matchingCallerAllowed = await server.inject({
    method: 'POST',
    url: '/api/agent/tools/briefing_dispatch_reply',
    headers: { ...headers, 'x-pier-mcp-session-id': coord1SessId },
    payload: { id: itemAutoId, text: 'Authorized routine ack' },
  });
  assert.equal(matchingCallerAllowed.statusCode, 200);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.text, 'Authorized routine ack');

  const matchingAuditAllowed = await server.inject({
    method: 'POST',
    url: '/api/agent/tools/briefing_audit_record',
    headers: { ...headers, 'x-pier-mcp-session-id': coord1SessId },
    payload: { coordinatorId: coord1Id, action: 'auto_reply', summary: 'Authorized audit' },
  });
  assert.equal(matchingAuditAllowed.statusCode, 200);

  // Restore allowAutoReply=false before remaining assertions
  await server.inject({
    method: 'PATCH',
    url: `/api/plugins/briefing/coordinators/${encodeURIComponent(coord1Id)}`,
    headers,
    payload: { allowAutoReply: false },
  });

  // P1-6 & P2-1: /triage/apply forged batchId -> 404, missing itemId -> 404, cross-coordinator -> 403, unknown fields -> 400
  const forgedBatch = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/triage/apply',
    headers,
    payload: {
      coordinatorId: coord1Id,
      batchId: 'forged-batch-id',
      decisions: [{ messageId: item1Id, bucket: 'review' }],
    },
  });
  assert.equal(forgedBatch.statusCode, 404);

  const missingItem = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/triage/apply',
    headers,
    payload: {
      coordinatorId: coord1Id,
      decisions: [{ messageId: 'does-not-exist', bucket: 'review' }],
    },
  });
  assert.equal(missingItem.statusCode, 404);

  const crossCoord = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/triage/apply',
    headers,
    payload: {
      coordinatorId: coord2Id,
      decisions: [{ messageId: item1Id, bucket: 'filtered' }],
    },
  });
  assert.equal(crossCoord.statusCode, 403);

  const unknownFieldFlush = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/triage/flush',
    headers,
    payload: { coordinatorId: coord1Id, extraBogus: true },
  });
  assert.equal(unknownFieldFlush.statusCode, 400);

  // P2-1: Duplicate query parameters & non-integer limit rejected with 400
  assert.equal(
    (
      await server.inject({
        method: 'GET',
        url: '/api/plugins/briefing/items?bucket=review&bucket=filtered',
        headers,
      })
    ).statusCode,
    400,
  );
  assert.equal(
    (
      await server.inject({
        method: 'GET',
        url: '/api/plugins/briefing/items?status=open&status=all',
        headers,
      })
    ).statusCode,
    400,
  );
  assert.equal(
    (await server.inject({ method: 'GET', url: '/api/plugins/briefing/items?limit=2xx', headers }))
      .statusCode,
    400,
  );
  assert.equal(
    (
      await server.inject({
        method: 'GET',
        url: '/api/plugins/briefing/status?coordinatorId=a&coordinatorId=b',
        headers,
      })
    ).statusCode,
    400,
  );

  // P1-7: Reply failure (409 session_busy) MUST keep item open and badge = 1
  failSendBusy = true;
  const busyRes = await server.inject({
    method: 'POST',
    url: `/api/plugins/briefing/items/${encodeURIComponent(item1Id)}/reply`,
    headers,
    payload: { text: 'Proceed now' },
  });
  assert.equal(busyRes.statusCode, 409);
  const statusAfterBusy = (
    await server.inject({ method: 'GET', url: '/api/plugins/briefing/status', headers })
  ).json<{ counts: { actionNeeded: number } }>();
  assert.equal(statusAfterBusy.counts.actionNeeded, 1, 'Failed reply must NOT clear badge');
  failSendBusy = false;

  // P1-8: Direct session:<id> route status, retry, and triage/apply
  const directRouteId = makeDirectTargetRouteId(directZSessId);
  const directRuleRes = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/rules',
    headers,
    payload: { name: 'Direct Z', priority: 5, targetSessionId: directZSessId, action: 'triage' },
  });
  assert.equal(directRuleRes.statusCode, 200);
  const directStatus = await server.inject({
    method: 'GET',
    url: `/api/plugins/briefing/status?coordinatorId=${encodeURIComponent(directRouteId)}`,
    headers,
  });
  assert.equal(directStatus.statusCode, 200);
  assert.notEqual(directStatus.json<{ queue: { state: string } }>().queue.state, 'unbound');

  // P1-9: 210 resolved items do NOT push 2 older open action_needed items out of counts or bucket query
  for (let i = 0; i < 205; i += 1) {
    const r = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        coordinatorId: coord1Id,
        dedupeKey: `hist:${i}`,
        sessionId: leadAId,
        priority: 'digest',
        bucket: 'filtered',
        title: `Hist ${i}`,
        summary: `Hist ${i}`,
      },
    });
    const hid = r.json<{ item: { id: string } }>().item.id;
    await server.inject({
      method: 'POST',
      url: `/api/plugins/briefing/items/${encodeURIComponent(hid)}/resolve`,
      headers,
      payload: {},
    });
  }
  const countsAfter205 = (
    await server.inject({ method: 'GET', url: '/api/plugins/briefing/status', headers })
  ).json<{ counts: { actionNeeded: number; done: number } }>().counts;
  assert.equal(
    countsAfter205.actionNeeded,
    1,
    'SQL GROUP BY count must preserve actionNeeded despite >200 done items',
  );
  assert.equal(countsAfter205.done, 206);

  const openActionItems = (
    await server.inject({
      method: 'GET',
      url: '/api/plugins/briefing/items?bucket=action_needed&status=open&limit=20',
      headers,
    })
  ).json<{ items: BriefingItem[] }>().items;
  assert.equal(openActionItems.length, 1);
  assert.equal(openActionItems[0]!.id, item1Id);

  // P2-1 CLI strict integer validation
  assert.equal(parseIntOpt('0', '--debounce'), 0);
  assert.equal(parseIntOpt('15', '--priority'), 15);
  assert.throws(() => parseIntOpt('1abc', '--priority'), /non-negative integer/);
  assert.throws(() => parseIntOpt('8.7', '--debounce'), /non-negative integer/);
  assert.throws(() => parseIntOpt('-1', '--max-batch'), /non-negative integer/);
});

test('P0-3, P1-1, P1-2, P1-4, P1-5, P1-7, P2-3, P2-4 storage + collector + queue hardening on SQLite & PGlite', async (t) => {
  // P0-3 + P1-7 + P2-3 Collector checks
  const colDir = await mkdtemp(join(tmpdir(), 'pier-briefing-r1-col-'));
  t.after(() => rm(colDir, { recursive: true, force: true }));
  const colStore = new SqliteBriefingStore(colDir);
  t.after(() => colStore.close());

  const nowIso = '2026-12-29T12:00:00.000Z';
  const scopedCoord = colStore.saveCoordinator({
    ...createDefaultBriefingCoordinator({
      id: 'coord-grp-a',
      ownerId: 'admin',
      scope: { kind: 'groups', groupIds: ['grp-A'], includeDescendants: true },
      nowIso,
    }),
    coordinatorSessionId: 'sess-coord-a',
  });
  colStore.saveOwnerPrefs({
    ownerId: 'admin',
    overviewEnabled: true,
    defaultCoordinatorId: scopedCoord.id,
    updatedAt: nowIso,
  });

  // 1) P2-3: hasProvider=true with empty topology map MUST NOT degrade to standalone capture
  const emptyTopoHost = makeStubHost({
    sessions: [{ id: 'plain-1', title: 'Plain Session' }],
    messagesBySession: {
      'plain-1': [{ id: 'm1', turnId: 't1', role: 'assistant', text: 'Hello plain' }],
    },
    topology: new Map(),
    hasTopologyProvider: true,
  });
  const colEmptyTopo = new BriefingCollector(emptyTopoHost.host, colStore);
  await colEmptyTopo.handleNativeEvent({
    cursor: 1,
    type: 'turn.completed',
    sessionId: 'plain-1',
    agent: 'codex',
    source: 'native',
    observedAt: nowIso,
    payload: { turnId: 't1' },
  });
  assert.equal(colStore.listItems({ ownerId: 'admin' }).length, 0);

  // 2) P0-3: Group-scoped coordinator must ONLY receive grp-A, NOT grp-B
  const scopedHost = makeStubHost({
    sessions: [
      { id: 'lead-grp-a', title: 'Lead A' },
      { id: 'lead-grp-b', title: 'Lead B' },
    ],
    messagesBySession: {
      'lead-grp-a': [{ id: 'ma', turnId: 'ta', role: 'assistant', text: 'Group A update' }],
      'lead-grp-b': [{ id: 'mb', turnId: 'tb', role: 'assistant', text: 'Group B update' }],
    },
    topology: new Map<string, SessionTopologyInfo>([
      ['lead-grp-a', { groupId: 'grp-A', groupTitle: 'A', role: 'lead', isManagedChild: false }],
      ['lead-grp-b', { groupId: 'grp-B', groupTitle: 'B', role: 'lead', isManagedChild: false }],
    ]),
  });
  const colScoped = new BriefingCollector(scopedHost.host, colStore);
  colScoped.start();
  t.after(() => colScoped.stop());

  await colScoped.handleNativeEvent({
    cursor: 2,
    type: 'turn.completed',
    sessionId: 'lead-grp-b',
    agent: 'codex',
    source: 'native',
    observedAt: nowIso,
    payload: { turnId: 'tb' },
  });
  await colScoped.handleNativeEvent({
    cursor: 3,
    type: 'turn.completed',
    sessionId: 'lead-grp-a',
    agent: 'codex',
    source: 'native',
    observedAt: nowIso,
    payload: { turnId: 'ta' },
  });
  const scopedItems = colStore.listItems({ ownerId: 'admin' });
  assert.equal(scopedItems.length, 1);
  assert.equal(scopedItems[0]!.sessionId, 'lead-grp-a');

  // 3) P1-7: onHumanSendLifecycle({ phase: 'failed' }) must NOT resolve; phase='delivered' resolves
  scopedHost.emitHumanSend('lead-grp-a');
  scopedHost.emitHumanSendLifecycle({ sessionId: 'lead-grp-a', phase: 'failed' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(colStore.listItems({ ownerId: 'admin', statuses: ['open'] }).length, 1);
  scopedHost.emitHumanSendLifecycle({ sessionId: 'lead-grp-a', phase: 'delivered' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(colStore.listItems({ ownerId: 'admin', statuses: ['open'] }).length, 0);

  // 4) P2-3: Corrupted config_json in DB fails closed (enabled=false, corrupted=true, never matches)
  colStore.close();
  const rawDb = new DatabaseSync(join(colDir, 'plugins', 'briefing', 'briefing.sqlite'));
  rawDb.exec(`
    INSERT INTO briefing_inbox_rules (id, owner_id, name, enabled, priority, source_mode, config_json, action, coordinator_id, created_at, updated_at)
    VALUES ('corrupt-1', 'admin', 'Broken Rule', 1, 1, 'leads', '{invalid-json', 'inbox_direct', 'global', '${nowIso}', '${nowIso}');
  `);
  rawDb.close();

  const reopened = new SqliteBriefingStore(colDir);
  t.after(() => reopened.close());
  const corruptRule = reopened.getInboxRule('admin', 'corrupt-1')!;
  assert.equal(corruptRule.corrupted, true);
  assert.equal(corruptRule.enabled, false);

  // P0-3: Deleting a coordinator referenced by a rule must mark incoming item triageStatus=failed (no silent fallback)
  reopened.saveInboxRule({
    ...createDefaultInboxRule('admin', nowIso),
    id: 'rule-deleted-coord',
    priority: 5,
    coordinatorId: 'deleted-coord-xyz',
  });
  const colDeletedTarget = new BriefingCollector(scopedHost.host, reopened);
  await colDeletedTarget.handleNativeEvent({
    cursor: 99,
    type: 'turn.completed',
    sessionId: 'lead-grp-a',
    agent: 'codex',
    source: 'native',
    observedAt: nowIso,
    payload: { turnId: 'ta-deleted-target' },
  });
  const failedMissingTarget = reopened
    .listItems({ ownerId: 'admin', statuses: ['open'] })
    .find((i) => i.turnId === 'ta-deleted-target');
  assert.ok(failedMissingTarget, 'Message must still be preserved in inbox');
  assert.equal(failedMissingTarget!.triageStatus, 'failed');
  assert.equal(failedMissingTarget!.coordinatorId, 'deleted-coord-xyz');
  assert.equal(
    reopened.getTriageQueueCounts('admin', scopedCoord.id).queued,
    0,
    'Must NOT silently enqueue into another coordinator',
  );

  // 5) P1-1 + P1-2 + P1-4 + P1-5 + P2-4 on BOTH SQLite and PGlite
  const pglite = new PGlite();
  t.after(() => pglite.close());
  const pgStore = new PostgresBriefingStore(createPgliteDbContext(pglite, 'briefing_r1_sym'));
  await pgStore.init();

  const sqlDir2 = await mkdtemp(join(tmpdir(), 'pier-briefing-r1-sym-'));
  t.after(() => rm(sqlDir2, { recursive: true, force: true }));
  const sqlStore2 = new SqliteBriefingStore(sqlDir2);
  t.after(() => sqlStore2.close());

  for (const [label, store] of [
    ['sqlite', sqlStore2],
    ['postgres', pgStore],
  ] as const) {
    const coord = await store.saveCoordinator({
      ...createDefaultBriefingCoordinator({ id: `sym-${label}`, ownerId: 'admin', nowIso }),
      coordinatorSessionId: 'sess-sym',
      debounceSeconds: 0,
      maxWaitSeconds: 5,
      maxBatchSize: 5,
    });

    // P2-4: upsertItem triageError parity (undefined preserves, null clears)
    await store.upsertItem({
      ownerId: 'admin',
      coordinatorId: coord.id,
      dedupeKey: 'parity-1',
      sessionId: 's1',
      sessionTitle: 'S1',
      source: 'lead_inbox',
      bucket: 'action_needed',
      priority: 'urgent',
      reason: 'session_reply',
      title: 'T1',
      summary: 'S1',
      triageError: 'err-initial',
    });
    const kept = await store.upsertItem({
      ownerId: 'admin',
      coordinatorId: coord.id,
      dedupeKey: 'parity-1',
      sessionId: 's1',
      sessionTitle: 'S1',
      source: 'lead_inbox',
      bucket: 'action_needed',
      priority: 'urgent',
      reason: 'session_reply',
      title: 'T1-updated',
      summary: 'S1',
    });
    assert.equal(
      kept.triageError,
      'err-initial',
      `[${label}] omitted triageError must preserve existing value`,
    );
    const cleared = await store.upsertItem({
      ownerId: 'admin',
      coordinatorId: coord.id,
      dedupeKey: 'parity-1',
      sessionId: 's1',
      sessionTitle: 'S1',
      source: 'lead_inbox',
      bucket: 'action_needed',
      priority: 'urgent',
      reason: 'session_reply',
      title: 'T1-cleared',
      summary: 'S1',
      triageError: null,
    });
    assert.equal(
      cleared.triageError,
      undefined,
      `[${label}] explicit null triageError must clear value`,
    );

    // P1-5: Same-millisecond monotonic seq FIFO + available_at enforcement
    const sameTs = '2026-12-29T12:10:00.000Z';
    const ingestedIds: string[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const res = await store.ingestInboxMessage(
        {
          ownerId: 'admin',
          coordinatorId: coord.id,
          dedupeKey: `fifo-same-ms-${i}`,
          sessionId: `lead-${i}`,
          sessionTitle: `Lead ${i}`,
          turnId: `t${i}`,
          source: 'lead_inbox',
          bucket: 'action_needed',
          priority: 'urgent',
          reason: 'session_reply',
          title: `SameMs ${i}`,
          summary: `Body ${i}`,
          triageStatus: 'queued',
        },
        {
          ownerId: 'admin',
          coordinatorId: coord.id,
          sessionId: `lead-${i}`,
          turnId: `t${i}`,
          availableAt: sameTs,
          enqueuedAt: sameTs,
        },
      );
      assert.equal(res.inserted, true);
      ingestedIds.push(res.item.id);
    }

    // P1-1 & P1-4: Concurrent flushNow single-flight + thrown exception releases lock & sets future backoff
    let inFlightCount = 0;
    let maxConcurrent = 0;
    const seenOrder: string[] = [];
    let shouldThrow = true;
    const runner = new TriageQueueRunner(store, {
      async executeBatch(ctx) {
        inFlightCount += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlightCount);
        if (seenOrder.length === 0) seenOrder.push(...ctx.items.map((x) => x.id));
        await new Promise((r) => setTimeout(r, 30));
        inFlightCount -= 1;
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error('Synthetic batch crash');
        }
        return { ok: true };
      },
    });
    const [f1, f2] = await Promise.all([
      runner.flushNow('admin', coord.id),
      runner.flushNow('admin', coord.id),
    ]);
    runner.stop();
    assert.equal(
      maxConcurrent,
      1,
      `[${label}] concurrent flushNow must stay strictly single-flight`,
    );
    assert.deepEqual(seenOrder, ingestedIds, `[${label}] same-ms FIFO must follow monotonic seq`);
    assert.equal(f1.ok && f2.ok, false);
    assert.equal(
      runner.isInFlight('admin', coord.id),
      false,
      `[${label}] thrown error must release inFlight lock`,
    );

    // Backoff available_at is in the future -> non-manual claim MUST NOT claim prematurely
    const prematureClaim = await store.claimTriageBatch(
      'admin',
      coord.id,
      'premature',
      'briefing-premature',
      10,
      new Date().toISOString(),
      { ignoreAvailableAt: false },
    );
    assert.equal(
      prematureClaim.length,
      0,
      `[${label}] future available_at backoff must block premature claim`,
    );

    // P1-2: Crash recovery reconciles persisted dispatchRequestId without duplicate resend when already delivered
    const claimedForCrash = await store.claimTriageBatch(
      'admin',
      coord.id,
      'crash-dup-batch',
      'briefing-crash-dup-batch',
      10,
      new Date().toISOString(),
      { ignoreAvailableAt: true },
    );
    assert.equal(claimedForCrash.length, 4);
    assert.equal(claimedForCrash[0]!.dispatchRequestId, 'briefing-crash-dup-batch');

    let resentCount = 0;
    const noDupRunner = new TriageQueueRunner(store, {
      async reconcileStaleDispatch(info) {
        assert.equal(info.dispatchRequestId, 'briefing-crash-dup-batch');
        return 'already_sent_uncertain';
      },
      async executeBatch() {
        resentCount += 1;
        return { ok: true };
      },
    });
    await noDupRunner.start();
    await new Promise((r) => setTimeout(r, 40));
    noDupRunner.stop();
    assert.equal(
      resentCount,
      0,
      `[${label}] restart must NOT resend when host operation was already dispatched`,
    );
    const countsAfterReconcile = await store.getTriageQueueCounts('admin', coord.id);
    assert.equal(countsAfterReconcile.failed, 4);
    assert.equal(countsAfterReconcile.processing, 0);
  }
});

test('R2 final hardening (SQLite + PGlite): scoped rebind, pre-dispatch scope narrowing block, corrupted scope_json & config_json fail-closed, missing readOperation no-resend, and zero auto_handled in prompt', async (t) => {
  const nowIso = '2026-12-29T13:00:00.000Z';

  // P2: allowAutoReply=false full prompt MUST have 0 occurrences of auto_handled (even if legacy defaultPrompt contained it)
  const legacyPromptWithAuto = '旧模板：允许 auto_handled（已代办）并输出 autoHandled 字段。';
  const promptDisabled = buildTriageBatchPrompt({
    coordinator: {
      id: 'c-prompt',
      name: 'Strict Coord',
      scope: { kind: 'all' },
      defaultPrompt: legacyPromptWithAuto,
      allowAutoReply: false,
    },
    batchId: 'b-prompt-1',
    memories: [],
    items: [
      {
        id: 'm1',
        ownerId: 'admin',
        dedupeKey: 'k1',
        sessionId: 's1',
        sessionTitle: 'Lead 1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Title',
        summary: 'Summary',
        rawText: 'Need decision',
        triageStatus: 'queued',
        suggestedOptions: [],
        status: 'open',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
  });
  assert.equal(
    (promptDisabled.match(/auto_handled/g) ?? []).length,
    0,
    'Full rendered prompt must contain 0 occurrences of auto_handled when allowAutoReply=false',
  );
  const promptEnabled = buildTriageBatchPrompt({
    coordinator: {
      id: 'c-prompt',
      name: 'Auto Coord',
      scope: { kind: 'all' },
      defaultPrompt: '',
      allowAutoReply: true,
    },
    batchId: 'b-prompt-2',
    memories: [],
    items: [],
  });
  assert.match(promptEnabled, /auto_handled/);

  // R6 + R7: JSON candidate boundary checks (malformed/unclosed fenced JSON, truncated bare JSON, non-JSON fences, plain text)
  const runParseAndCaptureWarns = (input: string) => {
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map((a) => String(a)).join(' '));
    };
    let parsed: ReturnType<typeof parseTriageBatchPayload>;
    try {
      parsed = parseTriageBatchPayload(input);
    } finally {
      console.warn = origWarn;
    }
    return { parsed, warns };
  };

  // 1) Malformed closed fenced JSON -> 1 sanitized warning, 0 body leak
  const malformedClosed = runParseAndCaptureWarns(
    '分拣说明如下：\n```json\n{"secret": "SUPER_SENSITIVE_LEAK_999", broken\n```',
  );
  assert.equal(malformedClosed.parsed, undefined);
  assert.equal(malformedClosed.warns.length, 1);
  assert.match(malformedClosed.warns[0]!, /candidatesTried=1/);
  assert.match(malformedClosed.warns[0]!, /errorName=SyntaxError/);
  assert.doesNotMatch(malformedClosed.warns[0]!, /SUPER_SENSITIVE_LEAK_999|secret/);

  // 2) Truncated bare JSON (missing trailing '}') -> 1 sanitized warning, 0 body leak
  const truncatedBare = runParseAndCaptureWarns(
    '{"secret": "BARE_TRUNCATED_SECRET_777", "decisions": [{"messageId": "m1"',
  );
  assert.equal(truncatedBare.parsed, undefined);
  assert.equal(truncatedBare.warns.length, 1);
  assert.match(truncatedBare.warns[0]!, /candidatesTried=1/);
  assert.match(truncatedBare.warns[0]!, /errorName=SyntaxError/);
  assert.doesNotMatch(truncatedBare.warns[0]!, /BARE_TRUNCATED_SECRET_777|secret/);

  // 3) Unclosed ```json fence (truncated reply) -> 1 sanitized warning, 0 body leak
  const unclosedJsonFence = runParseAndCaptureWarns(
    '部分结果：\n```json\n{"secret": "UNCLOSED_SECRET_888", "decisions": [',
  );
  assert.equal(unclosedJsonFence.parsed, undefined);
  assert.equal(unclosedJsonFence.warns.length, 1);
  assert.match(unclosedJsonFence.warns[0]!, /candidatesTried=1/);
  assert.match(unclosedJsonFence.warns[0]!, /errorName=SyntaxError/);
  assert.doesNotMatch(unclosedJsonFence.warns[0]!, /UNCLOSED_SECRET_888|secret/);

  // 4) Non-JSON language fences (text / bash) and bare non-JSON fence -> 0 warnings
  const nonJsonFence = runParseAndCaptureWarns(
    '参考输出：\n```text\n{"not_triage": broken}\n```\n```bash\necho "{bad}"\n```\n```\njust plain logs\n```',
  );
  assert.equal(nonJsonFence.parsed, undefined);
  assert.equal(nonJsonFence.warns.length, 0, 'Non-JSON fences must emit 0 warnings');

  // 5) Plain conversational text -> 0 warnings
  const plainText = runParseAndCaptureWarns('好的，已经收到你的反馈，稍后处理。');
  assert.equal(plainText.parsed, undefined);
  assert.equal(plainText.warns.length, 0, 'Plain text replies must emit 0 warnings');

  // 6) R8 CommonMark mixed fences: c++ / c# / text/plain before valid json, old json -> c++ -> new json,
  //    and 4-backtick markdown fence embedding broken json (0 false warnings)
  const validDecisionA = JSON.stringify({
    batchId: 'b-old',
    decisions: [{ messageId: 'm-old', bucket: 'filtered', reason: 'old' }],
  });
  const validDecisionB = JSON.stringify({
    batchId: 'b-new',
    decisions: [{ messageId: 'm-new', bucket: 'action_needed', reason: 'new' }],
  });

  const cppThenJson = runParseAndCaptureWarns(
    `示例代码：\n\`\`\`c++\nint main() { return 0; }\n\`\`\`\n\`\`\`json\n${validDecisionB}\n\`\`\``,
  );
  assert.equal(cppThenJson.warns.length, 0);
  assert.equal(cppThenJson.parsed?.batchId, 'b-new');
  assert.equal(cppThenJson.parsed?.decisions[0]?.messageId, 'm-new');

  const csharpAndMimeThenJson = runParseAndCaptureWarns(
    `\`\`\`c#\nConsole.WriteLine("hi");\n\`\`\`\n\`\`\`text/plain\n{not json}\n\`\`\`\n\`\`\`json title="triage"\n${validDecisionB}\n\`\`\``,
  );
  assert.equal(csharpAndMimeThenJson.warns.length, 0);
  assert.equal(csharpAndMimeThenJson.parsed?.batchId, 'b-new');

  const oldJsonCppNewJson = runParseAndCaptureWarns(
    `\`\`\`json\n${validDecisionA}\n\`\`\`\n\`\`\`c++\nauto x = 1;\n\`\`\`\n\`\`\`json\n${validDecisionB}\n\`\`\``,
  );
  assert.equal(oldJsonCppNewJson.warns.length, 0);
  assert.equal(
    oldJsonCppNewJson.parsed?.batchId,
    'b-new',
    'Must select the latest valid json block after c++ fence, never fall back to old json',
  );

  const fourBacktickMarkdown = runParseAndCaptureWarns(
    '说明：\n````markdown\n示例：\n```json\n{"secret": "NESTED_SECRET_555", broken\n```\n````',
  );
  assert.equal(fourBacktickMarkdown.parsed, undefined);
  assert.equal(
    fourBacktickMarkdown.warns.length,
    0,
    '4-backtick markdown fence containing nested broken json must emit 0 warnings',
  );

  // Dual-store (SQLite + PGlite) tests for P0-A, P0-B, P1-A, P1-B
  const pglite = new PGlite();
  t.after(() => pglite.close());
  const pgSchema = 'briefing_r2_hardening';
  const pgDb = createPgliteDbContext(pglite, pgSchema);
  const pgStore = new PostgresBriefingStore(pgDb);
  await pgStore.init();

  const sqlDir = await mkdtemp(join(tmpdir(), 'pier-briefing-r2-hardening-'));
  t.after(() => rm(sqlDir, { recursive: true, force: true }));
  const sqlStore = new SqliteBriefingStore(sqlDir);
  t.after(() => sqlStore.close());

  for (const [label, store] of [
    ['sqlite', sqlStore],
    ['postgres', pgStore],
  ] as const) {
    // 1) P0-A Scenario 1: Group B & Group A enter unassigned queue BEFORE creating a Group A-only coordinator.
    //    Scoped rebind must bind ONLY Group A and NEVER bind Group B to Group A coordinator!
    const unassignedB = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: GLOBAL_COORDINATOR_ID,
        dedupeKey: `rebind-b-${label}`,
        sessionId: 'lead-b',
        sessionTitle: 'Lead B',
        groupId: 'grp-B',
        groupTitle: 'Group B',
        turnId: 'tb1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Group B Secret',
        summary: 'Group B payload',
        rawText: 'Confidential B',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: GLOBAL_COORDINATOR_ID,
        sessionId: 'lead-b',
        turnId: 'tb1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );
    const unassignedA = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: GLOBAL_COORDINATOR_ID,
        dedupeKey: `rebind-a-${label}`,
        sessionId: 'lead-a',
        sessionTitle: 'Lead A',
        groupId: 'grp-A',
        groupTitle: 'Group A',
        turnId: 'ta1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Group A Task',
        summary: 'Group A payload',
        rawText: 'Normal A',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: GLOBAL_COORDINATOR_ID,
        sessionId: 'lead-a',
        turnId: 'ta1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );

    const coordA = await store.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `coord-a-${label}`,
        ownerId: 'admin',
        scope: { kind: 'groups', groupIds: ['grp-A'], includeDescendants: true },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord-a',
      debounceSeconds: 0,
      maxBatchSize: 10,
    });

    const reboundCount = await store.rebindUnassignedTriageQueue(
      'admin',
      coordA.id,
      nowIso,
      coordA.scope,
    );
    assert.equal(
      reboundCount,
      1,
      `[${label}] Only Group A queue item may be rebound to Group A coordinator`,
    );
    const itemBAfterRebind = (await store.getItem('admin', unassignedB.item.id))!;
    const itemAAfterRebind = (await store.getItem('admin', unassignedA.item.id))!;
    assert.equal(
      itemBAfterRebind.coordinatorId ?? '',
      GLOBAL_COORDINATOR_ID,
      `[${label}] Group B item must NOT be rebound to Group A coordinator`,
    );
    assert.equal(itemAAfterRebind.coordinatorId, coordA.id);

    // 2) P0-A Scenario 2: Coordinator starts with scope=all, receives Group A + Group B into its queue,
    //    then narrows scope to Group A BEFORE dispatch. Pre-dispatch check MUST block Group B!
    const coordNarrow = await store.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `coord-narrow-${label}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-narrow',
      debounceSeconds: 0,
      maxBatchSize: 10,
    });
    const narrowItemA = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coordNarrow.id,
        dedupeKey: `narrow-a-${label}`,
        sessionId: 'lead-a',
        sessionTitle: 'Lead A',
        groupId: 'grp-A',
        turnId: 'tna',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Allowed A',
        summary: 'Allowed A',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coordNarrow.id,
        sessionId: 'lead-a',
        turnId: 'tna',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );
    const narrowItemB = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coordNarrow.id,
        dedupeKey: `narrow-b-${label}`,
        sessionId: 'lead-b',
        sessionTitle: 'Lead B',
        groupId: 'grp-B',
        turnId: 'tnb',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Forbidden B',
        summary: 'Forbidden B',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coordNarrow.id,
        sessionId: 'lead-b',
        turnId: 'tnb',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );

    // Narrow scope to Group A right before flushing
    await store.saveCoordinator({
      ...coordNarrow,
      scope: { kind: 'groups', groupIds: ['grp-A'], includeDescendants: true },
    });

    const dispatchedIds: string[] = [];
    const narrowRunner = new TriageQueueRunner(store, {
      async executeBatch(ctx) {
        dispatchedIds.push(...ctx.items.map((x) => x.id));
        return { ok: true };
      },
    });
    await narrowRunner.flushNow('admin', coordNarrow.id);
    narrowRunner.stop();

    assert.deepEqual(
      dispatchedIds,
      [narrowItemA.item.id],
      `[${label}] Pre-dispatch scope enforcement must block Group B and dispatch only Group A`,
    );
    const blockedB = (await store.getItem('admin', narrowItemB.item.id))!;
    assert.equal(blockedB.triageStatus, 'failed');
    assert.equal(blockedB.triageError, 'coordinator_scope_mismatch');

    // 3) P0-B + P1-B: Corrupted scope_json (invalid JSON / empty string / wrong types) &
    //    corrupted rule config_json ("" / {"groupIds": 42}) MUST fail closed with 0 matches!
    const badScopeId = `coord-bad-scope-${label}`;
    await store.saveCoordinator({
      ...createDefaultBriefingCoordinator({ id: badScopeId, ownerId: 'admin', nowIso }),
      coordinatorSessionId: 'sess-bad-scope',
    });
    await store.saveInboxRule({
      ...createDefaultInboxRule('admin', nowIso),
      id: `rule-empty-cfg-${label}`,
      priority: 1,
      groupIds: ['grp-A'],
    });
    await store.saveInboxRule({
      ...createDefaultInboxRule('admin', nowIso),
      id: `rule-bad-type-${label}`,
      priority: 2,
      groupIds: ['grp-A'],
    });

    if (label === 'sqlite') {
      const raw = new DatabaseSync(join(sqlDir, 'plugins', 'briefing', 'briefing.sqlite'));
      raw.exec(`
        UPDATE briefing_coordinators SET scope_json = '{corrupted-scope' WHERE id = '${badScopeId}';
        UPDATE briefing_inbox_rules SET config_json = '' WHERE id = 'rule-empty-cfg-sqlite';
        UPDATE briefing_inbox_rules SET config_json = '{"groupIds": 42}' WHERE id = 'rule-bad-type-sqlite';
      `);
      raw.close();
    } else {
      await pgDb.query(
        `UPDATE "${pgSchema}"."pier_briefing_coordinators" SET scope_json = $1 WHERE id = $2`,
        ['{corrupted-scope', badScopeId],
      );
      await pgDb.query(
        `UPDATE "${pgSchema}"."pier_briefing_inbox_rules" SET config_json = $1 WHERE id = $2`,
        ['', 'rule-empty-cfg-postgres'],
      );
      await pgDb.query(
        `UPDATE "${pgSchema}"."pier_briefing_inbox_rules" SET config_json = $1 WHERE id = $2`,
        ['{"groupIds": 42}', 'rule-bad-type-postgres'],
      );
    }

    const loadedBadCoord = (await store.getCoordinator('admin', badScopeId))!;
    assert.equal(
      loadedBadCoord.scopeCorrupted,
      true,
      `[${label}] Corrupted scope_json must set scopeCorrupted=true`,
    );
    assert.equal(
      loadedBadCoord.enabled,
      false,
      `[${label}] Corrupted scope_json must disable coordinator`,
    );
    assert.notEqual(
      loadedBadCoord.scope.kind,
      'all',
      `[${label}] Corrupted scope_json must NOT widen to kind='all'`,
    );

    const loadedEmptyRule = (await store.getInboxRule('admin', `rule-empty-cfg-${label}`))!;
    const loadedBadTypeRule = (await store.getInboxRule('admin', `rule-bad-type-${label}`))!;
    assert.equal(
      loadedEmptyRule.corrupted,
      true,
      `[${label}] Empty config_json "" must fail closed`,
    );
    assert.equal(loadedEmptyRule.enabled, false);
    assert.equal(
      loadedBadTypeRule.corrupted,
      true,
      `[${label}] Wrong-type {"groupIds": 42} must fail closed`,
    );
    assert.equal(loadedBadTypeRule.enabled, false);

    // Neither corrupted rule may match Group B!
    const evalCorrupt = evaluateInboxRules([loadedEmptyRule, loadedBadTypeRule], {
      sessionId: 'lead-b',
      sessionTitle: 'Lead B',
      eventType: 'turn.completed',
      text: 'Group B message',
      topology: { groupId: 'grp-B', role: 'lead', isManagedChild: false },
      hasTopologyProvider: true,
    });
    assert.equal(evalCorrupt.matched, false, `[${label}] Corrupted rules must produce 0 matches`);

    // 4) P1-A: Missing host.readOperation during startup recovery MUST fail-closed with 0 auto-resends!
    //    Run on a completely isolated fresh store so prior queued coordinators cannot trigger unrelated flushes.
    const isoSqlDir =
      label === 'sqlite' ? await mkdtemp(join(tmpdir(), 'pier-briefing-r6-iso-')) : undefined;
    const isoPglite = label === 'postgres' ? new PGlite() : undefined;
    if (isoSqlDir) t.after(() => rm(isoSqlDir, { recursive: true, force: true }));
    if (isoPglite) t.after(() => isoPglite.close());
    const isoStore =
      label === 'sqlite'
        ? new SqliteBriefingStore(isoSqlDir!)
        : new PostgresBriefingStore(createPgliteDbContext(isoPglite!, 'briefing_r6_iso'));
    if (label === 'sqlite') {
      t.after(() => (isoStore as SqliteBriefingStore).close());
    } else {
      await (isoStore as PostgresBriefingStore).init();
    }

    const coordNoReadOp = await isoStore.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `coord-noreadop-${label}`,
        ownerId: 'admin',
        nowIso,
      }),
      coordinatorSessionId: 'sess-noreadop',
      debounceSeconds: 0,
    });
    const stuckItem = await isoStore.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coordNoReadOp.id,
        dedupeKey: `stuck-noreadop-${label}`,
        sessionId: 'lead-s',
        sessionTitle: 'Lead S',
        turnId: 'ts1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'In-flight before crash',
        summary: 'In-flight',
        triageStatus: 'triaging',
      },
      {
        ownerId: 'admin',
        coordinatorId: coordNoReadOp.id,
        sessionId: 'lead-s',
        turnId: 'ts1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );
    await isoStore.claimTriageBatch(
      'admin',
      coordNoReadOp.id,
      `batch-noreadop-${label}`,
      `briefing-batch-noreadop-${label}`,
      10,
      nowIso,
      { ignoreAvailableAt: true },
    );

    const hostWithoutReadOp = {} as Parameters<typeof reconcileStaleTriageDispatch>[0];
    let resendCalls = 0;
    const resentItemIds: string[] = [];
    const noReadOpRunner = new TriageQueueRunner(isoStore, {
      reconcileStaleDispatch: (info) =>
        reconcileStaleTriageDispatch(hostWithoutReadOp, isoStore, info),
      async executeBatch(ctx) {
        resendCalls += 1;
        resentItemIds.push(...ctx.items.map((x) => x.id));
        return { ok: true };
      },
    });
    await noReadOpRunner.start();
    await new Promise((r) => setTimeout(r, 40));
    noReadOpRunner.stop();

    assert.equal(
      resendCalls,
      0,
      `[${label}] Missing host.readOperation must fail-closed with 0 duplicate resends`,
    );
    assert.equal(
      resentItemIds.includes(stuckItem.item.id),
      false,
      `[${label}] Target stuck item must never be re-dispatched`,
    );
    const stuckAfter = (await isoStore.getItem('admin', stuckItem.item.id))!;
    assert.equal(stuckAfter.triageStatus, 'failed');
    assert.match(stuckAfter.triageError ?? '', /dispatch_reconciliation_unavailable/);
  }
});

test('R3 P0 send-boundary scope race (SQLite + PGlite): narrowing scope, corrupting scope_json, or deleting coordinator during async readSession blocks B-group leak with 0 sends', async (t) => {
  const nowIso = '2026-12-29T14:00:00.000Z';

  const pglite = new PGlite();
  t.after(() => pglite.close());
  const pgSchema = 'briefing_r3_send_boundary';
  const pgDb = createPgliteDbContext(pglite, pgSchema);
  const pgStore = new PostgresBriefingStore(pgDb);
  await pgStore.init();

  const sqlDir = await mkdtemp(join(tmpdir(), 'pier-briefing-r3-boundary-'));
  t.after(() => rm(sqlDir, { recursive: true, force: true }));
  const sqlStore = new SqliteBriefingStore(sqlDir);
  t.after(() => sqlStore.close());

  for (const [label, store] of [
    ['sqlite', sqlStore],
    ['postgres', pgStore],
  ] as const) {
    let gateReadSession: (() => Promise<void>) | null = null;
    let onReadSessionEntered: (() => void) | null = null;
    let failNextSendWith: string | null = null;
    let holdNextReply: (() => void) | null = null;
    let pendingReplyTrigger: (() => void) | null = null;
    const triggerPendingReply = () => {
      const fn = pendingReplyTrigger;
      pendingReplyTrigger = null;
      fn?.();
    };
    let coordinatorBusy = false;
    const sentPrompts: Array<{ sessionId: string; text: string; requestId: string }> = [];
    const repliesBySession: Record<
      string,
      Array<{ id: string; turnId: string; role: 'user' | 'assistant'; text: string }>
    > = {
      'sess-coord': [{ id: 'm0', turnId: 't0', role: 'assistant', text: 'ready' }],
    };

    let svcRef: BriefingService | null = null;
    const stubHost = {
      stateDir: sqlDir,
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
      registerAttentionProvider() {},
      getRequestPrincipal() {
        return { role: 'admin' as const, id: 'admin' };
      },
      async authorizeResource() {
        return true;
      },
      async authorizeSession() {
        return true;
      },
      captureSubject() {
        return undefined;
      },
      async listSessions() {
        return {
          sessions: [
            {
              id: 'sess-coord',
              nativeId: 'sess-coord',
              agent: 'codex' as const,
              title: 'Coord',
              cwd: '/tmp',
              updatedAt: nowIso,
              activity: { state: 'idle' as const },
              archived: false,
            },
          ],
        };
      },
      async listSessionsForRequest() {
        return this.listSessions();
      },
      async readSession(sessionId: string) {
        if (gateReadSession) {
          const gate = gateReadSession;
          gateReadSession = null;
          onReadSessionEntered?.();
          await gate();
        }
        return {
          session: {
            id: sessionId,
            nativeId: sessionId,
            agent: 'codex' as const,
            title: 'Coord',
            cwd: '/tmp',
            updatedAt: nowIso,
            activity: { state: coordinatorBusy ? ('running' as const) : ('idle' as const) },
            archived: false,
          },
          access: { mode: 'reply' as const },
          messages: repliesBySession[sessionId] ?? [],
        };
      },
      async sendSystemMessage(sessionId: string, text: string, requestId: string) {
        if (failNextSendWith) {
          throw new PierError('session_busy', failNextSendWith, 409);
        }
        sentPrompts.push({ sessionId, text, requestId });
        const batchMatch = text.match(/分拣批次：(triage-[^\s（]+)/);
        const msgIds = [...text.matchAll(/### messageId=([^\s|]+)/g)].map((m) => m[1]!);
        const replyPayload = JSON.stringify({
          ...(batchMatch ? { batchId: batchMatch[1] } : {}),
          decisions: msgIds.map((messageId) => ({
            messageId,
            bucket: 'review',
            reason: 'Triaged allowed items',
          })),
        });
        const turnId = `turn-${sentPrompts.length}`;
        const coordId =
          svcRef && text.match(/id=([^，）]+)/)?.[1] ? text.match(/id=([^，）]+)/)![1]! : '';
        const deliverReply = () => {
          coordinatorBusy = false;
          repliesBySession[sessionId]!.push({
            id: `reply-${sentPrompts.length}`,
            turnId,
            role: 'assistant',
            text: '```json\n' + replyPayload + '\n```',
          });
          queueMicrotask(() => {
            void svcRef?.digestRunner.notifyCoordinatorTurnCompleted(
              'admin',
              coordId,
              sessionId,
              turnId,
            );
          });
        };
        if (holdNextReply) {
          coordinatorBusy = true;
          const notifySent = holdNextReply;
          holdNextReply = null;
          pendingReplyTrigger = deliverReply;
          queueMicrotask(notifySent);
        } else {
          deliverReply();
        }
        return { requestId, sessionId, status: 'delivered' as const, createdAt: nowIso };
      },
    };

    const service = new BriefingService(
      stubHost as unknown as ConstructorParameters<typeof BriefingService>[0],
      store,
      { digestTimeoutMs: 2000 },
    );
    svcRef = service;
    t.after(() => {
      service.scheduler.stop();
      service.triageQueue.stop();
      service.collector.stop();
      service.digestRunner.close();
    });

    const fakeReq = {};

    // Scenario 1: B-only batch blocked mid-readSession when PATCH narrows scope from all -> Group A
    const coord1 = await store.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `race-c1-${label}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 0,
      maxBatchSize: 10,
    });
    const itemB1 = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord1.id,
        dedupeKey: `race-b1-${label}`,
        sessionId: 'lead-b',
        sessionTitle: 'Lead B',
        groupId: 'grp-B',
        turnId: 'tb-r1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Secret B1',
        summary: 'Secret B1',
        rawText: 'TOP_SECRET_GROUP_B_PAYLOAD_1',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord1.id,
        sessionId: 'lead-b',
        turnId: 'tb-r1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );

    let releaseRead!: () => void;
    const enteredRead = new Promise<void>((resolve) => {
      onReadSessionEntered = resolve;
    });
    gateReadSession = () =>
      new Promise<void>((resolve) => {
        releaseRead = resolve;
      });

    const flushP1 = service.triageQueue.flushNow('admin', coord1.id);
    await enteredRead;
    // Concurrently narrow scope to Group A ONLY while readSession is suspended!
    await service.updateCoordinator(fakeReq, coord1.id, {
      scope: { kind: 'groups', groupIds: ['grp-A'], includeDescendants: true },
    });
    releaseRead();
    const flushRes1 = await flushP1;

    assert.equal(flushRes1.ok, false);
    assert.equal(
      sentPrompts.length,
      0,
      `[${label}] B-group payload must NEVER reach sendSystemMessage after mid-flight scope narrowing`,
    );
    const b1After = (await store.getItem('admin', itemB1.item.id))!;
    assert.equal(b1After.triageStatus, 'failed');
    assert.equal(b1After.triageError, 'coordinator_scope_mismatch');
    const q1After = await store.listTriageQueue('admin', coord1.id);
    assert.equal(q1After[0]!.status, 'failed');

    // Scenario 2: Mixed batch (A + B) narrowed to A mid-readSession -> ONLY A sent, B stripped & failed
    const coord2 = await store.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `race-c2-${label}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 0,
      maxBatchSize: 10,
    });
    const itemA2 = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord2.id,
        dedupeKey: `race-a2-${label}`,
        sessionId: 'lead-a',
        sessionTitle: 'Lead A',
        groupId: 'grp-A',
        turnId: 'ta-r2',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Allowed A2',
        summary: 'Allowed A2',
        rawText: 'ALLOWED_GROUP_A_PAYLOAD_2',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord2.id,
        sessionId: 'lead-a',
        turnId: 'ta-r2',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );
    const itemB2 = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord2.id,
        dedupeKey: `race-b2-${label}`,
        sessionId: 'lead-b',
        sessionTitle: 'Lead B',
        groupId: 'grp-B',
        turnId: 'tb-r2',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Forbidden B2',
        summary: 'Forbidden B2',
        rawText: 'TOP_SECRET_GROUP_B_PAYLOAD_2',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord2.id,
        sessionId: 'lead-b',
        turnId: 'tb-r2',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );

    const enteredRead2 = new Promise<void>((resolve) => {
      onReadSessionEntered = resolve;
    });
    gateReadSession = () =>
      new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
    let resolveSent2!: () => void;
    const sent2 = new Promise<void>((resolve) => {
      resolveSent2 = resolve;
    });
    holdNextReply = resolveSent2;

    const flushP2 = service.triageQueue.flushNow('admin', coord2.id);
    await enteredRead2;
    await service.updateCoordinator(fakeReq, coord2.id, {
      scope: { kind: 'groups', groupIds: ['grp-A'], includeDescendants: true },
    });
    releaseRead();
    await sent2;

    // R5 P1: While A's coordinator turn is STILL IN-FLIGHT (before reply arrives),
    // B's queue row must ALREADY be terminal 'failed' (NOT stuck in 'processing')!
    const deadlineInFlight = Date.now() + 1000;
    while (Date.now() < deadlineInFlight) {
      const qCheck = await store.listTriageQueue('admin', coord2.id);
      if (qCheck.find((q) => q.itemId === itemB2.item.id)?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const q2InFlight = await store.listTriageQueue('admin', coord2.id);
    assert.equal(
      q2InFlight.find((q) => q.itemId === itemB2.item.id)!.status,
      'failed',
      `[${label}] B queue row must terminate immediately while A turn is still in-flight`,
    );
    assert.equal(
      q2InFlight.find((q) => q.itemId === itemB2.item.id)!.lastError,
      'coordinator_scope_mismatch',
    );
    assert.equal(
      q2InFlight.find((q) => q.itemId === itemA2.item.id)!.status,
      'processing',
      `[${label}] A queue row should still be processing while waiting for reply`,
    );

    // Release A's coordinator reply now
    triggerPendingReply();
    const flushRes2 = await flushP2;

    assert.equal(flushRes2.ok, true);
    assert.equal(sentPrompts.length, 1);
    assert.match(sentPrompts[0]!.text, /ALLOWED_GROUP_A_PAYLOAD_2/);
    assert.doesNotMatch(
      sentPrompts[0]!.text,
      /TOP_SECRET_GROUP_B_PAYLOAD_2/,
      `[${label}] B-group text must be stripped before sendSystemMessage in mixed batch`,
    );
    assert.equal((await store.getItem('admin', itemA2.item.id))!.triageStatus, 'triaged');
    const b2After = (await store.getItem('admin', itemB2.item.id))!;
    assert.equal(b2After.triageStatus, 'failed');
    assert.equal(b2After.triageError, 'coordinator_scope_mismatch');
    const q2All = await store.listTriageQueue('admin', coord2.id);
    assert.equal(q2All.find((q) => q.itemId === itemA2.item.id)!.status, 'done');
    assert.equal(q2All.find((q) => q.itemId === itemB2.item.id)!.status, 'failed');

    // Scenario 3: scope_json corrupted in DB mid-readSession -> 0 sends, failed/coordinator_scope_corrupted
    const coord3 = await store.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `race-c3-${label}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 0,
      maxBatchSize: 10,
    });
    const itemB3 = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord3.id,
        dedupeKey: `race-b3-${label}`,
        sessionId: 'lead-b',
        sessionTitle: 'Lead B',
        groupId: 'grp-B',
        turnId: 'tb-r3',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Secret B3',
        summary: 'Secret B3',
        rawText: 'TOP_SECRET_GROUP_B_PAYLOAD_3',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord3.id,
        sessionId: 'lead-b',
        turnId: 'tb-r3',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );

    const enteredRead3 = new Promise<void>((resolve) => {
      onReadSessionEntered = resolve;
    });
    gateReadSession = () =>
      new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
    const sentBefore3 = sentPrompts.length;
    const flushP3 = service.triageQueue.flushNow('admin', coord3.id);
    await enteredRead3;
    if (label === 'sqlite') {
      const raw = new DatabaseSync(join(sqlDir, 'plugins', 'briefing', 'briefing.sqlite'));
      raw.exec(
        `UPDATE briefing_coordinators SET scope_json = '{broken-mid-flight' WHERE id = '${coord3.id}'`,
      );
      raw.close();
    } else {
      await pgDb.query(
        `UPDATE "${pgSchema}"."pier_briefing_coordinators" SET scope_json = $1 WHERE id = $2`,
        ['{broken-mid-flight', coord3.id],
      );
    }
    releaseRead();
    const flushRes3 = await flushP3;

    assert.equal(flushRes3.ok, false);
    assert.equal(
      sentPrompts.length,
      sentBefore3,
      `[${label}] Corrupted scope_json mid-flight must produce 0 sends`,
    );
    const b3After = (await store.getItem('admin', itemB3.item.id))!;
    assert.equal(b3After.triageStatus, 'failed');
    assert.equal(b3After.triageError, 'coordinator_scope_corrupted');
    assert.equal((await store.listTriageQueue('admin', coord3.id))[0]!.status, 'failed');

    // Scenario 4: coordinator deleted mid-readSession -> 0 sends, failed/coordinator_not_found
    const coord4 = await store.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `race-c4-${label}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 0,
      maxBatchSize: 10,
    });
    const itemB4 = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord4.id,
        dedupeKey: `race-b4-${label}`,
        sessionId: 'lead-b',
        sessionTitle: 'Lead B',
        groupId: 'grp-B',
        turnId: 'tb-r4',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Secret B4',
        summary: 'Secret B4',
        rawText: 'TOP_SECRET_GROUP_B_PAYLOAD_4',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord4.id,
        sessionId: 'lead-b',
        turnId: 'tb-r4',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );

    const enteredRead4 = new Promise<void>((resolve) => {
      onReadSessionEntered = resolve;
    });
    gateReadSession = () =>
      new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
    const sentBefore4 = sentPrompts.length;
    const flushP4 = service.triageQueue.flushNow('admin', coord4.id);
    await enteredRead4;
    await service.deleteCoordinator(fakeReq, coord4.id);
    releaseRead();
    const flushRes4 = await flushP4;

    assert.equal(flushRes4.ok, false);
    assert.equal(
      sentPrompts.length,
      sentBefore4,
      `[${label}] Deleted coordinator mid-flight must produce 0 sends`,
    );
    const b4After = (await store.getItem('admin', itemB4.item.id))!;
    assert.equal(b4After.triageStatus, 'failed');
    assert.equal(b4After.triageError, 'coordinator_not_found');
    assert.equal((await store.listTriageQueue('admin', coord4.id))[0]!.status, 'failed');

    // Scenario 5 (R4): Mixed batch (A + B) narrowed to A mid-readSession + sendSystemMessage fails ("simulated-busy"):
    //   B must IMMEDIATELY become terminal failed/coordinator_scope_mismatch (0 retries),
    //   while ONLY A retries and on final attempt fails with "simulated-busy".
    const coord5 = await store.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `race-c5-${label}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 0,
      maxBatchSize: 10,
    });
    const itemA5 = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord5.id,
        dedupeKey: `race-a5-${label}`,
        sessionId: 'lead-a',
        sessionTitle: 'Lead A',
        groupId: 'grp-A',
        turnId: 'ta-r5',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Allowed A5',
        summary: 'Allowed A5',
        rawText: 'ALLOWED_GROUP_A_PAYLOAD_5',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord5.id,
        sessionId: 'lead-a',
        turnId: 'ta-r5',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );
    const itemB5 = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord5.id,
        dedupeKey: `race-b5-${label}`,
        sessionId: 'lead-b',
        sessionTitle: 'Lead B',
        groupId: 'grp-B',
        turnId: 'tb-r5',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Forbidden B5',
        summary: 'Forbidden B5',
        rawText: 'TOP_SECRET_GROUP_B_PAYLOAD_5',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord5.id,
        sessionId: 'lead-b',
        turnId: 'tb-r5',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );

    const enteredRead5 = new Promise<void>((resolve) => {
      onReadSessionEntered = resolve;
    });
    gateReadSession = () =>
      new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
    failNextSendWith = 'simulated-busy';
    const sentBefore5 = sentPrompts.length;

    const flushP5 = service.triageQueue.flushNow('admin', coord5.id);
    await enteredRead5;
    await service.updateCoordinator(fakeReq, coord5.id, {
      scope: { kind: 'groups', groupIds: ['grp-A'], includeDescendants: true },
    });
    releaseRead();
    const flushRes5 = await flushP5;

    assert.equal(flushRes5.ok, false);
    assert.equal(
      sentPrompts.length,
      sentBefore5,
      `[${label}] Failed send must not record delivered prompt`,
    );

    // After attempt 1: B is already terminal failed/coordinator_scope_mismatch (attempts=1, status=failed),
    // while ONLY A is queued for retry with triageError='simulated-busy'.
    const q5AfterFirst = await store.listTriageQueue('admin', coord5.id);
    const q5B = q5AfterFirst.find((q) => q.itemId === itemB5.item.id)!;
    const q5A = q5AfterFirst.find((q) => q.itemId === itemA5.item.id)!;
    assert.equal(
      q5B.status,
      'failed',
      `[${label}] B must terminate immediately as failed, never requeued`,
    );
    assert.equal(q5B.lastError, 'coordinator_scope_mismatch');
    assert.equal(q5A.status, 'queued', `[${label}] Only A should be requeued for backoff retry`);
    assert.equal(q5A.lastError, 'simulated-busy');
    const b5First = (await store.getItem('admin', itemB5.item.id))!;
    const a5First = (await store.getItem('admin', itemA5.item.id))!;
    assert.equal(b5First.triageStatus, 'failed');
    assert.equal(b5First.triageError, 'coordinator_scope_mismatch');
    assert.equal(a5First.triageStatus, 'queued');
    assert.equal(a5First.triageError, 'simulated-busy');

    // Exhaust A's remaining attempts (attempt 2 & attempt 3) -> A ends as failed/simulated-busy,
    // while B remains untouched with attempts=1 and coordinator_scope_mismatch!
    await service.triageQueue.flushNow('admin', coord5.id);
    await service.triageQueue.flushNow('admin', coord5.id);
    failNextSendWith = null;

    const q5Final = await store.listTriageQueue('admin', coord5.id);
    const q5BFinal = q5Final.find((q) => q.itemId === itemB5.item.id)!;
    const q5AFinal = q5Final.find((q) => q.itemId === itemA5.item.id)!;
    assert.equal(q5BFinal.status, 'failed');
    assert.equal(q5BFinal.attempts, 1, `[${label}] B must have 0 retries after scope block`);
    assert.equal(q5BFinal.lastError, 'coordinator_scope_mismatch');
    assert.equal(q5AFinal.status, 'failed');
    assert.equal(q5AFinal.attempts, 3);
    assert.equal(q5AFinal.lastError, 'simulated-busy');
    const b5Final = (await store.getItem('admin', itemB5.item.id))!;
    const a5Final = (await store.getItem('admin', itemA5.item.id))!;
    assert.equal(b5Final.triageError, 'coordinator_scope_mismatch');
    assert.equal(a5Final.triageStatus, 'failed');
    assert.equal(a5Final.triageError, 'simulated-busy');
  }
});

test('Track 95B CLI end-to-end ordinary-agent configuration loop (status, rules add/update/explain/delete, config set, coordinator update, memory set/list/delete)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-cli-95b-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const nowIso = new Date().toISOString();
  const sessions: NativeSession[] = [
    {
      nativeId: 'sess-alpha',
      title: 'Alpha Worker',
      cwd: '/workspace/app',
      updatedAt: nowIso,
      activity: { state: 'idle' },
    },
    {
      nativeId: 'sess-beta',
      title: 'Beta Triage',
      cwd: '/workspace/ops',
      updatedAt: nowIso,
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
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('not_found', 'Not found', 404);
      return found;
    },
    async read(nativeId) {
      return { session: await this.lookup(nativeId), access: { mode: 'reply' }, messages: [] };
    },
    async send(nativeId) {
      await this.lookup(nativeId);
      return { nativeId };
    },
  };

  const journal = new SendJournal(dir);
  const server = buildServer({
    journal,
    service: new PierService([{ adapter, source: 'codex.cccccccccccccccccccccccc' }], () => true),
    plugins: [createBriefingPlugin({ digestTimeoutMs: 1000 })],
  });
  t.after(() => server.close());

  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const httpClient = new PierClient({ baseUrl: base, token: journal.token });
  const listed = await httpClient.list();
  const alphaId = listed.sessions.find((s) => s.title === 'Alpha Worker')!.id;
  const betaId = listed.sessions.find((s) => s.title === 'Beta Triage')!.id;

  const briefingRequire = createRequire(resolve('plugins/briefing/package.json'));
  const { Command: CommanderCommand } = briefingRequire('commander') as {
    Command: new () => {
      exitOverride(): void;
      parseAsync(argv: readonly string[], options?: { from?: 'user' }): Promise<unknown>;
    };
  };

  const runCliJson = async <T>(argv: string[]): Promise<T> => {
    const program = new CommanderCommand();
    program.exitOverride();
    let captured: unknown = undefined;
    registerCli({
      program,
      client: () => httpClient,
      config: { port: 0, state: dir, baseUrl: base },
      output: (data) => {
        captured = data;
      },
      pluginDataDir: () => dir,
      env: process.env,
      options: {},
    });
    await program.parseAsync(['briefing', ...argv, '--json'], { from: 'user' });
    return captured as T;
  };

  // 1. Inspect initial status & rules
  const status0 = await runCliJson<{ counts: { actionNeeded: number }; coordinators: unknown[] }>([
    'status',
  ]);
  assert.equal(status0.counts.actionNeeded, 0);

  const rules0 = await runCliJson<{ rules: InboxFilterRule[] }>(['rules', 'list']);
  assert.ok(rules0.rules.length >= 1, 'Default rule should exist');

  // 2. Add rule via `rules add` alias with all dimensions + targetSessionId
  const added = await runCliJson<{ rule: InboxFilterRule }>([
    'rules',
    'add',
    '--name',
    '按项目目录分流',
    '--priority',
    '25',
    '--roles',
    'standalone',
    '--agents',
    'codex',
    '--devices',
    'local',
    '--cwd-prefixes',
    '/workspace/app',
    '--match-keywords',
    'deploy,release',
    '--ignore-keywords',
    'heartbeat',
    '--action',
    'triage',
    '--target-session',
    betaId,
  ]);
  assert.equal(added.rule.priority, 25);
  assert.deepEqual(added.rule.sourceRoles, ['standalone']);
  assert.deepEqual(added.rule.agents, ['codex']);
  assert.deepEqual(added.rule.deviceIds, ['local']);
  assert.deepEqual(added.rule.cwdPrefixes, ['/workspace/app']);
  assert.equal(added.rule.targetSessionId, betaId);

  // 3. Explain rule match
  const explained = await runCliJson<{
    evaluation: { matched: boolean; ruleId?: string; targetSessionId?: string; action: string };
  }>([
    'rules',
    'explain',
    '--session',
    alphaId,
    '--agent',
    'codex',
    '--cwd',
    '/workspace/app/api',
    '--text',
    'ready to deploy v2',
  ]);
  assert.equal(explained.evaluation.matched, true);
  assert.equal(explained.evaluation.ruleId, added.rule.id);
  assert.equal(explained.evaluation.targetSessionId, betaId);
  assert.equal(explained.evaluation.action, 'triage');

  // 4. Update rule via `rules update <id>` including clearing optional fields with ""
  const updatedRule = await runCliJson<{ rule: InboxFilterRule }>([
    'rules',
    'update',
    added.rule.id,
    '--name',
    '已更新目录规则',
    '--priority',
    '15',
    '--enabled',
    'false',
    '--ignore-keywords',
    '',
    '--target-session',
    '',
  ]);
  assert.equal(updatedRule.rule.name, '已更新目录规则');
  assert.equal(updatedRule.rule.priority, 15);
  assert.equal(updatedRule.rule.enabled, false);
  assert.equal(updatedRule.rule.ignoreKeywords, undefined);
  assert.equal(updatedRule.rule.targetSessionId, undefined);

  // 4b. P1-4 & P2-2: Reject malformed CSV (e.g. ',,') and empty --priority without mutating existing rule
  const expectCliReject = async (args: string[], label: string) => {
    await assert.rejects(
      () => runCliJson(args),
      (err: unknown) => {
        const cliErr = err as { code?: string; exitCode?: number };
        assert.equal(cliErr.code, 'invalid_argument', `[${label}] expected invalid_argument`);
        assert.equal(cliErr.exitCode, 2, `[${label}] expected non-zero exitCode 2`);
        return true;
      },
      `[${label}] should reject invalid CLI args`,
    );
  };

  await expectCliReject(['rules', 'update', added.rule.id, '--agents', ',,'], 'update agents ,,');
  await expectCliReject(['rules', 'update', added.rule.id, '--agents', ' , '], 'update agents ws');
  await expectCliReject(
    ['rules', 'update', added.rule.id, '--cwd-prefixes', ',,'],
    'update cwd ,,',
  );
  await expectCliReject(['rules', 'update', added.rule.id, '--roles', ',,'], 'update roles ,,');
  await expectCliReject(
    ['rules', 'update', added.rule.id, '--match-keywords', ',,'],
    'update match-keywords ,,',
  );
  await expectCliReject(
    ['rules', 'update', added.rule.id, '--target-session', '   '],
    'update target-session whitespace',
  );
  await expectCliReject(['rules', 'update', added.rule.id, '--priority', ''], 'update priority ""');
  await expectCliReject(
    ['rules', 'add', '--name', '空优先级测试', '--priority', ''],
    'add priority ""',
  );
  await expectCliReject(
    ['rules', 'add', '--name', '非法CSV测试', '--agents', ',,'],
    'add agents ,,',
  );
  await expectCliReject(['rules', 'add', '--name', '空CSV测试', '--agents', ''], 'add agents ""');

  // Verify the existing rule's agents restriction was NOT cleared by the rejected update
  const afterRejected = await runCliJson<{ rules: InboxFilterRule[] }>(['rules', 'list']);
  const preserved = afterRejected.rules.find((r) => r.id === added.rule.id);
  assert.ok(preserved, 'Rule must still exist after rejected update');
  assert.deepEqual(
    preserved.agents,
    ['codex'],
    'Malformed CSV must not silently clear existing agents restriction',
  );

  // Explicit empty string "" IS still allowed on update to intentionally clear an optional field
  const clearedAgents = await runCliJson<{ rule: InboxFilterRule }>([
    'rules',
    'update',
    added.rule.id,
    '--agents',
    '',
  ]);
  assert.equal(clearedAgents.rule.agents, undefined);

  // 5. Delete rule
  const delRule = await runCliJson<{ deleted: boolean }>(['rules', 'delete', added.rule.id]);
  assert.equal(delRule.deleted, true);

  // 6. Bind triage session + batching + allowAutoReply via `config set` and verify `config get`
  await runCliJson([
    'config',
    'set',
    '--session',
    alphaId,
    '--debounce',
    '15',
    '--max-wait',
    '45',
    '--max-batch',
    '6',
    '--allow-auto-reply',
    'true',
  ]);
  const cfg = await runCliJson<{
    config: {
      coordinatorId?: string;
      coordinatorSessionId?: string;
      debounceSeconds: number;
      maxWaitSeconds: number;
      maxBatchSize: number;
      allowAutoReply: boolean;
    };
  }>(['config', 'get']);
  assert.equal(cfg.config.coordinatorSessionId, alphaId);
  assert.equal(cfg.config.debounceSeconds, 15);
  assert.equal(cfg.config.maxWaitSeconds, 45);
  assert.equal(cfg.config.maxBatchSize, 6);
  assert.equal(cfg.config.allowAutoReply, true);

  // 7. Update allowAutoReply back to false via `coordinator update`
  assert.ok(cfg.config.coordinatorId);
  const coordUpd = await runCliJson<{ coordinator: { allowAutoReply: boolean } }>([
    'coordinator',
    'update',
    cfg.config.coordinatorId,
    '--allow-auto-reply',
    'false',
  ]);
  assert.equal(coordUpd.coordinator.allowAutoReply, false);

  // 8. Policy memory via `memory set` alias + `memory list` + `memory delete`
  const memSet = await runCliJson<{ memory: { key: string; title: string; content: string } }>([
    'memory',
    'set',
    'quiet-hours',
    '--title',
    '夜间免打扰',
    '--content',
    '晚上 22 点后仅紧急异常进入待处理',
  ]);
  assert.equal(memSet.memory.key, 'quiet-hours');
  const memList = await runCliJson<{ memories: Array<{ key: string }> }>(['memory', 'list']);
  assert.ok(memList.memories.some((m) => m.key === 'quiet-hours'));
  const memDel = await runCliJson<{ deleted: boolean }>(['memory', 'delete', 'quiet-hours']);
  assert.equal(memDel.deleted, true);
});

test('Track 95B assist presets & plain-language rule/state summaries are concise, bilingual, and secret-free', () => {
  const nowIso = new Date().toISOString();
  const sampleSessions: Session[] = [
    {
      id: 'codex.aaa.s1',
      nativeId: 's1',
      agent: 'codex',
      title: '发布主控',
      cwd: '/workspace/app',
      updatedAt: nowIso,
      activity: { state: 'idle' },
    },
  ];
  const defaultRule = createDefaultInboxRule('admin', nowIso);
  const targetedRule: InboxFilterRule = {
    ...defaultRule,
    id: 'rule-cwd',
    name: '项目目录分流',
    priority: 20,
    agents: ['codex'],
    cwdPrefixes: ['/workspace/app'],
    targetSessionId: 'codex.aaa.s1',
  };

  const zhUnbound = buildBriefingStateSummary({
    isEn: false,
    rules: [defaultRule],
    memories: [],
    activeCoordinator: null,
    sessions: sampleSessions,
    queue: {
      state: 'unbound',
      queuedCount: 0,
      processingCount: 0,
      failedCount: 0,
      debounceSeconds: 10,
      maxWaitSeconds: 30,
      maxBatchSize: 10,
    },
  });
  assert.ok(zhUnbound.length <= 220, `zhUnbound too long: ${zhUnbound.length}`);
  assert.match(zhUnbound, /1 条生效规则/);
  assert.match(zhUnbound, /未绑默认分拣会话/);

  const enBound = buildBriefingStateSummary({
    isEn: true,
    rules: [defaultRule, targetedRule],
    memories: [
      {
        id: 'm1',
        ownerId: 'admin',
        key: 'quiet-hours',
        title: 'Quiet Hours',
        content: 'Mute after 22:00',
        updatedBy: 'user',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    activeCoordinator: {
      ...createDefaultBriefingCoordinator({ id: 'c1', ownerId: 'admin', nowIso }),
      coordinatorSessionId: 'codex.aaa.s1',
      digest: {
        ownerId: 'admin',
        status: 'idle',
        consecutiveFailures: 0,
        pendingBufferCount: 0,
        updatedAt: nowIso,
      },
      queue: {
        state: 'idle',
        queuedCount: 0,
        processingCount: 0,
        failedCount: 0,
        debounceSeconds: 10,
        maxWaitSeconds: 30,
        maxBatchSize: 10,
      },
      counts: {
        actionNeeded: 0,
        review: 0,
        filtered: 0,
        autoHandled: 0,
        done: 0,
        pendingTriage: 0,
        urgent: 0,
        failed: 0,
        digest: 0,
        snoozed: 0,
        actionable: 0,
      },
    },
    sessions: sampleSessions,
    queue: {
      state: 'idle',
      queuedCount: 0,
      processingCount: 0,
      failedCount: 0,
      debounceSeconds: 10,
      maxWaitSeconds: 30,
      maxBatchSize: 10,
    },
  });
  assert.ok(enBound.length <= 220);
  assert.match(enBound, /2 active rules/);
  assert.match(enBound, /发布主控/);
  assert.match(enBound, /1 memory/);

  const titleMap = new Map([['codex.aaa.s1', '发布主控']]);
  const defaultDesc = describeRuleSummary(defaultRule, { isEn: false, sessionTitleById: titleMap });
  assert.match(defaultDesc, /有拓扑收主控、无拓扑收普通会话/);
  assert.match(defaultDesc, /默认分拣会话/);

  const targetedDesc = describeRuleSummary(targetedRule, {
    isEn: false,
    sessionTitleById: titleMap,
  });
  assert.match(targetedDesc, /\/workspace\/app/);
  assert.match(targetedDesc, /发布主控/);

  for (const isEn of [false, true]) {
    const allPresets = [
      ...getHomeAssistPresets(isEn),
      ...getUnboundAssistPresets(isEn),
      ...getRulesAssistPresets(isEn),
      ...getBatchingAssistPresets(isEn),
      ...getMemoryAssistPresets(isEn),
    ];
    assert.ok(allPresets.length >= 19);
    for (const p of allPresets) {
      assert.ok(p.id.trim().length > 0);
      assert.ok(p.label.trim().length > 0);
      assert.ok(p.intent.trim().length > 0);
      assert.equal(detectSensitiveSecret(p.intent).matched, false, `Preset ${p.id} tripped secret`);
    }
  }
});

test('Track 95C R1 P1-1 & P1-2: unique preference keys & SQLite/PGlite SQL activeOnly filtering before LIMIT', async (t) => {
  // P1-1: Unique preference key derivation prevents silent overwrite on colliding slugs
  const keys = new Set<string>();
  const k1 = deriveMemoryKey('API 发布审批', keys);
  keys.add(k1);
  const k2 = deriveMemoryKey('API 心跳过滤', keys);
  keys.add(k2);
  const k3 = deriveMemoryKey('API 告警归档', keys);
  keys.add(k3);
  assert.equal(k1, 'api');
  assert.equal(k2, 'api-2');
  assert.equal(k3, 'api-3');
  assert.equal(keys.size, 3);
  for (const k of keys) {
    assert.match(k, briefingMemoryKeyPattern, `Derived key "${k}" must match key schema`);
  }

  // P1-2: SQLite & PGlite symmetry — 100 resolved/dismissed filtered items + 2 open filtered items
  // + 1 resolved auto_handled item must return exactly the 3 active items before LIMIT 100.
  const sqliteDir = await mkdtemp(join(tmpdir(), 'pier-briefing-r1-sqlite-'));
  t.after(() => rm(sqliteDir, { recursive: true, force: true }));
  const sqliteStore = new SqliteBriefingStore(sqliteDir);
  t.after(() => sqliteStore.close());

  const pglite = new PGlite();
  t.after(() => pglite.close());
  const pgStore = new PostgresBriefingStore(createPgliteDbContext(pglite, 'briefing_r1'));
  await pgStore.init();

  for (const [label, store] of [
    ['sqlite', sqliteStore],
    ['postgres', pgStore],
  ] as const) {
    const activeA = await store.upsertItem({
      ownerId: 'admin',
      coordinatorId: GLOBAL_COORDINATOR_ID,
      dedupeKey: `r1:${label}:active-1`,
      sessionId: 'codex.aaa.s1',
      sessionTitle: 'Lead 1',
      source: 'lead_inbox',
      bucket: 'filtered',
      priority: 'digest',
      reason: 'triage',
      title: 'Active filtered 1',
      summary: 'Still open',
    });
    const activeB = await store.upsertItem({
      ownerId: 'admin',
      coordinatorId: GLOBAL_COORDINATOR_ID,
      dedupeKey: `r1:${label}:active-2`,
      sessionId: 'codex.aaa.s1',
      sessionTitle: 'Lead 1',
      source: 'lead_inbox',
      bucket: 'filtered',
      priority: 'digest',
      reason: 'triage',
      title: 'Active filtered 2',
      summary: 'Still open',
    });
    const autoHandled = await store.upsertItem({
      ownerId: 'admin',
      coordinatorId: GLOBAL_COORDINATOR_ID,
      dedupeKey: `r1:${label}:auto-1`,
      sessionId: 'codex.aaa.s1',
      sessionTitle: 'Lead 1',
      source: 'lead_inbox',
      bucket: 'auto_handled',
      priority: 'digest',
      reason: 'triage',
      title: 'Auto handled 1',
      summary: 'Handled automatically',
    });
    await store.updateItemStatus('admin', autoHandled.id, {
      status: 'resolved',
      resolvedAt: new Date().toISOString(),
      resolvedBy: 'coordinator',
    });

    for (let i = 0; i < 100; i += 1) {
      const hist = await store.upsertItem({
        ownerId: 'admin',
        coordinatorId: GLOBAL_COORDINATOR_ID,
        dedupeKey: `r1:${label}:hist-${i}`,
        sessionId: 'codex.aaa.s1',
        sessionTitle: 'Lead 1',
        source: 'lead_inbox',
        bucket: 'filtered',
        priority: 'digest',
        reason: 'triage',
        title: `Historical filtered ${i}`,
        summary: 'Already closed',
      });
      await store.updateItemStatus('admin', hist.id, {
        status: i % 2 === 0 ? 'resolved' : 'dismissed',
        resolvedAt: new Date().toISOString(),
        resolvedBy: 'user',
      });
    }

    const counts = await store.countItemsScoped({ ownerId: 'admin' });
    assert.equal(counts.filtered, 2, `[${label}] countItemsScoped must report 2 open filtered`);
    assert.equal(counts.autoHandled, 1, `[${label}] countItemsScoped must report 1 autoHandled`);

    const activeFilteredOnly = await store.listItems({
      ownerId: 'admin',
      buckets: ['filtered'],
      activeOnly: true,
      limit: 100,
    });
    assert.equal(
      activeFilteredOnly.length,
      2,
      `[${label}] activeOnly=true on filtered must return exactly 2 open items despite 100 closed items`,
    );
    assert.deepEqual(
      new Set(activeFilteredOnly.map((i) => i.id)),
      new Set([activeA.id, activeB.id]),
    );

    const activeCombined = await store.listItems({
      ownerId: 'admin',
      buckets: ['filtered', 'auto_handled'],
      activeOnly: true,
      limit: 100,
    });
    assert.equal(
      activeCombined.length,
      3,
      `[${label}] activeOnly=true on filtered+auto_handled must return 2 open filtered + 1 auto_handled`,
    );
    assert.deepEqual(
      new Set(activeCombined.map((i) => i.id)),
      new Set([activeA.id, activeB.id, autoHandled.id]),
    );

    // P1-1 R2: Atomic createOnly on SQLite & Postgres prevents stale-client silent overwrite
    const seededApi4 = await store.upsertMemory({
      ownerId: 'admin',
      coordinatorId: GLOBAL_COORDINATOR_ID,
      key: 'api-4',
      title: 'Original API-4',
      content: 'Must never be overwritten by concurrent createOnly',
      updatedBy: 'user',
      createOnly: true,
    });
    assert.equal(seededApi4.key, 'api-4');

    const concurrentCreate = await store.upsertMemory({
      ownerId: 'admin',
      coordinatorId: GLOBAL_COORDINATOR_ID,
      key: 'api-4',
      title: 'Concurrent API Create',
      content: 'Stale client submitted colliding key api-4',
      updatedBy: 'user',
      createOnly: true,
    });
    assert.equal(
      concurrentCreate.key,
      'api-5',
      `[${label}] createOnly collision on api-4 must atomically allocate api-5`,
    );

    const allMems = await store.listMemories('admin', GLOBAL_COORDINATOR_ID);
    const origCheck = allMems.find((m) => m.key === 'api-4');
    const newCheck = allMems.find((m) => m.key === 'api-5');
    assert.equal(origCheck?.title, 'Original API-4', `[${label}] Original api-4 must stay intact`);
    assert.equal(newCheck?.title, 'Concurrent API Create', `[${label}] New api-5 must be saved`);

    // Explicit edit (createOnly: false) still updates api-4 in place
    const edited = await store.upsertMemory({
      ownerId: 'admin',
      coordinatorId: GLOBAL_COORDINATOR_ID,
      key: 'api-4',
      title: 'Edited API-4',
      content: 'Intentional edit',
      updatedBy: 'user',
      createOnly: false,
    });
    assert.equal(edited.key, 'api-4');
    assert.equal(edited.title, 'Edited API-4');
  }

  // P1-1 + P1-2 R2 HTTP contract across both SQLite & Postgres servers
  for (const driver of ['sqlite', 'postgres'] as const) {
    const httpDir = await mkdtemp(join(tmpdir(), `pier-briefing-r2-http-${driver}-`));
    t.after(() => rm(httpDir, { recursive: true, force: true }));
    const journal = new SendJournal(httpDir);
    let pgCtx: PluginPostgresDatabaseContext | undefined;
    if (driver === 'postgres') {
      const pgl = new PGlite();
      t.after(() => pgl.close());
      pgCtx = createPgliteDbContext(pgl, 'briefing_r2_http');
    }
    const stubAdapter: Adapter = {
      agent: 'codex',
      supportsPierMcp: true,
      async list() {
        return [];
      },
      async lookup() {
        throw new PierError('not_found', 'Not found', 404);
      },
      async read() {
        throw new PierError('not_found', 'Not found', 404);
      },
      async send() {
        throw new PierError('not_found', 'Not found', 404);
      },
    };
    const srv = buildServer({
      journal,
      service: new PierService(
        [{ adapter: stubAdapter, source: 'codex.cccccccccccccccccccccccc' }],
        () => true,
      ),
      plugins: [createBriefingPlugin({ digestTimeoutMs: 500 })],
      ...(pgCtx && { pluginPostgres: pgCtx }),
    });
    t.after(() => srv.close());
    const authHeaders = { authorization: `Bearer ${journal.token}` };

    // P1-1 HTTP: POST /memories with colliding key allocates unique suffix and keeps original intact
    const firstPost = await srv.inject({
      method: 'POST',
      url: '/api/plugins/briefing/memories',
      headers: authHeaders,
      payload: { key: 'api-4', title: 'HTTP Original', content: 'Keep me' },
    });
    assert.equal(firstPost.statusCode, 200);
    assert.equal(firstPost.json<{ memory: { key: string } }>().memory.key, 'api-4');

    const secondPost = await srv.inject({
      method: 'POST',
      url: '/api/plugins/briefing/memories',
      headers: authHeaders,
      payload: { key: 'api-4', title: 'HTTP Concurrent', content: 'Allocate new key' },
    });
    assert.equal(secondPost.statusCode, 200);
    assert.equal(secondPost.json<{ memory: { key: string } }>().memory.key, 'api-5');

    const listMemsRes = await srv.inject({
      method: 'GET',
      url: '/api/plugins/briefing/memories',
      headers: authHeaders,
    });
    const mems = listMemsRes.json<{ memories: Array<{ key: string; title: string }> }>().memories;
    assert.equal(mems.find((m) => m.key === 'api-4')?.title, 'HTTP Original');
    assert.equal(mems.find((m) => m.key === 'api-5')?.title, 'HTTP Concurrent');

    // R3 edge case: 64-char key with 62 trailing 9s must never overflow to scientific notation ("1e+62")
    const hugeDigitsKey = `a-${'9'.repeat(62)}`;
    assert.equal(hugeDigitsKey.length, 64);
    const hugeFirst = await srv.inject({
      method: 'POST',
      url: '/api/plugins/briefing/memories',
      headers: authHeaders,
      payload: { key: hugeDigitsKey, title: 'Huge 1', content: 'First huge key', createOnly: true },
    });
    assert.equal(hugeFirst.statusCode, 200);
    assert.equal(hugeFirst.json<{ memory: { key: string } }>().memory.key, hugeDigitsKey);

    const hugeSecond = await srv.inject({
      method: 'POST',
      url: '/api/plugins/briefing/memories',
      headers: authHeaders,
      payload: {
        key: hugeDigitsKey,
        title: 'Huge 2',
        content: 'Second huge key',
        createOnly: true,
      },
    });
    assert.equal(hugeSecond.statusCode, 200);
    const allocatedHugeKey = hugeSecond.json<{ memory: { key: string } }>().memory.key;
    assert.notEqual(allocatedHugeKey, hugeDigitsKey);
    assert.ok(allocatedHugeKey.length <= 64, `[${driver}] Allocated key length must be <= 64`);
    assert.match(
      allocatedHugeKey,
      briefingMemoryKeyPattern,
      `[${driver}] Allocated key "${allocatedHugeKey}" must match briefingMemoryKeyPattern`,
    );
    assert.equal(allocatedHugeKey.includes('+'), false, `[${driver}] Key must not contain '+'`);

    // Subsequent PUT against the newly allocated key must succeed with HTTP 200
    const putAllocated = await srv.inject({
      method: 'PUT',
      url: `/api/plugins/briefing/memories/${encodeURIComponent(allocatedHugeKey)}`,
      headers: authHeaders,
      payload: { title: 'Huge 2 Updated', content: 'Updated cleanly' },
    });
    assert.equal(
      putAllocated.statusCode,
      200,
      `[${driver}] PUT on allocated key "${allocatedHugeKey}" must return HTTP 200`,
    );

    // P1-2 HTTP: Invalid or empty-CSV status / bucket filters strictly return HTTP 400
    for (const badUrl of [
      '/api/plugins/briefing/items?status=,,',
      '/api/plugins/briefing/items?status=%20,%20',
      '/api/plugins/briefing/items?status=',
      '/api/plugins/briefing/items?status=open,,',
      '/api/plugins/briefing/items?status=bogus',
      '/api/plugins/briefing/items?bucket=,,',
    ]) {
      const badRes = await srv.inject({ method: 'GET', url: badUrl, headers: authHeaders });
      assert.equal(
        badRes.statusCode,
        400,
        `[${driver}] Expected HTTP 400 for malformed query ${badUrl}, got ${badRes.statusCode}`,
      );
    }

    for (const goodUrl of [
      '/api/plugins/briefing/items?status=active',
      '/api/plugins/briefing/items?status=open,snoozed',
    ]) {
      const goodRes = await srv.inject({ method: 'GET', url: goodUrl, headers: authHeaders });
      assert.equal(
        goodRes.statusCode,
        200,
        `[${driver}] Expected HTTP 200 for valid query ${goodUrl}, got ${goodRes.statusCode}`,
      );
    }
  }
});

test('Track 95D Part 2 (SQLite + PGlite): bidirectional state sync (read cursors, turn.started, superseded_by_newer_turn, archived, pre-dispatch skip, markSessionsRead write-back)', async (t) => {
  const { PGlite } = await import('@electric-sql/pglite');

  const sqliteDir = await mkdtemp(join(tmpdir(), 'pier-briefing-sync-sqlite-'));
  t.after(() => rm(sqliteDir, { recursive: true, force: true }));
  const sqliteStore = new SqliteBriefingStore(sqliteDir);
  t.after(() => sqliteStore.close());

  const pg = new PGlite();
  t.after(() => pg.close());
  const pgCtx = createPgliteDbContext(pg, 'pier_briefing_sync_95d');
  const pgStore = new PostgresBriefingStore(pgCtx);
  await pgStore.init();
  t.after(() => pgStore.close());

  for (const [label, store] of [
    ['sqlite', sqliteStore],
    ['pglite', pgStore],
  ] as const) {
    const nowIso = new Date().toISOString();
    const readCursors: Record<string, string> = {};
    const archivedIds = new Set<string>();
    const markReadCalls: Array<{
      sessionIds: readonly string[];
      options?: { principalId?: string; readAt?: string };
    }> = [];
    const warnLogs: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    let failMarkRead = false;
    let coordinatorSends = 0;

    const allSessionIds = [
      'sess-coord',
      's-read',
      's-unread',
      's-invalid-ts',
      's-prog',
      's-super',
      's-arch-ev',
      's-arch-cat',
      's-skip-dispatch',
      's-wb-resolve',
      's-wb-dismiss',
      's-wb-reply',
      's-wb-fail',
    ];

    const stubHost = {
      log(level: string, event: string, fields?: Record<string, unknown>) {
        if (level === 'warn') warnLogs.push({ event, fields });
      },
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
      registerAttentionProvider() {},
      getRequestPrincipal() {
        return { id: 'admin', role: 'admin' as const };
      },
      async authorizeResource() {
        return true;
      },
      async authorizeSession() {
        return true;
      },
      captureSubject() {
        return undefined;
      },
      async listSessions() {
        return {
          sessions: allSessionIds.map((id) => ({
            id,
            nativeId: id,
            agent: 'codex' as const,
            title: id,
            cwd: '/tmp',
            updatedAt: nowIso,
            activity: { state: 'idle' as const },
            archived: archivedIds.has(id),
          })),
        };
      },
      async listSessionsForRequest() {
        return this.listSessions();
      },
      async readSession(sessionId: string) {
        return {
          session: {
            id: sessionId,
            nativeId: sessionId,
            agent: 'codex' as const,
            title: sessionId,
            cwd: '/tmp',
            updatedAt: nowIso,
            activity: { state: 'idle' as const },
            archived: archivedIds.has(sessionId),
          },
          access: { mode: 'reply' as const },
          messages: [
            {
              id: `msg-${sessionId}`,
              role: 'assistant' as const,
              text: `Conclusion from ${sessionId}`,
            },
          ],
        };
      },
      async readSessionReadCursors(options?: {
        principalId?: string;
        sessionIds?: readonly string[];
      }) {
        const out: Record<string, string> = {};
        const wanted = options?.sessionIds ?? Object.keys(readCursors);
        for (const id of wanted) {
          if (Object.hasOwn(readCursors, id)) out[id] = readCursors[id]!;
        }
        return out;
      },
      async markSessionsRead(
        sessionIds: readonly string[],
        options?: { principalId?: string; readAt?: string },
      ) {
        markReadCalls.push({ sessionIds: [...sessionIds], options });
        if (failMarkRead) throw new Error('cursor store transient failure');
        const ts = options?.readAt ?? new Date().toISOString();
        for (const id of sessionIds) readCursors[id] = ts;
        return { ...readCursors };
      },
      async sendSystemMessage(sessionId: string, _text: string, requestId: string) {
        if (sessionId === 'sess-coord') coordinatorSends += 1;
        return { requestId, sessionId, status: 'delivered' as const, createdAt: nowIso };
      },
    };

    const service = new BriefingService(
      stubHost as unknown as ConstructorParameters<typeof BriefingService>[0],
      store,
      { digestTimeoutMs: 1000 },
    );
    t.after(() => {
      service.scheduler.stop();
      service.triageQueue.stop();
      service.collector.stop();
      service.digestRunner.close();
    });

    const coord = await store.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `sync-coord-${label}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 30,
      maxWaitSeconds: 60,
      maxBatchSize: 10,
    });
    const fakeReq = {};

    const seedQueued = async (sessionId: string, turnId: string, title: string) =>
      store.ingestInboxMessage(
        {
          ownerId: 'admin',
          coordinatorId: coord.id,
          dedupeKey: `sync:${label}:${sessionId}:${turnId}`,
          sessionId,
          sessionTitle: sessionId,
          turnId,
          source: 'lead_inbox',
          bucket: 'action_needed',
          priority: 'urgent',
          reason: 'session_reply',
          title,
          summary: title,
          rawText: title,
          triageStatus: 'queued',
        },
        {
          ownerId: 'admin',
          coordinatorId: coord.id,
          sessionId,
          turnId,
          availableAt: new Date().toISOString(),
          enqueuedAt: new Date().toISOString(),
        },
      );

    // 1. Read cursor reconciliation: old item resolved with session_read + skipped queue,
    // newer item arriving AFTER readAt remains open & queued, invalid timestamp is ignored
    const oldRead = await seedQueued('s-read', 't-old', 'Old message before read');
    const unreadItem = await seedQueued('s-unread', 't-u1', 'Unread message');
    const invalidTsItem = await seedQueued('s-invalid-ts', 't-inv', 'Invalid cursor ts');

    const readAtIso = new Date(Date.parse(oldRead.item.createdAt) + 50).toISOString();
    readCursors['s-read'] = readAtIso;
    readCursors['s-invalid-ts'] = 'not-a-valid-date';

    // Wait > 60ms so the newer message has createdAt strictly greater than readAtIso
    await new Promise((resolve) => setTimeout(resolve, 70));
    const newAfterRead = await seedQueued('s-read', 't-new', 'New message after read');
    assert.ok(
      Date.parse(newAfterRead.item.createdAt) > Date.parse(readAtIso),
      `[${label}] Expected newer item createdAt > readAtIso`,
    );

    const openAfterReadSync = await service.listItems(fakeReq, { statuses: ['open'] });
    const openIds = new Set(openAfterReadSync.map((i) => i.id));
    assert.equal(openIds.has(oldRead.item.id), false, `[${label}] Read item must be resolved`);
    assert.equal(
      openIds.has(newAfterRead.item.id),
      true,
      `[${label}] Item created after readAt must stay open`,
    );
    assert.equal(openIds.has(unreadItem.item.id), true, `[${label}] Unread item must stay open`);
    assert.equal(
      openIds.has(invalidTsItem.item.id),
      true,
      `[${label}] NaN cursor timestamp must not resolve item`,
    );

    const oldReadDb = (await store.getItem('admin', oldRead.item.id))!;
    assert.equal(oldReadDb.status, 'resolved');
    assert.equal(oldReadDb.resolvedBy, 'session_read');
    assert.equal(oldReadDb.resolvedAt, readAtIso);
    const qAfterRead = await store.listTriageQueue('admin', coord.id);
    assert.equal(qAfterRead.find((q) => q.itemId === oldRead.item.id)!.status, 'skipped');
    assert.equal(qAfterRead.find((q) => q.itemId === newAfterRead.item.id)!.status, 'queued');

    // 2. turn.started: same turnId must NOT self-resolve, newer turnId resolves older turns as session_progressed
    const progItem = await seedQueued('s-prog', 'turn-1', 'Waiting for input');
    await service.collector.handleNativeEvent({
      cursor: 101,
      type: 'turn.started',
      sessionId: 's-prog',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      turnId: 'turn-1',
      payload: { turnId: 'turn-1' },
    });
    assert.equal(
      (await store.getItem('admin', progItem.item.id))!.status,
      'open',
      `[${label}] Same turnId in turn.started must not resolve current turn`,
    );

    await service.collector.handleNativeEvent({
      cursor: 102,
      type: 'turn.started',
      sessionId: 's-prog',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      turnId: 'turn-2',
      payload: { turnId: 'turn-2' },
    });
    const progAfter = (await store.getItem('admin', progItem.item.id))!;
    assert.equal(progAfter.status, 'resolved');
    assert.equal(progAfter.resolvedBy, 'session_progressed');
    assert.equal(
      (await store.listTriageQueue('admin', coord.id)).find((q) => q.itemId === progItem.item.id)!
        .status,
      'skipped',
    );

    // 3. Newer turn.completed supersedes older open turns on the same session
    await service.collector.handleNativeEvent({
      cursor: 201,
      type: 'turn.completed',
      sessionId: 's-super',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: 'sup-1' },
    });
    const superItems1 = await store.listItems({
      ownerId: 'admin',
      sessionId: 's-super',
      statuses: ['open'],
    });
    assert.equal(superItems1.length, 1);
    const sup1Id = superItems1[0]!.id;

    await service.collector.handleNativeEvent({
      cursor: 202,
      type: 'turn.completed',
      sessionId: 's-super',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: 'sup-2' },
    });
    const sup1After = (await store.getItem('admin', sup1Id))!;
    assert.equal(sup1After.status, 'resolved');
    assert.equal(sup1After.resolvedBy, 'superseded_by_newer_turn');
    const superOpen2 = await store.listItems({
      ownerId: 'admin',
      sessionId: 's-super',
      statuses: ['open'],
    });
    assert.equal(superOpen2.length, 1);
    assert.equal(superOpen2[0]!.turnId, 'sup-2');
    const qSuper = await store.listTriageQueue('admin', coord.id);
    assert.equal(qSuper.find((q) => q.itemId === sup1Id)!.status, 'skipped');
    assert.equal(qSuper.find((q) => q.itemId === superOpen2[0]!.id)!.status, 'queued');

    // 4. Archived session auto-resolves via both session.updated event & catalog reconciliation
    const archEvItem = await seedQueued('s-arch-ev', 'a1', 'Before archive event');
    await service.collector.handleNativeEvent({
      cursor: 301,
      type: 'session.updated',
      sessionId: 's-arch-ev',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { archived: true },
    });
    assert.equal(
      (await store.getItem('admin', archEvItem.item.id))!.resolvedBy,
      'session_archived',
    );
    assert.equal(
      (await store.listTriageQueue('admin', coord.id)).find((q) => q.itemId === archEvItem.item.id)!
        .status,
      'skipped',
    );

    const archCatItem = await seedQueued('s-arch-cat', 'a2', 'Archived in catalog');
    archivedIds.add('s-arch-cat');
    await service.getStatus(fakeReq);
    assert.equal(
      (await store.getItem('admin', archCatItem.item.id))!.resolvedBy,
      'session_archived',
    );
    assert.equal(
      (await store.listTriageQueue('admin', coord.id)).find(
        (q) => q.itemId === archCatItem.item.id,
      )!.status,
      'skipped',
    );

    // 5. Pre-dispatch reconcile in triage-queue skips already-read sessions with 0 LLM sends
    // First clear other queued items on coord so only s-skip-dispatch is pending
    for (const sId of ['s-read', 's-unread', 's-invalid-ts', 's-super']) {
      await store.resolveItemsBySession('admin', sId, 'test_cleanup');
      await store.skipQueuedTriageBySession('admin', sId, new Date().toISOString());
    }
    const skipDispatch = await seedQueued('s-skip-dispatch', 'sd-1', 'Read inside debounce window');
    readCursors['s-skip-dispatch'] = new Date(
      Date.parse(skipDispatch.item.createdAt) + 5000,
    ).toISOString();
    coordinatorSends = 0;

    const flushOutcome = await service.triageQueue.flushNow('admin', coord.id);
    assert.equal(flushOutcome.ok, true);
    assert.equal(flushOutcome.started, false);
    assert.equal(
      coordinatorSends,
      0,
      `[${label}] Already-read item inside debounce window must produce 0 sends to coordinator`,
    );
    const skipDispatchDb = (await store.getItem('admin', skipDispatch.item.id))!;
    assert.equal(skipDispatchDb.status, 'resolved');
    assert.equal(skipDispatchDb.resolvedBy, 'session_read');
    assert.equal(
      (await store.listTriageQueue('admin', coord.id)).find(
        (q) => q.itemId === skipDispatch.item.id,
      )!.status,
      'skipped',
    );

    // 6. Bidirectional write-back: resolveItem, dismissItem, replyToItem call host.markSessionsRead
    markReadCalls.length = 0;
    const wbResolve = await seedQueued('s-wb-resolve', 'wb-1', 'Resolve write-back');
    const wbDismiss = await seedQueued('s-wb-dismiss', 'wb-2', 'Dismiss write-back');
    const wbReply = await seedQueued('s-wb-reply', 'wb-3', 'Reply write-back');
    const wbFail = await seedQueued('s-wb-fail', 'wb-4', 'Write-back error resilience');

    await service.resolveItem(fakeReq, wbResolve.item.id);
    await service.dismissItem(fakeReq, wbDismiss.item.id);
    await service.replyToItem(fakeReq, wbReply.item.id, 'Proceed with deploy');

    assert.deepEqual(
      markReadCalls.map((c) => [c.sessionIds, c.options?.principalId]),
      [
        [['s-wb-resolve'], 'admin'],
        [['s-wb-dismiss'], 'admin'],
        [['s-wb-reply'], 'admin'],
      ],
      `[${label}] resolve/dismiss/reply must write back to host.markSessionsRead`,
    );

    // Failure in host.markSessionsRead must only warn and must NOT roll back the inbox action
    failMarkRead = true;
    const warnCountBefore = warnLogs.length;
    const resolvedDespiteErr = await service.resolveItem(fakeReq, wbFail.item.id);
    assert.equal(resolvedDespiteErr.status, 'resolved');
    assert.ok(
      warnLogs
        .slice(warnCountBefore)
        .some((l) => l.event === 'pier.briefing.mark_sessions_read_failed'),
      `[${label}] Failed markSessionsRead must log a warning without swallowing silently`,
    );
  }
});

test('Track 95D R1 adversarial regressions (SQLite + PGlite): P1-1..P1-7 & P1-9', async (t) => {
  // P1-1: Generic token=/token:/JSON/"--token" secret blocking with zero false positives on natural language
  for (const leaky of [
    '把 token=abc12345secret 填到配置里',
    '请使用 token=abc12345secret，帮我配置',
    '请使用 token: my_secret_val_99。谢谢',
    '{"token":"tok_9f8e7d6c5b"}',
    '运行 cli --token secret_xyz_1234）然后保存',
    'password=MyStrongPass99，切勿外泄',
  ]) {
    assert.equal(
      detectBriefingSensitiveSecretText(leaky).matched,
      true,
      `P1-1: Must block plaintext credential in "${leaky}"`,
    );
    const req = {
      capability: 'briefing.inbox',
      pluginId: 'briefing',
      skillHint: 'pier-briefing',
      targetScope: 'hub-local' as const,
      stateSummary: '当前状态正常',
      intent: leaky,
      delivery: 'draft' as const,
    };
    assert.equal(
      detectBriefingSensitiveSecret(req, formatCoordinatorAssistPrompt(req, { locale: 'zh' }))
        .matched,
      true,
      `P1-1: Must block credential in request/prompt for "${leaky}"`,
    );
  }
  for (const benign of [
    '只收 AI Pier 高优消息，注意节省 token 预算',
    '请把回复限制在 max tokens: 4096 以内',
    '使用环境变量 token=${PIER_API_TOKEN} 即可',
    '示例配置 token=placeholder',
  ]) {
    assert.equal(
      detectBriefingSensitiveSecretText(benign).matched,
      false,
      `P1-1: Must NOT false-positive on natural language "${benign}"`,
    );
  }

  const sqliteDir = await mkdtemp(join(tmpdir(), 'pier-briefing-r1-sqlite-'));
  t.after(() => rm(sqliteDir, { recursive: true, force: true }));
  const sqliteStore = new SqliteBriefingStore(sqliteDir);
  t.after(() => sqliteStore.close());

  const pg = new PGlite();
  t.after(() => pg.close());
  const pgCtx = createPgliteDbContext(pg, 'pier_briefing_r1_95d');
  const pgStore = new PostgresBriefingStore(pgCtx);
  await pgStore.init();
  t.after(() => pgStore.close());

  for (const [label, store] of [
    ['sqlite', sqliteStore],
    ['pglite', pgStore],
  ] as const) {
    const nowIso = new Date().toISOString();
    const readCursors: Record<string, string> = {};
    const markReadCalls: Array<readonly string[]> = [];
    let coordinatorSends = 0;
    let cursorReadHook: (() => Promise<void>) | null = null;
    let listSessionsHook: (() => Promise<void>) | null = null;

    const stubHost = {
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
      registerAttentionProvider() {},
      getRequestPrincipal() {
        return { id: 'admin', role: 'admin' as const };
      },
      async authorizeResource() {
        return true;
      },
      async authorizeSession() {
        return true;
      },
      captureSubject() {
        return undefined;
      },
      async listSessions() {
        if (listSessionsHook) {
          const fn = listSessionsHook;
          listSessionsHook = null;
          await fn();
        }
        return { sessions: [] };
      },
      async listSessionsForRequest() {
        return { sessions: [] };
      },
      async readSession(sessionId: string) {
        return {
          session: {
            id: sessionId,
            nativeId: sessionId,
            agent: 'codex' as const,
            title: sessionId,
            cwd: '/tmp',
            updatedAt: nowIso,
            activity: { state: 'idle' as const },
            archived: false,
          },
          access: { mode: 'reply' as const },
          messages: [{ id: 'm1', role: 'assistant' as const, text: `Reply from ${sessionId}` }],
        };
      },
      async readSessionReadCursors(options?: {
        principalId?: string;
        sessionIds?: readonly string[];
      }) {
        if (cursorReadHook) {
          const fn = cursorReadHook;
          cursorReadHook = null;
          await fn();
        }
        const out: Record<string, string> = {};
        for (const id of options?.sessionIds ?? Object.keys(readCursors)) {
          if (Object.hasOwn(readCursors, id)) out[id] = readCursors[id]!;
        }
        return out;
      },
      async markSessionsRead(sessionIds: readonly string[]) {
        markReadCalls.push([...sessionIds]);
        const ts = new Date().toISOString();
        for (const id of sessionIds) readCursors[id] = ts;
        return { ...readCursors };
      },
      async sendSystemMessage(sessionId: string, _text: string, requestId: string) {
        if (sessionId === 'sess-coord') coordinatorSends += 1;
        return { requestId, sessionId, status: 'delivered' as const, createdAt: nowIso };
      },
    };

    const service = new BriefingService(
      stubHost as unknown as ConstructorParameters<typeof BriefingService>[0],
      store,
      { digestTimeoutMs: 1000 },
    );
    t.after(() => {
      service.scheduler.stop();
      service.triageQueue.stop();
      service.collector.stop();
      service.digestRunner.close();
    });

    const coord = await store.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `r1-coord-${label}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      allowAutoReply: true,
      debounceSeconds: 30,
      maxBatchSize: 10,
    });
    const fakeReq = {};

    // P1-2: Old event replay (cursor=21 after cursor=22) & blank turn.started.turnId must NOT clear newer open item
    await service.collector.handleNativeEvent({
      cursor: 21,
      type: 'turn.completed',
      sessionId: 's-replay',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: 'turn-A' },
    });
    await service.collector.handleNativeEvent({
      cursor: 22,
      type: 'turn.failed',
      sessionId: 's-replay',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: 'turn-B', message: 'Boom' },
    });
    // Replay older event A (cursor=21) AND an unseen older event A0 (cursor=20)
    await service.collector.handleNativeEvent({
      cursor: 21,
      type: 'turn.completed',
      sessionId: 's-replay',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: 'turn-A' },
    });
    await service.collector.handleNativeEvent({
      cursor: 20,
      type: 'turn.completed',
      sessionId: 's-replay',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: 'turn-A0' },
    });
    // Blank turn.started & stale cursor turn.started must NOT clear turn-B
    await service.collector.handleNativeEvent({
      cursor: 23,
      type: 'turn.started',
      sessionId: 's-replay',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: '   ' },
    });
    await service.collector.handleNativeEvent({
      cursor: 19,
      type: 'turn.started',
      sessionId: 's-replay',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: 'turn-stale' },
    });
    const openReplay = await store.listItems({
      ownerId: 'admin',
      sessionId: 's-replay',
      statuses: ['open'],
    });
    assert.equal(openReplay.length, 1, `[${label}] P1-2: turn-B must stay open after replays`);
    assert.equal(openReplay[0]!.turnId, 'turn-B');

    // P1-3: Timezone-offset read cursors (+02:00 earlier than UTC, -02:00 later than UTC)
    const tzEarlierItem = await store.ingestInboxMessage({
      ownerId: 'admin',
      coordinatorId: coord.id,
      dedupeKey: `r1:tz-keep:${label}`,
      sessionId: 's-tz-keep',
      sessionTitle: 'TZ Keep',
      turnId: 'tz1',
      source: 'lead_inbox',
      bucket: 'action_needed',
      priority: 'urgent',
      reason: 'session_reply',
      title: 'TZ Keep',
      summary: 'TZ Keep',
      triageStatus: 'triaged',
    });
    const tzResolveItem = await store.ingestInboxMessage({
      ownerId: 'admin',
      coordinatorId: coord.id,
      dedupeKey: `r1:tz-close:${label}`,
      sessionId: 's-tz-close',
      sessionTitle: 'TZ Close',
      turnId: 'tz2',
      source: 'lead_inbox',
      bucket: 'action_needed',
      priority: 'urgent',
      reason: 'session_reply',
      title: 'TZ Close',
      summary: 'TZ Close',
      triageStatus: 'triaged',
    });
    // Format a timestamp 30m EARLIER in UTC but +02:00 wall-clock (lexicographically LARGER than createdAt!)
    const earlierUtcMs = Date.parse(tzEarlierItem.item.createdAt) - 30 * 60_000;
    const plus2 = new Date(earlierUtcMs + 2 * 3600_000).toISOString().replace('Z', '+02:00');
    assert.ok(plus2 > tzEarlierItem.item.createdAt);
    assert.ok(Date.parse(plus2) < Date.parse(tzEarlierItem.item.createdAt));
    readCursors['s-tz-keep'] = plus2;

    // Format a timestamp 30m LATER in UTC but -02:00 wall-clock (lexicographically SMALLER than createdAt!)
    const laterUtcMs = Date.parse(tzResolveItem.item.createdAt) + 30 * 60_000;
    const minus2 = new Date(laterUtcMs - 2 * 3600_000).toISOString().replace('Z', '-02:00');
    assert.ok(minus2 < tzResolveItem.item.createdAt);
    assert.ok(Date.parse(minus2) > Date.parse(tzResolveItem.item.createdAt));
    readCursors['s-tz-close'] = minus2;

    await service.reconcileInboxState('admin');
    assert.equal(
      (await store.getItem('admin', tzEarlierItem.item.id))!.status,
      'open',
      `[${label}] P1-3: +02:00 cursor earlier in UTC must NOT close item`,
    );
    assert.equal(
      (await store.getItem('admin', tzResolveItem.item.id))!.status,
      'resolved',
      `[${label}] P1-3: -02:00 cursor later in UTC MUST close item`,
    );

    // P1-4: Pre-dispatch reconcile must NOT reuse a stale in-flight reconcile started before user read
    await store.resolveItemsBySession('admin', 's-replay', 'cleanup');
    await store.skipQueuedTriageBySession('admin', 's-replay', new Date().toISOString());
    const freshItem = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord.id,
        dedupeKey: `r1:fresh:${label}`,
        sessionId: 's-fresh-race',
        sessionTitle: 'Fresh Race',
        turnId: 'fr1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Fresh Race',
        summary: 'Fresh Race',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord.id,
        sessionId: 's-fresh-race',
        turnId: 'fr1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );
    let releaseFirstReconcile!: () => void;
    const firstEntered = new Promise<void>((r) => {
      cursorReadHook = async () => {
        r();
        await new Promise<void>((res) => {
          releaseFirstReconcile = res;
        });
      };
    });
    const staleReconcilePromise = service.reconcileInboxState('admin');
    await firstEntered;
    // User reads the session while the older reconcile is still suspended with empty cursor snapshot
    readCursors['s-fresh-race'] = new Date(
      Date.parse(freshItem.item.createdAt) + 5_000,
    ).toISOString();
    coordinatorSends = 0;
    const flushPromise = service.triageQueue.flushNow('admin', coord.id);
    releaseFirstReconcile();
    await staleReconcilePromise;
    const flushRes = await flushPromise;
    assert.equal(flushRes.ok, true);
    assert.equal(
      coordinatorSends,
      0,
      `[${label}] P1-4: Pre-dispatch reconcile must run fresh check and invoke 0 LLM sends`,
    );
    assert.equal((await store.getItem('admin', freshItem.item.id))!.resolvedBy, 'session_read');

    // P1-5: Terminal items reject late triage callbacks (0 overwrite, 0 audit) & late failure requeues (0 requeue)
    const termItem = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord.id,
        dedupeKey: `r1:term:${label}`,
        sessionId: 's-term',
        sessionTitle: 'Terminal Lock',
        turnId: 'tm-1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Terminal Lock',
        summary: 'Terminal Lock',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord.id,
        sessionId: 's-term',
        turnId: 'tm-1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );
    const claimedTerm = await store.claimTriageBatch(
      'admin',
      coord.id,
      `batch-term-${label}`,
      `req-term-${label}`,
      5,
      new Date().toISOString(),
      { ignoreAvailableAt: true },
    );
    assert.equal(claimedTerm.length, 1);
    // While batch is processing, turn.started resolves the item and skips the processing queue row
    await service.collector.handleNativeEvent({
      cursor: 500,
      type: 'turn.started',
      sessionId: 's-term',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: 'tm-2' },
    });
    const auditsBefore = (await store.listAudits('admin', coord.id)).length;
    const lateApply = await service.applyTriageDecisions(fakeReq, {
      batchId: `batch-term-${label}`,
      coordinatorId: coord.id,
      decisions: [
        { messageId: termItem.item.id, bucket: 'auto_handled', reason: 'Late auto reply' },
      ],
      autoHandled: [{ sessionId: 's-term', action: 'late_reply', summary: 'Should not record' }],
    });
    assert.equal(
      lateApply.appliedCount,
      0,
      `[${label}] P1-5: Late callback appliedCount must be 0`,
    );
    assert.equal(lateApply.autoHandledCount, 0);
    assert.deepEqual(lateApply.skippedIds, [termItem.item.id]);
    assert.equal((await store.listAudits('admin', coord.id)).length, auditsBefore);
    assert.equal(
      (await store.getItem('admin', termItem.item.id))!.resolvedBy,
      'session_progressed',
    );
    // Late failure path must NOT requeue or fail the already-skipped queue row
    const lateFail = await store.requeueOrFailTriageBatch(
      'admin',
      coord.id,
      claimedTerm.map((e) => e.id),
      'timeout',
      3,
      new Date().toISOString(),
      new Date().toISOString(),
    );
    assert.deepEqual(lateFail, { requeued: [], failed: [] });
    const termQ = (await store.listTriageQueue('admin', coord.id)).find(
      (q) => q.itemId === termItem.item.id,
    )!;
    assert.equal(termQ.status, 'skipped');

    // P1-6: Reopening a resolved item persists active_since so immediate refresh does NOT re-close it
    const reopenItem = await store.ingestInboxMessage({
      ownerId: 'admin',
      coordinatorId: coord.id,
      dedupeKey: `r1:reopen:${label}`,
      sessionId: 's-reopen',
      sessionTitle: 'Reopen Session',
      turnId: 'ro-1',
      source: 'lead_inbox',
      bucket: 'action_needed',
      priority: 'urgent',
      reason: 'session_reply',
      title: 'Reopen me',
      summary: 'Reopen me',
      triageStatus: 'triaged',
    });
    await service.resolveItem(fakeReq, reopenItem.item.id);
    assert.ok(readCursors['s-reopen'], `[${label}] P1-6: resolveItem must persist read cursor`);
    const reopened = await service.updateItemBucket(fakeReq, reopenItem.item.id, 'action_needed');
    assert.equal(reopened.status, 'open');
    assert.ok(reopened.activeSince, `[${label}] P1-6: reopening must persist activeSince`);
    await service.getStatus(fakeReq);
    assert.equal(
      (await store.getItem('admin', reopenItem.item.id))!.status,
      'open',
      `[${label}] P1-6: Reopened item must survive subsequent getStatus reconciliation`,
    );
    // Once a strictly newer read cursor arrives, the reopened item closes normally
    readCursors['s-reopen'] = new Date(Date.parse(reopened.activeSince!) + 2_000).toISOString();
    await service.reconcileInboxState('admin');
    assert.equal((await store.getItem('admin', reopenItem.item.id))!.resolvedBy, 'session_read');

    // P1-7: markReviewDone writes back markSessionsRead for sessions with no remaining open items
    markReadCalls.length = 0;
    await store.ingestInboxMessage({
      ownerId: 'admin',
      coordinatorId: coord.id,
      dedupeKey: `r1:rev-only:${label}`,
      sessionId: 's-rev-only',
      sessionTitle: 'Review Only',
      turnId: 'rv1',
      source: 'lead_inbox',
      bucket: 'review',
      priority: 'review',
      reason: 'session_reply',
      title: 'Review Only',
      summary: 'Review Only',
      triageStatus: 'triaged',
    });
    await store.ingestInboxMessage({
      ownerId: 'admin',
      coordinatorId: coord.id,
      dedupeKey: `r1:rev-mixed-r:${label}`,
      sessionId: 's-rev-mixed',
      sessionTitle: 'Review Mixed',
      turnId: 'rvm1',
      source: 'lead_inbox',
      bucket: 'review',
      priority: 'review',
      reason: 'session_reply',
      title: 'Mixed Review',
      summary: 'Mixed Review',
      triageStatus: 'triaged',
    });
    await store.ingestInboxMessage({
      ownerId: 'admin',
      coordinatorId: coord.id,
      dedupeKey: `r1:rev-mixed-a:${label}`,
      sessionId: 's-rev-mixed',
      sessionTitle: 'Review Mixed',
      turnId: 'rvm2',
      source: 'lead_inbox',
      bucket: 'action_needed',
      priority: 'urgent',
      reason: 'session_reply',
      title: 'Mixed Action',
      summary: 'Mixed Action',
      triageStatus: 'triaged',
    });
    const reviewRes = await service.markReviewDone(fakeReq, coord.id);
    assert.equal(reviewRes.updated, 2);
    const writtenSessions = markReadCalls.flat();
    assert.equal(
      writtenSessions.includes('s-rev-only'),
      true,
      `[${label}] P1-7: Fully cleared review session must write back markSessionsRead`,
    );
    assert.equal(
      writtenSessions.includes('s-rev-mixed'),
      false,
      `[${label}] P1-7: Session still having open action_needed must NOT be marked fully read`,
    );

    // P1-9: >2,000 active items — tail item beyond old 2,000-row cap must still reconcile cleanly
    for (let i = 0; i < 2050; i += 1) {
      await store.upsertItem({
        ownerId: 'admin',
        coordinatorId: coord.id,
        dedupeKey: `r1:bulk:${label}:${i}`,
        sessionId: i === 2049 ? 's-tail-2050' : `s-bulk-${i % 25}`,
        sessionTitle: `Bulk ${i}`,
        turnId: `b-${i}`,
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: `Bulk ${i}`,
        summary: `Bulk ${i}`,
        triageStatus: 'triaged',
      });
    }
    const tailItems = await store.listItems({
      ownerId: 'admin',
      sessionId: 's-tail-2050',
      statuses: ['open'],
    });
    assert.equal(tailItems.length, 1);
    readCursors['s-tail-2050'] = new Date(
      Date.parse(tailItems[0]!.createdAt) + 5_000,
    ).toISOString();
    await service.reconcileInboxState('admin');
    assert.equal(
      (await store.getItem('admin', tailItems[0]!.id))!.resolvedBy,
      'session_read',
      `[${label}] P1-9: Tail item beyond 2,000 active rows must be reconciled`,
    );

    // R2 P1-2: Persistent session watermark blocks late turn.failed(cursor=29) arriving after turn.started(cursor=30)
    await service.collector.handleNativeEvent({
      cursor: 30,
      type: 'turn.started',
      sessionId: 's-wm-cursor',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: 'wm-new' },
    });
    await service.collector.handleNativeEvent({
      cursor: 29,
      type: 'turn.failed',
      sessionId: 's-wm-cursor',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: 'wm-old', message: 'Late stale failure' },
    });
    assert.equal(
      (await store.listItems({ ownerId: 'admin', sessionId: 's-wm-cursor', statuses: ['open'] }))
        .length,
      0,
      `[${label}] R2 P1-2: Late turn.failed(cursor=29) after turn.started(cursor=30) must NOT reopen/insert`,
    );
    await service.collector.handleNativeEvent({
      cursor: 31,
      type: 'turn.completed',
      sessionId: 's-wm-cursor',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: 'wm-new' },
    });
    const wmOpenAfter31 = await store.listItems({
      ownerId: 'admin',
      sessionId: 's-wm-cursor',
      statuses: ['open'],
    });
    assert.equal(wmOpenAfter31.length, 1);
    assert.equal(wmOpenAfter31[0]!.turnId, 'wm-new');

    // Also verify timestamp watermark when cursor is absent (0)
    const futureObsIso = new Date(Date.now() + 60_000).toISOString();
    const pastObsIso = new Date(Date.now() - 60_000).toISOString();
    await service.collector.handleNativeEvent({
      cursor: 0,
      type: 'turn.started',
      sessionId: 's-wm-ts',
      agent: 'codex',
      source: 'native',
      observedAt: futureObsIso,
      payload: { turnId: 'wm-ts-new' },
    });
    await service.collector.handleNativeEvent({
      cursor: 0,
      type: 'turn.failed',
      sessionId: 's-wm-ts',
      agent: 'codex',
      source: 'native',
      observedAt: pastObsIso,
      payload: { turnId: 'wm-ts-old', message: 'Stale no-cursor failure' },
    });
    assert.equal(
      (await store.listItems({ ownerId: 'admin', sessionId: 's-wm-ts', statuses: ['open'] }))
        .length,
      0,
      `[${label}] R2 P1-2: Late no-cursor event older than watermark last_event_at must be skipped`,
    );

    // R2 P1-5: Mixed batch (A already terminal, B still active) must NOT credit A's autoHandled audit
    await store.skipQueuedTriageBySession('admin', 's-wm-cursor', new Date().toISOString());
    const mixA = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord.id,
        dedupeKey: `r2:mix-a:${label}`,
        sessionId: 's-mix-a',
        sessionTitle: 'Mix A',
        turnId: 'ma-1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Mix A',
        summary: 'Mix A',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord.id,
        sessionId: 's-mix-a',
        turnId: 'ma-1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );
    const mixB = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord.id,
        dedupeKey: `r2:mix-b:${label}`,
        sessionId: 's-mix-b',
        sessionTitle: 'Mix B',
        turnId: 'mb-1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Mix B',
        summary: 'Mix B',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord.id,
        sessionId: 's-mix-b',
        turnId: 'mb-1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );
    const mixBatchId = `batch-mix-${label}`;
    const claimedMix = await store.claimTriageBatch(
      'admin',
      coord.id,
      mixBatchId,
      `req-mix-${label}`,
      10,
      new Date().toISOString(),
      { ignoreAvailableAt: true },
    );
    assert.equal(claimedMix.length, 2);
    // A progresses to a new turn while batch is in-flight; B remains open & processing
    await service.collector.handleNativeEvent({
      cursor: 600,
      type: 'turn.started',
      sessionId: 's-mix-a',
      agent: 'codex',
      source: 'native',
      observedAt: nowIso,
      payload: { turnId: 'ma-2' },
    });
    const mixAuditsBefore = (await store.listAudits('admin', coord.id)).length;
    const mixApply = await service.applyTriageDecisions(fakeReq, {
      batchId: mixBatchId,
      coordinatorId: coord.id,
      decisions: [
        { messageId: mixA.item.id, bucket: 'auto_handled', reason: 'Stale A auto' },
        { messageId: mixB.item.id, bucket: 'review', reason: 'Valid B review' },
      ],
      autoHandled: [
        {
          messageId: mixA.item.id,
          sessionId: 's-mix-a',
          action: 'late_mix_a_msg',
          summary: 'Must not credit A by messageId',
        },
        {
          sessionId: 's-mix-a',
          action: 'late_mix_a_sess',
          summary: 'Must not credit A by sessionId',
        },
      ],
    });
    assert.equal(mixApply.appliedCount, 1, `[${label}] R2 P1-5: Only active B should apply`);
    assert.equal(
      mixApply.autoHandledCount,
      0,
      `[${label}] R2 P1-5: Settled A must yield autoHandledCount=0 in mixed batch`,
    );
    assert.deepEqual(mixApply.skippedIds, [mixA.item.id]);
    assert.equal(
      (await store.listAudits('admin', coord.id)).length,
      mixAuditsBefore,
      `[${label}] R2 P1-5: Settled A must add 0 audit records in mixed batch`,
    );
    assert.equal((await store.getItem('admin', mixA.item.id))!.resolvedBy, 'session_progressed');
    assert.equal((await store.getItem('admin', mixB.item.id))!.bucket, 'review');

    // R2 P1-6: Stale concurrent reconcile snapshot must carry active_since optimistic version guard
    const optItem = await store.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord.id,
        dedupeKey: `r2:opt-lock:${label}`,
        sessionId: 's-opt-lock',
        sessionTitle: 'Optimistic Lock',
        turnId: 'ol-1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Optimistic Lock',
        summary: 'Optimistic Lock',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord.id,
        sessionId: 's-opt-lock',
        turnId: 'ol-1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );
    // Mark s-opt-lock read so the frozen reconcile snapshot plans to resolve optItem
    readCursors['s-opt-lock'] = new Date(Date.parse(optItem.item.createdAt) + 5_000).toISOString();
    let releaseFrozenReconcile!: () => void;
    const frozenEntered = new Promise<void>((resolve) => {
      listSessionsHook = async () => {
        resolve();
        await new Promise<void>((r) => {
          releaseFrozenReconcile = r;
        });
      };
    });
    const frozenReconcile = service.reconcileInboxState('admin');
    await frozenEntered;
    // While stale snapshot is paused, user resolves then manually reopens optItem (updating active_since)
    // and re-queues triage
    await service.resolveItem(fakeReq, optItem.item.id);
    await service.updateItemBucket(fakeReq, optItem.item.id, 'action_needed');
    await store.retryTriageItem('admin', optItem.item.id, coord.id, new Date().toISOString());

    // Release stale reconcile snapshot -> optimistic COALESCE(active_since, created_at) guard rejects stale write!
    releaseFrozenReconcile();
    await frozenReconcile;

    const optAfter = (await store.getItem('admin', optItem.item.id))!;
    assert.equal(
      optAfter.status,
      'open',
      `[${label}] R2 P1-6: Stale reconcile snapshot must NOT overwrite newly reopened item`,
    );
    const optQueueAfter = (await store.listTriageQueue('admin', coord.id)).find(
      (q) => q.itemId === optItem.item.id,
    )!;
    assert.equal(
      optQueueAfter.status,
      'queued',
      `[${label}] R2 P1-6: Stale reconcile snapshot must NOT skip queue row of un-updated reopened item`,
    );
  }
});

test('Track 95D P0 cold-start & shutdown hardening (SQLite + PGlite): hanging listSessions() never blocks start(), settles read cursors after timeout with warn log, and immediate close() drains in <200ms with 0 DB errors', async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  for (const driver of ['sqlite', 'pglite'] as const) {
    const createFreshStore = async (suffix: string) => {
      if (driver === 'sqlite') {
        const dir = await mkdtemp(join(tmpdir(), `pier-briefing-p0-${suffix}-`));
        t.after(() => rm(dir, { recursive: true, force: true }));
        return new SqliteBriefingStore(dir);
      }
      const pg = new PGlite();
      t.after(() => pg.close());
      const pgStore = new PostgresBriefingStore(
        createPgliteDbContext(pg, `pier_briefing_p0_${suffix}`),
      );
      await pgStore.init();
      return pgStore;
    };

    // Scenario A: host.listSessions() hangs for 15s -> start() returns <500ms, timeout logs warn,
    // read cursors still settle read items, and triageQueue.start() still schedules remaining unread items.
    const storeA = await createFreshStore('hang');
    const nowIso = new Date().toISOString();
    const coordA = await storeA.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `p0-coord-a-${driver}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 60,
      maxWaitSeconds: 120,
      maxBatchSize: 10,
    });
    const readItem = await storeA.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coordA.id,
        dedupeKey: `p0:read:${driver}`,
        sessionId: 's-hang-read',
        sessionTitle: 'Hang Read',
        turnId: 'hr-1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Already read before boot',
        summary: 'Already read before boot',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coordA.id,
        sessionId: 's-hang-read',
        turnId: 'hr-1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );
    const unreadItem = await storeA.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coordA.id,
        dedupeKey: `p0:unread:${driver}`,
        sessionId: 's-hang-unread',
        sessionTitle: 'Hang Unread',
        turnId: 'hu-1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Still unread',
        summary: 'Still unread',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coordA.id,
        sessionId: 's-hang-unread',
        turnId: 'hu-1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );

    const readCursorIso = new Date(Date.parse(readItem.item.createdAt) + 5_000).toISOString();
    const warnLogsA: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const hangTimers: Array<ReturnType<typeof setTimeout>> = [];
    t.after(() => {
      for (const h of hangTimers) clearTimeout(h);
    });

    const hostA = {
      log(level: string, event: string, fields?: Record<string, unknown>) {
        if (level === 'warn') warnLogsA.push({ event, fields });
      },
      notifyWorkspaceChange() {},
      onEvent: () => () => {},
      onHumanSend: () => () => {},
      onHumanSendLifecycle: () => () => {},
      registerAttentionProvider() {},
      getRequestPrincipal: () => ({ id: 'admin', role: 'admin' as const }),
      authorizeResource: async () => true,
      authorizeSession: async () => true,
      captureSubject: () => undefined,
      listSessions() {
        return new Promise<{ sessions: never[] }>((resolve) => {
          const timer = setTimeout(() => resolve({ sessions: [] }), 15_000);
          timer.unref?.();
          hangTimers.push(timer);
        });
      },
      listSessionsForRequest() {
        return this.listSessions();
      },
      async readSessionReadCursors(options?: { sessionIds?: readonly string[] }) {
        const out: Record<string, string> = {};
        if (!options?.sessionIds || options.sessionIds.includes('s-hang-read')) {
          out['s-hang-read'] = readCursorIso;
        }
        return out;
      },
    };

    const serviceA = new BriefingService(
      hostA as unknown as ConstructorParameters<typeof BriefingService>[0],
      storeA,
      { listSessionsTimeoutMs: 60 },
    );

    const startBeginA = performance.now();
    await serviceA.start();
    const startElapsedA = performance.now() - startBeginA;
    assert.ok(
      startElapsedA < 500,
      `[${driver}] service.start() must return < 500ms even when listSessions() hangs (got ${startElapsedA.toFixed(1)}ms)`,
    );

    await serviceA.stateSync.drain();
    const readAfterA = (await storeA.getItem('admin', readItem.item.id))!;
    assert.equal(readAfterA.status, 'resolved');
    assert.equal(readAfterA.resolvedBy, 'session_read');
    const unreadAfterA = (await storeA.getItem('admin', unreadItem.item.id))!;
    assert.equal(unreadAfterA.status, 'open');
    assert.ok(
      warnLogsA.some((l) => l.event === 'pier.briefing.reconcile_list_sessions_timeout'),
      `[${driver}] Timed-out listSessions() must log pier.briefing.reconcile_list_sessions_timeout`,
    );
    assert.ok(
      serviceA.triageQueue.activeTimerCount() >= 1,
      `[${driver}] triageQueue.start() must still run and schedule unread items after listSessions timeout`,
    );
    await serviceA.close();

    // Scenario B: immediate close() right after start() while listSessions() is hanging -> wakes closeWaiters in <200ms,
    // 0 "database is not open" errors, 0 unhandled rejections, and post-close attentionProvider returns [].
    const storeB = await createFreshStore('close');
    const coordB = await storeB.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `p0-coord-b-${driver}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 60,
      maxBatchSize: 10,
    });
    await storeB.ingestInboxMessage({
      ownerId: 'admin',
      coordinatorId: coordB.id,
      dedupeKey: `p0:close:${driver}`,
      sessionId: 's-close-hang',
      sessionTitle: 'Close Hang',
      turnId: 'ch-1',
      source: 'lead_inbox',
      bucket: 'action_needed',
      priority: 'urgent',
      reason: 'session_reply',
      title: 'Pending during shutdown',
      summary: 'Pending during shutdown',
      triageStatus: 'triaged',
    });

    const allLogsB: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = [];
    let rejectHangingList!: (err: Error) => void;
    let listEnteredResolve!: () => void;
    const listEntered = new Promise<void>((resolve) => {
      listEnteredResolve = resolve;
    });
    let attentionProvider:
      | ((ctx: { principal?: { id: string; role: string } }) => Promise<unknown[]>)
      | undefined;

    const hostB = {
      log(level: string, event: string, fields?: Record<string, unknown>) {
        allLogsB.push({ level, event, fields });
      },
      notifyWorkspaceChange() {},
      onEvent: () => () => {},
      onHumanSend: () => () => {},
      onHumanSendLifecycle: () => () => {},
      registerAttentionProvider(
        fn: (ctx: { principal?: { id: string; role: string } }) => Promise<unknown[]>,
      ) {
        attentionProvider = fn;
      },
      getRequestPrincipal: () => ({ id: 'admin', role: 'admin' as const }),
      authorizeResource: async () => true,
      authorizeSession: async () => true,
      captureSubject: () => undefined,
      listSessions() {
        listEnteredResolve();
        return new Promise<{ sessions: never[] }>((_resolve, reject) => {
          rejectHangingList = reject;
        });
      },
      listSessionsForRequest() {
        return this.listSessions();
      },
      async readSessionReadCursors() {
        return {};
      },
    };

    const serviceB = new BriefingService(
      hostB as unknown as ConstructorParameters<typeof BriefingService>[0],
      storeB,
      { listSessionsTimeoutMs: 10_000 },
    );

    const startBeginB = performance.now();
    await serviceB.start();
    assert.ok(performance.now() - startBeginB < 500);
    await listEntered;

    const closeBeginB = performance.now();
    await serviceB.close();
    const closeElapsedB = performance.now() - closeBeginB;
    assert.ok(
      closeElapsedB < 200,
      `[${driver}] service.close() must wake closeWaiters and drain in < 200ms (got ${closeElapsedB.toFixed(1)}ms)`,
    );

    // Late rejection of hanging listSessions() + post-close attentionProvider call must never hit closed DB
    rejectHangingList(new Error('broker shutdown'));
    if (attentionProvider) {
      assert.deepEqual(await attentionProvider({ principal: { id: 'admin', role: 'admin' } }), []);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    const dbClosedErrors = allLogsB.filter((entry) =>
      JSON.stringify(entry.fields ?? {})
        .toLowerCase()
        .includes('database is not open'),
    );
    assert.deepEqual(
      dbClosedErrors,
      [],
      `[${driver}] Zero "database is not open" errors allowed during/after immediate close()`,
    );
  }

  assert.deepEqual(unhandled, [], 'Zero unhandledRejection allowed during hang/close scenarios');
});

test('Track 95D R4 shutdown race hardening (SQLite + PGlite): close() during suspended getTriageQueueCounts() registers 0 timers, and close() during suspended flushNow() reconcileBeforeDispatch() drains cleanly with 0 closed-store errors', async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  for (const driver of ['sqlite', 'pglite'] as const) {
    const createFreshStore = async (suffix: string) => {
      if (driver === 'sqlite') {
        const dir = await mkdtemp(join(tmpdir(), `pier-briefing-r4-${suffix}-`));
        t.after(() => rm(dir, { recursive: true, force: true }));
        return new SqliteBriefingStore(dir);
      }
      const pg = new PGlite();
      t.after(() => pg.close());
      const pgStore = new PostgresBriefingStore(
        createPgliteDbContext(pg, `pier_briefing_r4_${suffix}`),
      );
      await pgStore.init();
      return pgStore;
    };

    const makeHost = (
      logs: Array<{ level: string; event: string; fields?: Record<string, unknown> }>,
    ) => ({
      log(level: string, event: string, fields?: Record<string, unknown>) {
        logs.push({ level, event, fields });
      },
      notifyWorkspaceChange() {},
      onEvent: () => () => {},
      onHumanSend: () => () => {},
      onHumanSendLifecycle: () => () => {},
      registerAttentionProvider() {},
      getRequestPrincipal: () => ({ id: 'admin', role: 'admin' as const }),
      authorizeResource: async () => true,
      authorizeSession: async () => true,
      captureSubject: () => undefined,
      async listSessions() {
        return { sessions: [] };
      },
      async listSessionsForRequest() {
        return { sessions: [] };
      },
      async readSessionReadCursors() {
        return {};
      },
    });

    const nowIso = new Date().toISOString();

    // Case 1 (P1-1): suspend getTriageQueueCounts() during cold-start scheduleCoordinator(),
    // call service.close(), then release -> activeTimerCount() MUST remain 0.
    const store1 = await createFreshStore('counts');
    const coord1 = await store1.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `r4-coord-counts-${driver}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 60,
      maxWaitSeconds: 120,
      maxBatchSize: 10,
    });
    await store1.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord1.id,
        dedupeKey: `r4:counts:${driver}`,
        sessionId: 's-r4-counts',
        sessionTitle: 'R4 Counts',
        turnId: 'r4-c1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Pending item',
        summary: 'Pending item',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord1.id,
        sessionId: 's-r4-counts',
        turnId: 'r4-c1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );

    let enteredCountsResolve!: () => void;
    const enteredCounts = new Promise<void>((resolve) => {
      enteredCountsResolve = resolve;
    });
    let releaseCounts!: () => void;
    const countsGate = new Promise<void>((resolve) => {
      releaseCounts = resolve;
    });
    const origGetCounts = store1.getTriageQueueCounts.bind(store1);
    let interceptedCounts = false;
    store1.getTriageQueueCounts = (async (ownerId: string, coordinatorId: string) => {
      const counts = await origGetCounts(ownerId, coordinatorId);
      if (!interceptedCounts) {
        interceptedCounts = true;
        enteredCountsResolve();
        await countsGate;
      }
      return counts;
    }) as typeof store1.getTriageQueueCounts;

    const logs1: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = [];
    const service1 = new BriefingService(
      makeHost(logs1) as unknown as ConstructorParameters<typeof BriefingService>[0],
      store1,
    );
    await service1.start();
    await enteredCounts;

    const closePromise1 = service1.close();
    releaseCounts();
    await closePromise1;

    assert.equal(
      service1.triageQueue.activeTimerCount(),
      0,
      `[${driver}] close() during suspended getTriageQueueCounts() must leave 0 active timers`,
    );
    const closedErrors1 = logs1.filter((entry) => {
      const msg = JSON.stringify(entry.fields ?? {}).toLowerCase();
      return msg.includes('already closed') || msg.includes('database is not open');
    });
    assert.deepEqual(closedErrors1, [], `[${driver}] Case 1 must produce 0 closed-store errors`);

    // Case 2 (P1-2): suspend flushNow()'s reconcileBeforeDispatch(), call service.close(),
    // verify close() drains before closing store, then release -> 0 closed-store errors & 0 unhandled rejections.
    const store2 = await createFreshStore('reconcile');
    const coord2 = await store2.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `r4-coord-reconcile-${driver}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 60,
      maxWaitSeconds: 120,
      maxBatchSize: 10,
    });
    await store2.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord2.id,
        dedupeKey: `r4:reconcile:${driver}`,
        sessionId: 's-r4-reconcile',
        sessionTitle: 'R4 Reconcile',
        turnId: 'r4-r1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Pending flush item',
        summary: 'Pending flush item',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord2.id,
        sessionId: 's-r4-reconcile',
        turnId: 'r4-r1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );

    const logs2: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = [];
    const service2 = new BriefingService(
      makeHost(logs2) as unknown as ConstructorParameters<typeof BriefingService>[0],
      store2,
    );

    let enteredReconcileResolve!: () => void;
    const enteredReconcile = new Promise<void>((resolve) => {
      enteredReconcileResolve = resolve;
    });
    let releaseReconcile!: () => void;
    const reconcileGate = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    service2.stateSync.reconcileInboxState = async () => {
      enteredReconcileResolve();
      await reconcileGate;
      return { resolvedByRead: 0, resolvedByArchive: 0, skippedQueueCount: 0, changed: false };
    };

    const flushPromise = service2.triageQueue.flushNow('admin', coord2.id);
    await enteredReconcile;

    const closePromise2 = service2.close();
    const closeStateBeforeRelease = await Promise.race([
      closePromise2.then(() => 'closed' as const),
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 25)),
    ]);
    assert.equal(
      closeStateBeforeRelease,
      'pending',
      `[${driver}] service.close() must wait for triageQueue.drain() before closing store`,
    );

    releaseReconcile();
    const [flushResult] = await Promise.all([flushPromise, closePromise2]);
    assert.equal(flushResult.started, false);
    assert.equal(flushResult.ok, false);
    assert.equal(service2.triageQueue.activeTimerCount(), 0);

    const closedErrors2 = logs2.filter((entry) => {
      const msg = JSON.stringify(entry.fields ?? {}).toLowerCase();
      return msg.includes('already closed') || msg.includes('database is not open');
    });
    assert.deepEqual(
      closedErrors2,
      [],
      `[${driver}] Case 2 must produce 0 "Briefing store is already closed" / "database is not open" errors`,
    );

    // Case 3 (R5 P1): suspend requeueOrFailTriageBatch() right after it commits during startup
    // stale-processing recovery, call service.close(), then release & reopen a fresh store ->
    // queue failed count and item.triageStatus MUST stay paired (never stuck in 'triaging').
    let reopenStore3: () => Promise<SqliteBriefingStore | PostgresBriefingStore>;
    let store3: SqliteBriefingStore | PostgresBriefingStore;
    if (driver === 'sqlite') {
      const dir3 = await mkdtemp(join(tmpdir(), 'pier-briefing-r5-pair-'));
      t.after(() => rm(dir3, { recursive: true, force: true }));
      store3 = new SqliteBriefingStore(dir3);
      reopenStore3 = async () => new SqliteBriefingStore(dir3);
    } else {
      const pg3 = new PGlite();
      t.after(() => pg3.close());
      const pgCtx3 = createPgliteDbContext(pg3, 'pier_briefing_r5_pair');
      store3 = new PostgresBriefingStore(pgCtx3);
      await store3.init();
      reopenStore3 = async () => {
        const fresh = new PostgresBriefingStore(pgCtx3);
        await fresh.init();
        return fresh;
      };
    }

    const coord3 = await store3.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `r5-coord-pair-${driver}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 60,
      maxWaitSeconds: 120,
      maxBatchSize: 10,
    });
    const ingested3 = await store3.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord3.id,
        dedupeKey: `r5:pair:${driver}`,
        sessionId: 's-r5-pair',
        sessionTitle: 'R5 Pair',
        turnId: 'r5-p1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Stale processing item',
        summary: 'Stale processing item',
        triageStatus: 'triaging',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord3.id,
        sessionId: 's-r5-pair',
        turnId: 'r5-p1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );
    const claimed3 = await store3.claimTriageBatch(
      'admin',
      coord3.id,
      `stale-batch-${driver}`,
      `briefing-stale-batch-${driver}`,
      10,
      nowIso,
      { ignoreAvailableAt: true },
    );
    assert.equal(claimed3.length, 1);

    let requeueDoneResolve!: () => void;
    const requeueDone = new Promise<void>((resolve) => {
      requeueDoneResolve = resolve;
    });
    let releaseRequeue!: () => void;
    const requeueGate = new Promise<void>((resolve) => {
      releaseRequeue = resolve;
    });
    const origRequeue = store3.requeueOrFailTriageBatch.bind(store3);
    let interceptedRequeue = false;
    store3.requeueOrFailTriageBatch = (async (
      ownerId: string,
      coordinatorId: string,
      ids: readonly string[],
      error: string,
      maxAttempts: number,
      nextAvailableAt: string,
      updatedAt: string,
    ) => {
      const res = await origRequeue(
        ownerId,
        coordinatorId,
        ids,
        error,
        maxAttempts,
        nextAvailableAt,
        updatedAt,
      );
      if (!interceptedRequeue) {
        interceptedRequeue = true;
        requeueDoneResolve();
        await requeueGate;
      }
      return res;
    }) as typeof store3.requeueOrFailTriageBatch;

    const logs3: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = [];
    const service3 = new BriefingService(
      makeHost(logs3) as unknown as ConstructorParameters<typeof BriefingService>[0],
      store3,
    );
    await service3.start();
    await requeueDone;

    const closePromise3 = service3.close();
    releaseRequeue();
    await closePromise3;

    const reopened3 = await reopenStore3();
    t.after(() => reopened3.close());
    const countsAfterReopen = await reopened3.getTriageQueueCounts('admin', coord3.id);
    const itemAfterReopen = await reopened3.getItem('admin', ingested3.item.id);
    assert.equal(countsAfterReopen.failed, 1, `[${driver}] Reopened store must preserve failed=1`);
    assert.equal(
      countsAfterReopen.processing,
      0,
      `[${driver}] Reopened store must have processing=0`,
    );
    assert.equal(
      itemAfterReopen?.triageStatus,
      'failed',
      `[${driver}] Reopened item.triageStatus must be paired as 'failed' (never stuck in 'triaging')`,
    );

    // Case 4 (R5 P2): suspend pre-dispatch reconcile, call service.close(), then inject a real I/O
    // error -> real error MUST be logged via onError (never silently swallowed during shutdown).
    const store4 = await createFreshStore('ioerr');
    const coord4 = await store4.saveCoordinator({
      ...createDefaultBriefingCoordinator({
        id: `r5-coord-ioerr-${driver}`,
        ownerId: 'admin',
        scope: { kind: 'all' },
        nowIso,
      }),
      coordinatorSessionId: 'sess-coord',
      debounceSeconds: 60,
      maxWaitSeconds: 120,
      maxBatchSize: 10,
    });
    await store4.ingestInboxMessage(
      {
        ownerId: 'admin',
        coordinatorId: coord4.id,
        dedupeKey: `r5:ioerr:${driver}`,
        sessionId: 's-r5-ioerr',
        sessionTitle: 'R5 IOErr',
        turnId: 'r5-i1',
        source: 'lead_inbox',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'session_reply',
        title: 'Reconcile IO error item',
        summary: 'Reconcile IO error item',
        triageStatus: 'queued',
      },
      {
        ownerId: 'admin',
        coordinatorId: coord4.id,
        sessionId: 's-r5-ioerr',
        turnId: 'r5-i1',
        availableAt: nowIso,
        enqueuedAt: nowIso,
      },
    );

    const logs4: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = [];
    const service4 = new BriefingService(
      makeHost(logs4) as unknown as ConstructorParameters<typeof BriefingService>[0],
      store4,
    );
    let enteredIoReconcileResolve!: () => void;
    const enteredIoReconcile = new Promise<void>((resolve) => {
      enteredIoReconcileResolve = resolve;
    });
    let rejectIoReconcile!: (err: Error) => void;
    const ioReconcileGate = new Promise<never>((_resolve, reject) => {
      rejectIoReconcile = reject;
    });
    service4.stateSync.reconcileInboxState = async () => {
      enteredIoReconcileResolve();
      return ioReconcileGate;
    };

    const flushPromise4 = service4.triageQueue.flushNow('admin', coord4.id);
    await enteredIoReconcile;
    const closePromise4 = service4.close();
    const ioErrMsg = `EIO: disk read failed during reconcile (${driver})`;
    rejectIoReconcile(new Error(ioErrMsg));
    await Promise.all([flushPromise4, closePromise4]);

    assert.ok(
      logs4.length > 0 &&
        logs4.some(
          (entry) =>
            entry.event === 'pier.briefing.triage_queue_error' &&
            String(entry.fields?.error ?? '').includes(ioErrMsg),
        ),
      `[${driver}] Real I/O error during shutdown reconcile must be faithfully logged (got ${JSON.stringify(logs4)})`,
    );
    const closedErrors4 = logs4.filter((entry) => {
      const msg = JSON.stringify(entry.fields ?? {}).toLowerCase();
      return msg.includes('already closed') || msg.includes('database is not open');
    });
    assert.deepEqual(closedErrors4, [], `[${driver}] Case 4 must produce 0 closed-store errors`);
  }

  assert.deepEqual(unhandled, [], 'Zero unhandledRejection allowed during R4 shutdown race tests');
});

test('plugin-briefing Track 95E (101-B P2-4 & P2-5): collector single listSessions, leads short-circuit, rules cache, seq index, queue prune & reconcile cooldown (SQLite + PGlite)', async (t) => {
  for (const driver of ['sqlite', 'pglite'] as const) {
    let clockMs = Date.parse('2026-12-30T10:00:00.000Z');
    const now = () => clockMs;

    let store: SqliteBriefingStore | PostgresBriefingStore;
    let sqliteDir: string | undefined;
    if (driver === 'sqlite') {
      const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-t95e-'));
      sqliteDir = dir;
      t.after(() => rm(dir, { recursive: true, force: true }));
      store = new SqliteBriefingStore(dir);
    } else {
      const pg = new PGlite();
      t.after(async () => {
        await pg.close();
      });
      const dbCtx = createPgliteDbContext(pg, 'briefing_t95e');
      const pgStore = new PostgresBriefingStore(dbCtx);
      await pgStore.init();
      store = pgStore;
    }

    // Instrument store rule reads to verify write-invalidation cache
    let listInboxRulesCalls = 0;
    let listAllInboxRulesCalls = 0;
    if (store instanceof SqliteBriefingStore) {
      const origList = store.listInboxRules.bind(store);
      const origListAll = store.listAllInboxRules.bind(store);
      store.listInboxRules = (ownerId: string) => {
        listInboxRulesCalls += 1;
        return origList(ownerId);
      };
      store.listAllInboxRules = () => {
        listAllInboxRulesCalls += 1;
        return origListAll();
      };
    } else {
      const origList = store.listInboxRules.bind(store);
      const origListAll = store.listAllInboxRules.bind(store);
      store.listInboxRules = (ownerId: string) => {
        listInboxRulesCalls += 1;
        return origList(ownerId);
      };
      store.listAllInboxRules = () => {
        listAllInboxRulesCalls += 1;
        return origListAll();
      };
    }

    let listSessionsCalls = 0;
    let readSessionCalls = 0;
    let readCursorCalls = 0;
    const readCursors: Record<string, string> = {};
    const sessions = [
      {
        id: 's-member-1',
        title: 'Normal Member Session',
        agent: 'codex',
        cwd: '/tmp/work',
        device: { id: 'local', name: 'local', online: true },
        archived: false,
      },
      {
        id: 's-lead-1',
        title: 'Lead Session',
        agent: 'codex',
        cwd: '/tmp/work',
        device: { id: 'local', name: 'local', online: true },
        archived: false,
      },
    ];
    const topology = new Map([
      ['s-member-1', { groupId: 'g-1', groupTitle: 'Matter 1', role: 'member' as const }],
      ['s-lead-1', { groupId: 'g-1', groupTitle: 'Matter 1', role: 'lead' as const }],
    ]);

    const fakeReq = { headers: {} };
    const host = {
      log() {},
      notifyWorkspaceChange() {},
      onEvent: () => () => {},
      onHumanSendLifecycle: () => () => {},
      registerAttentionProvider() {},
      getRequestPrincipal: () => ({ role: 'admin' as const, id: 'admin' }),
      authorizeResource: async () => true,
      authorizeSession: async () => true,
      captureSubject: () => undefined,
      listSessions: async () => {
        listSessionsCalls += 1;
        return { sessions };
      },
      listSessionsForRequest: async () => ({ sessions }),
      readSessionTopologyOverview: async () => ({
        hasProvider: true,
        items: topology,
      }),
      readSession: async (sessionId: string) => {
        readSessionCalls += 1;
        return {
          session: sessions.find((s) => s.id === sessionId),
          messages: [
            {
              id: `m-${sessionId}`,
              role: 'assistant',
              text: `Reply from ${sessionId}`,
              turnId: 't-1',
              createdAt: new Date(clockMs).toISOString(),
            },
          ],
        };
      },
      readSessionReadCursors: async (opts: { sessionIds?: readonly string[] }) => {
        readCursorCalls += 1;
        const out: Record<string, string> = {};
        for (const id of opts.sessionIds ?? []) {
          if (readCursors[id]) out[id] = readCursors[id]!;
        }
        return out;
      },
    };

    const service = new BriefingService(
      host as unknown as ConstructorParameters<typeof BriefingService>[0],
      store,
      { now },
    );
    t.after(async () => {
      await service.close();
    });

    // 1. P2-4: Non-lead normal member turn.completed -> 0 readSession() and listSessions() <= 1
    await service.collector.handleNativeEvent({
      cursor: 1,
      type: 'turn.completed',
      sessionId: 's-member-1',
      agent: 'codex',
      source: 'native',
      observedAt: new Date(clockMs).toISOString(),
      turnId: 't-mem-1',
      payload: { turnId: 't-mem-1' },
    });
    assert.equal(readSessionCalls, 0, `[${driver}] Non-lead member must trigger 0 readSession()`);
    assert.ok(
      listSessionsCalls <= 1,
      `[${driver}] Non-lead member must trigger <= 1 listSessions() (got ${listSessionsCalls})`,
    );
    assert.equal(
      (await store.listItems({ ownerId: 'admin', sessionId: 's-member-1' })).length,
      0,
      `[${driver}] Non-lead member must not be ingested under default leads rule`,
    );

    // 2. P2-4: Steady-state non-lead events hit rules cache (0 extra DB rule queries after cold-start seed)
    await service.collector.handleNativeEvent({
      cursor: 2,
      type: 'turn.completed',
      sessionId: 's-member-1',
      agent: 'codex',
      source: 'native',
      observedAt: new Date(clockMs).toISOString(),
      turnId: 't-mem-2',
      payload: { turnId: 't-mem-2' },
    });
    const rulesReadsBefore = listInboxRulesCalls;
    const allRulesReadsBefore = listAllInboxRulesCalls;
    await service.collector.handleNativeEvent({
      cursor: 21,
      type: 'turn.completed',
      sessionId: 's-member-1',
      agent: 'codex',
      source: 'native',
      observedAt: new Date(clockMs).toISOString(),
      turnId: 't-mem-2b',
      payload: { turnId: 't-mem-2b' },
    });
    assert.equal(readSessionCalls, 0, `[${driver}] Cached non-lead events still 0 readSession()`);
    assert.equal(
      listInboxRulesCalls,
      rulesReadsBefore,
      `[${driver}] inbox_rules cache must avoid repeated listInboxRules DB reads`,
    );
    assert.equal(
      listAllInboxRulesCalls,
      allRulesReadsBefore,
      `[${driver}] inbox_rules cache must avoid repeated listAllInboxRules DB reads`,
    );

    // 3. P2-4: Lead session turn.completed -> single listSessions() + 1 readSession() + ingested
    listSessionsCalls = 0;
    await service.collector.handleNativeEvent({
      cursor: 3,
      type: 'turn.completed',
      sessionId: 's-lead-1',
      agent: 'codex',
      source: 'native',
      observedAt: new Date(clockMs).toISOString(),
      turnId: 't-lead-1',
      payload: { turnId: 't-lead-1' },
    });
    assert.equal(listSessionsCalls, 1, `[${driver}] Lead event must call listSessions() once`);
    assert.equal(readSessionCalls, 1, `[${driver}] Lead event must call readSession() once`);
    const leadItems = await store.listItems({ ownerId: 'admin', sessionId: 's-lead-1' });
    assert.equal(leadItems.length, 1, `[${driver}] Lead event must be ingested`);

    // 4. P2-4: Write invalidation on createInboxRule / deleteInboxRule takes effect immediately
    const memberRule = await service.createInboxRule(fakeReq, {
      name: 'Allow member sessions',
      priority: 10,
      sourceRoles: ['member'],
      action: 'inbox_direct',
    });
    await service.collector.handleNativeEvent({
      cursor: 4,
      type: 'turn.completed',
      sessionId: 's-member-1',
      agent: 'codex',
      source: 'native',
      observedAt: new Date(clockMs).toISOString(),
      turnId: 't-mem-3',
      payload: { turnId: 't-mem-3' },
    });
    assert.equal(
      readSessionCalls,
      2,
      `[${driver}] After creating member rule, cache invalidates and member triggers readSession()`,
    );
    assert.equal(
      (await store.listItems({ ownerId: 'admin', sessionId: 's-member-1' })).length,
      1,
      `[${driver}] Member message ingested after rule creation`,
    );
    await service.deleteInboxRule(fakeReq, memberRule.rule.id);
    await service.collector.handleNativeEvent({
      cursor: 5,
      type: 'turn.completed',
      sessionId: 's-member-1',
      agent: 'codex',
      source: 'native',
      observedAt: new Date(clockMs).toISOString(),
      turnId: 't-mem-4',
      payload: { turnId: 't-mem-4' },
    });
    assert.equal(
      readSessionCalls,
      2,
      `[${driver}] After deleting member rule, cache invalidates and member skips readSession() again`,
    );

    // 5. P2-5: SQLite idx_briefing_triage_queue_seq covers MAX(seq) & auto-creates on legacy DB
    if (driver === 'sqlite' && sqliteDir) {
      const dbPath = join(sqliteDir, 'plugins', 'briefing', 'briefing.sqlite');
      const inspectDb = new DatabaseSync(dbPath);
      const plan = inspectDb
        .prepare(
          'EXPLAIN QUERY PLAN SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM briefing_triage_queue',
        )
        .all() as Array<{ detail?: string }>;
      assert.ok(
        plan.some((r) => String(r.detail ?? '').includes('idx_briefing_triage_queue_seq')),
        `[sqlite] MAX(seq) must use idx_briefing_triage_queue_seq (got ${JSON.stringify(plan)})`,
      );
      // Drop index to simulate legacy DB and verify reopen restores it idempotently
      inspectDb.exec('DROP INDEX idx_briefing_triage_queue_seq');
      inspectDb.close();
      const reopened = new SqliteBriefingStore(sqliteDir);
      const verifyDb = new DatabaseSync(dbPath);
      const restored = verifyDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_briefing_triage_queue_seq'",
        )
        .get() as { name?: string } | undefined;
      verifyDb.close();
      reopened.close();
      assert.equal(
        restored?.name,
        'idx_briefing_triage_queue_seq',
        '[sqlite] Legacy DB reopen must auto-create idx_briefing_triage_queue_seq',
      );
    }

    // 6. P2-5: Expired (>7d) done/skipped triage queue rows are pruned symmetrically (SQLite + PGlite)
    const eightDaysAgoIso = new Date(clockMs - 8 * 24 * 60 * 60 * 1000).toISOString();
    const twoDaysAgoIso = new Date(clockMs - 2 * 24 * 60 * 60 * 1000).toISOString();
    const oldDone = await store.enqueueTriageItem({
      ownerId: 'admin',
      coordinatorId: 'global',
      itemId: 'prune-old-done',
      sessionId: 's-lead-1',
      turnId: 'p1',
      availableAt: eightDaysAgoIso,
      enqueuedAt: eightDaysAgoIso,
    });
    const oldSkipped = await store.enqueueTriageItem({
      ownerId: 'admin',
      coordinatorId: 'global',
      itemId: 'prune-old-skipped',
      sessionId: 's-lead-1',
      turnId: 'p2',
      availableAt: eightDaysAgoIso,
      enqueuedAt: eightDaysAgoIso,
    });
    const recentDone = await store.enqueueTriageItem({
      ownerId: 'admin',
      coordinatorId: 'global',
      itemId: 'prune-recent-done',
      sessionId: 's-lead-1',
      turnId: 'p3',
      availableAt: twoDaysAgoIso,
      enqueuedAt: twoDaysAgoIso,
    });
    const oldQueued = await store.enqueueTriageItem({
      ownerId: 'admin',
      coordinatorId: 'global',
      itemId: 'prune-old-queued',
      sessionId: 's-lead-1',
      turnId: 'p4',
      availableAt: eightDaysAgoIso,
      enqueuedAt: eightDaysAgoIso,
    });
    await store.claimTriageBatch('admin', 'global', 'b-old', 'req-old', 1, eightDaysAgoIso, {
      ignoreAvailableAt: true,
    });
    await store.completeTriageBatch(
      'admin',
      'global',
      [oldDone.entry!.id],
      eightDaysAgoIso,
      'done',
    );
    await store.completeTriageBatch(
      'admin',
      'global',
      [oldSkipped.entry!.id],
      eightDaysAgoIso,
      'skipped',
    );
    await store.claimTriageBatch('admin', 'global', 'b-rec', 'req-rec', 2, twoDaysAgoIso, {
      ignoreAvailableAt: true,
    });
    await store.completeTriageBatch(
      'admin',
      'global',
      [recentDone.entry!.id],
      twoDaysAgoIso,
      'done',
    );
    // Keep oldQueued as queued by requeuing if claimed
    await store.requeueOrFailTriageBatch(
      'admin',
      'global',
      [oldQueued.entry!.id],
      'keep queued',
      5,
      eightDaysAgoIso,
      eightDaysAgoIso,
    );

    const pruned = await store.pruneCompletedTriageQueue(
      new Date(clockMs - 7 * 24 * 60 * 60 * 1000).toISOString(),
    );
    assert.equal(pruned, 2, `[${driver}] Must prune exactly 2 expired (>7d) done/skipped rows`);
    const remainingIds = new Set(
      (await store.listTriageQueue('admin', 'global', undefined, 50)).map((e) => e.itemId),
    );
    assert.equal(remainingIds.has('prune-old-done'), false, `[${driver}] Old done row pruned`);
    assert.equal(
      remainingIds.has('prune-old-skipped'),
      false,
      `[${driver}] Old skipped row pruned`,
    );
    assert.equal(remainingIds.has('prune-recent-done'), true, `[${driver}] Recent done row kept`);
    assert.equal(remainingIds.has('prune-old-queued'), true, `[${driver}] Active queued row kept`);

    // 7. P2-5: Non-requireFresh reconcileInboxState uses 3s cooldown; writes & explicit refresh bypass immediately
    readCursorCalls = 0;
    await service.getStatus(fakeReq);
    assert.equal(readCursorCalls, 1, `[${driver}] First getStatus runs full reconcile`);

    clockMs += 500;
    await service.listItems(fakeReq, { statuses: ['open'] });
    assert.equal(
      readCursorCalls,
      1,
      `[${driver}] Second passive read within 3s cooldown skips redundant full reconcile`,
    );

    clockMs += 3_000;
    await service.getStatus(fakeReq);
    assert.equal(
      readCursorCalls,
      2,
      `[${driver}] Passive read after 3s cooldown runs reconcile again`,
    );

    // Write operation invalidates cooldown immediately
    clockMs += 100;
    await service.resolveItem(fakeReq, leadItems[0]!.id);
    await service.getStatus(fakeReq);
    assert.equal(
      readCursorCalls,
      3,
      `[${driver}] Write operation must invalidate cooldown immediately`,
    );

    // Explicit reconcileInboxState(ownerId) bypasses cooldown immediately
    clockMs += 100;
    await service.reconcileInboxState('admin');
    assert.equal(
      readCursorCalls,
      4,
      `[${driver}] Explicit reconcileInboxState must bypass cooldown immediately`,
    );
  }
});

test('plugin-briefing Track 95E R1 (P1-1 & P2): stale rule query never backfills cache, cross-instance rules version consistency, and stale inFlight reconcile re-runs after write (SQLite + PGlite)', async (t) => {
  for (const driver of ['sqlite', 'pglite'] as const) {
    let clockMs = Date.parse('2026-12-30T11:00:00.000Z');
    const now = () => clockMs;

    let storeA: SqliteBriefingStore | PostgresBriefingStore;
    let storeB: SqliteBriefingStore | PostgresBriefingStore;
    if (driver === 'sqlite') {
      const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-t95e-r1-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      storeA = new SqliteBriefingStore(dir);
      storeB = new SqliteBriefingStore(dir);
    } else {
      const pg = new PGlite();
      t.after(async () => {
        await pg.close();
      });
      const dbCtx = createPgliteDbContext(pg, 'briefing_t95e_r1');
      const pgA = new PostgresBriefingStore(dbCtx);
      await pgA.init();
      const pgB = new PostgresBriefingStore(dbCtx);
      await pgB.init();
      storeA = pgA;
      storeB = pgB;
    }

    const sessions = [
      {
        id: 's-r1-member',
        title: 'Member R1',
        agent: 'codex',
        cwd: '/tmp/r1',
        device: { id: 'local', name: 'local', online: true },
        archived: false,
      },
      {
        id: 's-r1-lead',
        title: 'Lead R1',
        agent: 'codex',
        cwd: '/tmp/r1',
        device: { id: 'local', name: 'local', online: true },
        archived: false,
      },
    ];
    const topology = new Map([
      ['s-r1-member', { groupId: 'g-r1', groupTitle: 'Matter R1', role: 'member' as const }],
      ['s-r1-lead', { groupId: 'g-r1', groupTitle: 'Matter R1', role: 'lead' as const }],
    ]);

    const readCursors: Record<string, string> = {};
    let readCursorCalls = 0;
    let pauseFirstCursorRead: (() => Promise<void>) | undefined;
    let readSessionCallsA = 0;
    let readSessionCallsB = 0;

    const makeHost = (onReadSession: () => void) => ({
      log() {},
      notifyWorkspaceChange() {},
      onEvent: () => () => {},
      onHumanSendLifecycle: () => () => {},
      registerAttentionProvider() {},
      getRequestPrincipal: () => ({ role: 'admin' as const, id: 'admin' }),
      authorizeResource: async () => true,
      authorizeSession: async () => true,
      captureSubject: () => undefined,
      listSessions: async () => ({ sessions }),
      listSessionsForRequest: async () => ({ sessions }),
      readSessionTopologyOverview: async () => ({ hasProvider: true, items: topology }),
      readSession: async (sessionId: string) => {
        onReadSession();
        return {
          session: sessions.find((s) => s.id === sessionId),
          messages: [
            {
              id: `m-${sessionId}-${clockMs}`,
              role: 'assistant',
              text: `Reply from ${sessionId}`,
              turnId: 't-r1',
              createdAt: new Date(clockMs).toISOString(),
            },
          ],
        };
      },
      readSessionReadCursors: async (opts: { sessionIds?: readonly string[] }) => {
        readCursorCalls += 1;
        if (pauseFirstCursorRead) {
          const hook = pauseFirstCursorRead;
          pauseFirstCursorRead = undefined;
          await hook();
        }
        const out: Record<string, string> = {};
        for (const id of opts.sessionIds ?? []) {
          if (readCursors[id]) out[id] = readCursors[id]!;
        }
        return out;
      },
    });

    const fakeReq = { headers: {} };
    const serviceA = new BriefingService(
      makeHost(() => {
        readSessionCallsA += 1;
      }) as unknown as ConstructorParameters<typeof BriefingService>[0],
      storeA,
      { now },
    );
    const serviceB = new BriefingService(
      makeHost(() => {
        readSessionCallsB += 1;
      }) as unknown as ConstructorParameters<typeof BriefingService>[0],
      storeB,
      { now },
    );
    t.after(async () => {
      await serviceA.close();
      await serviceB.close();
    });

    // Seed default rule and warm caches on both instances
    await serviceA.collector.ensureDefaultRules('admin');
    await serviceB.collector.ensureDefaultRules('admin');

    // --- P1-1 Case 1: Stale in-flight listInboxRules query must NOT backfill cache after write+invalidation ---
    let pauseStaleQuery = true;
    let staleQueryEnteredResolve!: () => void;
    const staleQueryEntered = new Promise<void>((resolve) => {
      staleQueryEnteredResolve = resolve;
    });
    let releaseStaleQuery!: () => void;
    const staleQueryGate = new Promise<void>((resolve) => {
      releaseStaleQuery = resolve;
    });

    const origListA = storeA.listInboxRules.bind(storeA);
    (storeA as { listInboxRules: (ownerId: string) => unknown }).listInboxRules = async (
      ownerId: string,
    ) => {
      const snapshot = await origListA(ownerId);
      if (pauseStaleQuery) {
        pauseStaleQuery = false;
        staleQueryEnteredResolve();
        await staleQueryGate;
      }
      return snapshot;
    };

    // Force a cache miss on A and pause the slow query carrying the OLD rule set (leads-only)
    serviceA.collector.invalidateRulesCache('admin');
    const slowReadPromise = serviceA.collector.ensureDefaultRules('admin');
    await staleQueryEntered;

    // While slowReadPromise is paused, create a NEW rule allowing member sessions (writes DB + invalidates cache)
    const memberRule = await serviceA.createInboxRule(fakeReq, {
      name: 'Allow member R1',
      priority: 5,
      sourceRoles: ['member'],
      action: 'inbox_direct',
    });

    // Release slow old query -> must NOT overwrite cache with old leads-only list
    releaseStaleQuery();
    await slowReadPromise;

    const latestRulesOnA = await serviceA.collector.ensureDefaultRules('admin');
    assert.ok(
      latestRulesOnA.some((r) => r.id === memberRule.rule.id),
      `[${driver}] P1-1(1): Stale query resolution must NOT overwrite newer rule in cache`,
    );
    await serviceA.collector.handleNativeEvent({
      cursor: 101,
      type: 'turn.completed',
      sessionId: 's-r1-member',
      agent: 'codex',
      source: 'native',
      observedAt: new Date(clockMs).toISOString(),
      turnId: 'r1-m1',
      payload: { turnId: 'r1-m1' },
    });
    assert.equal(
      readSessionCallsA,
      1,
      `[${driver}] P1-1(1): Member event on A must use new rule immediately`,
    );

    // --- P1-1 Case 2: Cross-instance shared DB consistency (A mutates rules -> B sees immediately) ---
    // B cached the old leads-only default rule earlier; without calling invalidateRulesCache on B,
    // B must immediately observe the member rule written by A via persisted DB rules version!
    await serviceB.collector.handleNativeEvent({
      cursor: 102,
      type: 'turn.completed',
      sessionId: 's-r1-member',
      agent: 'codex',
      source: 'native',
      observedAt: new Date(clockMs).toISOString(),
      turnId: 'r1-m2',
      payload: { turnId: 'r1-m2' },
    });
    assert.equal(
      readSessionCallsB,
      1,
      `[${driver}] P1-1(2): Service B sharing DB must immediately observe rule created by Service A`,
    );

    // Same-millisecond update on A (frozen clock!) disabling the rule -> B must immediately stop matching
    await serviceA.updateInboxRule(fakeReq, memberRule.rule.id, { enabled: false });
    await serviceB.collector.handleNativeEvent({
      cursor: 103,
      type: 'turn.completed',
      sessionId: 's-r1-member',
      agent: 'codex',
      source: 'native',
      observedAt: new Date(clockMs).toISOString(),
      turnId: 'r1-m3',
      payload: { turnId: 'r1-m3' },
    });
    assert.equal(
      readSessionCallsB,
      1,
      `[${driver}] P1-1(2): Service B must immediately observe same-ms rule disable from Service A`,
    );

    // --- P2: Stale inFlight reconcile must NOT be reused by passive poll after write/invalidation ---
    const seededItem = await storeA.ingestInboxMessage({
      ownerId: 'admin',
      coordinatorId: 'global',
      dedupeKey: `r1-p2:${driver}:1`,
      sessionId: 's-r1-lead',
      sessionTitle: 'Lead R1',
      turnId: 'p2-t1',
      source: 'lead_inbox',
      bucket: 'action_needed',
      priority: 'urgent',
      reason: 'session_reply',
      title: 'InFlight Stale Check',
      summary: 'InFlight Stale Check',
      triageStatus: 'triaged',
    });

    readCursorCalls = 0;
    let enteredFirstReconcileResolve!: () => void;
    const enteredFirstReconcile = new Promise<void>((resolve) => {
      enteredFirstReconcileResolve = resolve;
    });
    let releaseFirstReconcile!: () => void;
    const firstReconcileGate = new Promise<void>((resolve) => {
      releaseFirstReconcile = resolve;
    });
    pauseFirstCursorRead = async () => {
      enteredFirstReconcileResolve();
      await firstReconcileGate;
    };

    // Start passive reconcile #1 (suspended mid-flight before write/cursor update)
    const inflightPassive1 = serviceA.getStatus(fakeReq);
    await enteredFirstReconcile;

    // While reconcile #1 is still in flight: write/invalidate occurs AND read cursor advances
    readCursors['s-r1-lead'] = new Date(
      Date.parse(seededItem.item.createdAt) + 10_000,
    ).toISOString();
    serviceA.stateSync.invalidateCooldown('admin');

    // First passive poll after write arrives while reconcile #1 is STILL running
    const passiveAfterWrite = serviceA.listItems(fakeReq, { statuses: ['open'] });

    // Release stale reconcile #1 -> passiveAfterWrite must wait and run fresh reconcile #2
    releaseFirstReconcile();
    await inflightPassive1;
    const openAfterPassive = await passiveAfterWrite;

    assert.equal(
      readCursorCalls,
      2,
      `[${driver}] P2: Passive poll after invalidation must NOT reuse stale inFlight reconcile`,
    );
    assert.equal(
      openAfterPassive.some((i) => i.id === seededItem.item.id),
      false,
      `[${driver}] P2: Passive poll after invalidation must observe reconciled read state immediately`,
    );
    assert.equal(
      (await storeA.getItem('admin', seededItem.item.id))!.resolvedBy,
      'session_read',
      `[${driver}] P2: Item must be resolved by session_read after fresh second pass`,
    );
  }
});
