import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type AttentionSnapshot,
  type Detail,
  type PierEvent,
} from '../../../packages/core/src/index.ts';
import type {
  PierPluginServerHost,
  PluginEventBatch,
  PluginRequestAsInput,
  PluginSubject,
  SessionTopologyInfo,
} from '../../../packages/core/src/plugin.ts';
import { CaptainCaptureExclusions } from '../src/capture-exclusions.ts';
import { CaptainEventPublisher } from '../src/events.ts';
import {
  CaptainUpstreamCollector,
  PostgresCaptainStore,
  SqliteCaptainStore,
  buildEscalationSourceTurnId,
  type CaptainBootstrapResponse,
  type CaptainInboxItem,
  type CaptainStore,
} from '../src/index.ts';
import {
  TriageTestAdapter,
  createPgliteContext,
  startCaptainV2Hub,
  waitForCondition,
} from './helpers.ts';

function makeCollectorHost(params: {
  dir: string;
  workspaceId: string;
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  requestAs: (subject: PluginSubject, input: PluginRequestAsInput) => Promise<unknown>;
}): {
  host: PierPluginServerHost;
  emitBatch: (batch: PluginEventBatch) => Promise<void>;
  getWatchAttachCount: () => number;
  getLastWatchAfter: () => { epoch: string; cursor: number } | undefined;
} {
  let activeConsume: ((batch: PluginEventBatch) => Promise<void> | void) | undefined;
  let watchAttachCount = 0;
  let lastWatchAfter: { epoch: string; cursor: number } | undefined;

  const host: PierPluginServerHost = {
    stateDir: params.dir,
    options: {},
    workspace: () => ({
      id: params.workspaceId,
      role: 'hub',
      sessionGroupingPluginId: 'matters',
    }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => undefined,
    requestAs: async <T = unknown>(subject: PluginSubject, input: PluginRequestAsInput) =>
      (await params.requestAs(subject, input)) as T,
    watchEvents(options, consume) {
      watchAttachCount += 1;
      lastWatchAfter = options.after;
      activeConsume = consume;
      return () => {
        if (activeConsume === consume) activeConsume = undefined;
      };
    },
    readSessionTopology: async () => params.topology,
    registerAgentTool: () => {},
    registerRoutes: () => {},
    registerWebSocket: () => ({ revoke: () => 0, close: () => {}, activeCount: () => 0 }),
    issueStreamTicket: () => ({ ticket: 't', expiresAt: new Date().toISOString(), ttlMs: 30_000 }),
    consumeStreamTicket: () => undefined,
    listDevices: async () => [],
    getWorkspaceRole: async () => ({ role: 'hub' }),
    callDevicePlugin: async () => {
      throw new Error('unsupported');
    },
    openDeviceStream: async () => {
      throw new Error('unsupported');
    },
    getRequestPrincipal: () => undefined,
    getTrustedCallerSession: () => undefined,
    authorizeResource: async () => true,
    authorizeSession: async () => true,
    listSessionsForRequest: async () => ({ sessions: [], issues: [] }),
    listProviders: () => [],
    listRuntimeRoots: () => [],
    registerAttentionProvider: () => {},
    emitPluginEvent: () => {},
    onEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    readOperation: async () => undefined,
    onSessionCreated: () => () => {},
    registerCreatePromptContributor: () => {},
    registerSendPromptContributor: () => {},
    notifyWorkspaceChange: () => {},
    listSessions: async () => ({ sessions: [], issues: [] }),
    readSession: async () => {
      throw new Error('unsupported');
    },
    readSessionConfiguration: async () => {
      throw new Error('unsupported');
    },
    creationCapabilities: () => ({ pierMcp: true }),
    permissionModes: () => [],
    sendSystemMessage: async () => ({ nativeId: 'n1' }),
    createSession: async () => ({ nativeId: 'n1', sessionId: 'codex.s1', turnId: 't1' }),
    log: () => {},
  };

  return {
    host,
    async emitBatch(batch) {
      assert.ok(activeConsume, 'collector must have an active watchEvents subscription');
      await activeConsume(batch);
    },
    getWatchAttachCount: () => watchAttachCount,
    getLastWatchAfter: () => lastWatchAfter,
  };
}

function makeLeadDetail(sessionId: string, text: string, turnId = 't-1'): Detail {
  return {
    session: {
      id: sessionId,
      agent: 'codex',
      nativeId: 'lead-1',
      title: '发布主控',
      cwd: '/repo',
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: text
      ? [{ id: 'm-1', role: 'assistant', text, turnId, at: new Date().toISOString() }]
      : [],
    turns: [{ id: turnId, status: 'completed' }],
    approvals: [],
    pendingQuestions: [],
  };
}

test('T3.3a: transient 503 & startup 404 preserve captain_cursors, recover via bounded backoff, while 401/403 skips without retry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-t33a-'));
  const store = new SqliteCaptainStore(dir);
  const workspaceId = 'ws-t33a';
  const matterId = 'matter-t33a';
  const leadId = 'codex.src.lead-t33a';
  const childId = 'codex.src.child-t33a';
  const delegationId = 'del-t33a-1';

  await store.createCaptain({
    workspaceId,
    ownerId: 'admin',
    id: 'cap-t33a',
    name: '韧性测试船长',
    agent: 'codex',
    cwd: dir,
    sessionId: 'codex.src.cap-t33a',
  });
  await store.saveCursor(workspaceId, 'upstream-collector', 'epoch-1', 9);

  const topology = new Map<string, SessionTopologyInfo>([
    [
      leadId,
      {
        groupId: matterId,
        groupTitle: '核心发布治理',
        role: 'lead',
        isManagedChild: false,
      },
    ],
  ]);

  let routingCalls = 0;
  let sessionCalls = 0;
  let mode: 'flaky_acl' | 'flaky_session' | 'forbidden_acl' | 'always_503' = 'flaky_acl';
  const cursorsObservedOnFailure: Array<number | undefined> = [];

  const attentionSnapshot: AttentionSnapshot = {
    generatedAt: new Date().toISOString(),
    total: 1,
    dismissals: {},
    items: [
      {
        id: `plugin:matters:delegation:${delegationId}`,
        source: 'matters',
        reason: 'needs-human',
        severity: 'urgent',
        title: '核心发布治理: 发布 Prod BFF',
        summary: '主控验收消息送达状态未知（delivery_unknown）',
        sessionId: childId,
        resourceId: delegationId,
        parentResourceId: matterId,
        at: new Date().toISOString(),
        dismissible: false,
        metadata: {
          matterId,
          matterTitle: '核心发布治理',
          delegationId,
          supervisorSessionId: leadId,
          childSessionId: childId,
          status: 'needs-human',
          escalationRevision: 1,
          options: ['核对主控后继续', '人工接管验收'],
        },
      },
    ],
  };

  const mock = makeCollectorHost({
    dir,
    workspaceId,
    topology,
    requestAs: async (_subject, input) => {
      if (input.url.startsWith('/api/matters/routing-evidence')) {
        routingCalls += 1;
        if (mode === 'flaky_acl') {
          if (routingCalls === 1) {
            cursorsObservedOnFailure.push(
              store.getCursor(workspaceId, 'upstream-collector')?.cursor,
            );
            throw new PierError('service_unavailable', 'matters temporarily 503', 503);
          }
          if (routingCalls === 2) {
            cursorsObservedOnFailure.push(
              store.getCursor(workspaceId, 'upstream-collector')?.cursor,
            );
            throw new PierError('request_failed', 'Route not registered yet (startup 404)', 404);
          }
        } else if (mode === 'forbidden_acl') {
          throw new PierError('forbidden', 'Access denied to matter', 403);
        } else if (mode === 'always_503') {
          throw new PierError('service_unavailable', 'persistent 503 outage', 503);
        }
        return { candidates: [{ matterId }] };
      }
      if (input.url === '/api/attention') {
        return attentionSnapshot;
      }
      if (input.url.startsWith('/api/sessions/')) {
        sessionCalls += 1;
        if (mode === 'flaky_session' && sessionCalls === 1) {
          cursorsObservedOnFailure.push(store.getCursor(workspaceId, 'upstream-collector')?.cursor);
          throw new PierError('service_unavailable', 'runtime broker reloading', 503);
        }
        return makeLeadDetail(leadId, '请确认是否继续执行生产发布？', 'turn-11');
      }
      throw new PierError('not_found', `unexpected url ${input.url}`, 404);
    },
  });

  const events = new CaptainEventPublisher(mock.host, store);
  const exclusions = new CaptainCaptureExclusions(mock.host, store);
  const collector = new CaptainUpstreamCollector({
    host: mock.host,
    store,
    exclusions,
    events,
    retryPolicy: {
      maxRetries: 3,
      initialDelayMs: 5,
      maxDelayMs: 20,
      maxResubscribeCycles: 1,
      resubscribeBaseDelayMs: 50,
      bootReadyDelayMs: 0,
    },
  });

  try {
    await collector.start();

    // 1. Escalation event hits 503 then startup 404 on canSubjectReadMatter -> cursor stays at 9, then recovers on attempt 3!
    const escEvent: PierEvent = {
      cursor: 10,
      type: 'plugin.matters.delegation.escalated',
      source: 'plugin',
      agent: 'codex',
      pluginId: 'matters',
      resourceId: delegationId,
      sessionId: childId,
      observedAt: new Date().toISOString(),
      payload: {
        matterId,
        delegationId,
        childSessionId: childId,
        supervisorSessionId: leadId,
        escalationRevision: 1,
      },
    };
    await mock.emitBatch({ epoch: 'epoch-1', cursor: 10, reset: false, events: [escEvent] });

    assert.equal(routingCalls, 3, 'must retry 503 and startup 404 until recovery');
    assert.deepEqual(
      cursorsObservedOnFailure,
      [9, 9],
      'captain_cursors MUST NOT advance during 503 / startup 404 failures',
    );
    assert.equal(
      store.getCursor(workspaceId, 'upstream-collector')?.cursor,
      10,
      'captain_cursors advances to 10 only after recovery succeeds',
    );
    const itemsAfterEsc = store.listInboxItems({ captainId: 'cap-t33a' });
    assert.equal(itemsAfterEsc.length, 1);
    assert.equal(itemsAfterEsc[0]!.sourceTurnId, buildEscalationSourceTurnId(delegationId, 1));
    assert.equal(itemsAfterEsc[0]!.sourceKind, 'escalation');

    // 2. Non-escalation event hits 503 on readAuthorizedSessionDetail -> cursor stays at 10, then recovers on retry!
    mode = 'flaky_session';
    sessionCalls = 0;
    cursorsObservedOnFailure.length = 0;
    const turnEvent: PierEvent = {
      cursor: 11,
      type: 'turn.completed',
      source: 'native',
      agent: 'codex',
      sessionId: leadId,
      turnId: 'turn-11',
      observedAt: new Date().toISOString(),
    };
    await mock.emitBatch({ epoch: 'epoch-1', cursor: 11, reset: false, events: [turnEvent] });
    assert.equal(sessionCalls, 2);
    assert.deepEqual(cursorsObservedOnFailure, [10]);
    assert.equal(store.getCursor(workspaceId, 'upstream-collector')?.cursor, 11);
    assert.equal(store.listInboxItems({ captainId: 'cap-t33a' }).length, 2);

    // 3. Definitive 403 permission denial -> ZERO retries, skips cleanly, advances cursor to 12!
    mode = 'forbidden_acl';
    const callsBefore403 = routingCalls;
    const deniedEvent: PierEvent = {
      cursor: 12,
      type: 'turn.completed',
      source: 'native',
      agent: 'codex',
      sessionId: leadId,
      turnId: 'turn-12',
      observedAt: new Date().toISOString(),
    };
    await mock.emitBatch({ epoch: 'epoch-1', cursor: 12, reset: false, events: [deniedEvent] });
    assert.equal(routingCalls, callsBefore403 + 1, '403 must NOT retry');
    assert.equal(store.getCursor(workspaceId, 'upstream-collector')?.cursor, 12);
    assert.equal(store.listInboxItems({ captainId: 'cap-t33a' }).length, 2);

    // 4. Persistent 503 exhausts bounded retries -> throws, leaves cursor strictly at 12 (never skips 13!)
    mode = 'always_503';
    const callsBeforeOutage = routingCalls;
    const outageEvent: PierEvent = {
      cursor: 13,
      type: 'turn.completed',
      source: 'native',
      agent: 'codex',
      sessionId: leadId,
      turnId: 'turn-13',
      observedAt: new Date().toISOString(),
    };
    await assert.rejects(
      () => mock.emitBatch({ epoch: 'epoch-1', cursor: 13, reset: false, events: [outageEvent] }),
      (err: unknown) => err instanceof PierError && err.status === 503,
    );
    assert.equal(
      routingCalls - callsBeforeOutage,
      4,
      'must run initial attempt + maxRetries (3) bounded attempts',
    );
    assert.equal(
      store.getCursor(workspaceId, 'upstream-collector')?.cursor,
      12,
      'captain_cursors MUST stay at 12 when bounded retries exhaust on transient 503',
    );
  } finally {
    collector.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('T3.3b: delegation.escalated builds complete L0 card from /api/attention + payload even when supervisorSessionId history is unreadable or empty (and still enforces 403)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-t33b-'));
  const store = new SqliteCaptainStore(dir);
  const workspaceId = 'ws-t33b';
  const matterId = 'matter-t33b';
  const leadId = 'codex.src.lead-t33b';
  const childId = 'codex.src.child-t33b';

  await store.createCaptain({
    workspaceId,
    ownerId: 'admin',
    id: 'cap-t33b',
    name: '升级降级船长',
    agent: 'codex',
    cwd: dir,
    sessionId: 'codex.src.cap-t33b',
  });

  const topology = new Map<string, SessionTopologyInfo>([
    [
      leadId,
      {
        groupId: matterId,
        groupTitle: 'Platform × Gateway',
        role: 'lead',
        isManagedChild: false,
      },
    ],
  ]);

  let sessionReadMode: '503' | '404' | 'empty' | 'readable' | '403' = '503';
  const attentionSnapshot: AttentionSnapshot = {
    generatedAt: new Date().toISOString(),
    total: 2,
    dismissals: {},
    items: [
      {
        id: 'plugin:matters:delegation:del-unreadable-503',
        source: 'matters',
        reason: 'needs-human',
        severity: 'urgent',
        title: 'Platform × Gateway: 发布 Prod BFF 与 Web',
        summary: '主控唤醒遇 delivery_unknown，请人工核对子会话验收结论',
        sessionId: childId,
        resourceId: 'del-unreadable-503',
        parentResourceId: matterId,
        at: new Date().toISOString(),
        dismissible: false,
        metadata: {
          matterId,
          matterTitle: 'Platform × Gateway',
          delegationId: 'del-unreadable-503',
          supervisorSessionId: leadId,
          childSessionId: childId,
          status: 'needs-human',
          escalationRevision: 1,
          options: ['核对主控并放行', '暂缓发布'],
        },
      },
      {
        id: 'plugin:matters:delegation:del-readable',
        source: 'matters',
        reason: 'needs-human',
        severity: 'urgent',
        title: 'Platform × Gateway: 核验灰度配置',
        summary: '子会话上报配置冲突等待裁决',
        sessionId: childId,
        resourceId: 'del-readable',
        parentResourceId: matterId,
        at: new Date().toISOString(),
        dismissible: false,
        metadata: {
          matterId,
          matterTitle: 'Platform × Gateway',
          delegationId: 'del-readable',
          supervisorSessionId: leadId,
          childSessionId: childId,
          status: 'needs-human',
          escalationRevision: 2,
          options: [],
        },
      },
    ],
  };

  const mock = makeCollectorHost({
    dir,
    workspaceId,
    topology,
    requestAs: async (_subject, input) => {
      if (input.url.startsWith('/api/matters/routing-evidence')) {
        return { candidates: [{ matterId }] };
      }
      if (input.url === '/api/attention') {
        return attentionSnapshot;
      }
      if (input.url.startsWith('/api/sessions/')) {
        if (sessionReadMode === '503') {
          throw new PierError('broker_detached', 'supervisor runtime broker detached', 503);
        }
        if (sessionReadMode === '404') {
          throw new PierError('session_not_found', 'supervisor session temporarily missing', 404);
        }
        if (sessionReadMode === '403') {
          throw new PierError('forbidden', 'session read denied', 403);
        }
        if (sessionReadMode === 'empty') {
          return makeLeadDetail(leadId, '', 'turn-empty');
        }
        return makeLeadDetail(leadId, '主控上下文补充：已确认 Prod BFF 构建号 40292946', 'turn-ok');
      }
      throw new PierError('not_found', `unexpected url ${input.url}`, 404);
    },
  });

  const events = new CaptainEventPublisher(mock.host, store);
  const exclusions = new CaptainCaptureExclusions(mock.host, store);
  const collector = new CaptainUpstreamCollector({
    host: mock.host,
    store,
    exclusions,
    events,
    retryPolicy: { maxRetries: 1, initialDelayMs: 5, bootReadyDelayMs: 0 },
  });

  try {
    // 1. Supervisor history returns 503 -> STILL produces full L0 card from /api/attention + payload!
    sessionReadMode = '503';
    await collector.handleEvent({
      cursor: 20,
      type: 'plugin.matters.delegation.escalated',
      source: 'plugin',
      agent: 'codex',
      pluginId: 'matters',
      resourceId: 'del-unreadable-503',
      sessionId: childId,
      observedAt: new Date().toISOString(),
      payload: {
        matterId,
        delegationId: 'del-unreadable-503',
        childSessionId: childId,
        supervisorSessionId: leadId,
        escalationRevision: 1,
      },
    });

    const card503 = store
      .listInboxItems({ captainId: 'cap-t33b' })
      .find((i) => i.sourceTurnId === 'escalation:del-unreadable-503:1');
    assert.ok(card503, 'must create L0 escalation card even when supervisor returns 503');
    assert.equal(card503.sourceKind, 'escalation');
    assert.equal(card503.severity, 'urgent');
    assert.equal(card503.matterId, matterId);
    assert.equal(card503.matterTitle, 'Platform × Gateway');
    assert.ok(card503.question?.includes('发布 Prod BFF 与 Web'));
    assert.ok(card503.whyNeedsUser?.includes('delivery_unknown'));
    assert.ok(card503.evidence?.some((line) => line.includes('del-unreadable-503')));
    assert.deepEqual(
      card503.options?.map((o) => o.label),
      ['核对主控并放行', '暂缓发布'],
    );

    // 2. Supervisor history returns 404 session_not_found AND attention has no entry -> builds card from payload metadata!
    sessionReadMode = '404';
    await collector.handleEvent({
      cursor: 21,
      type: 'plugin.matters.delegation.escalated',
      source: 'plugin',
      agent: 'codex',
      pluginId: 'matters',
      resourceId: 'del-payload-only',
      sessionId: childId,
      observedAt: new Date().toISOString(),
      payload: {
        matterId,
        matterTitle: 'Platform × Gateway',
        delegationId: 'del-payload-only',
        childSessionId: childId,
        supervisorSessionId: leadId,
        escalationRevision: 3,
        goal: '补跑端到端回归',
        reason: '子会话超时未响应，需人工拍板',
      },
    });
    const cardPayloadOnly = store
      .listInboxItems({ captainId: 'cap-t33b' })
      .find((i) => i.sourceTurnId === 'escalation:del-payload-only:3');
    assert.ok(cardPayloadOnly, 'must build L0 card from event payload when supervisor returns 404');
    assert.ok(cardPayloadOnly.question?.includes('补跑端到端回归'));
    assert.ok(cardPayloadOnly.whyNeedsUser?.includes('子会话超时未响应'));
    assert.ok((cardPayloadOnly.options?.length ?? 0) >= 2);

    // 3. Supervisor history IS readable -> preserves assistantText context summary enhancement!
    sessionReadMode = 'readable';
    await collector.handleEvent({
      cursor: 22,
      type: 'plugin.matters.delegation.escalated',
      source: 'plugin',
      agent: 'codex',
      pluginId: 'matters',
      resourceId: 'del-readable',
      sessionId: childId,
      observedAt: new Date().toISOString(),
      payload: {
        matterId,
        delegationId: 'del-readable',
        childSessionId: childId,
        supervisorSessionId: leadId,
        escalationRevision: 2,
      },
    });
    const cardReadable = store
      .listInboxItems({ captainId: 'cap-t33b' })
      .find((i) => i.sourceTurnId === 'escalation:del-readable:2');
    assert.ok(cardReadable);
    assert.ok(cardReadable.question?.includes('核验灰度配置'));
    assert.ok(
      cardReadable.evidence?.some((line) => line.includes('40292946')) ||
        cardReadable.summary.includes('40292946'),
      'readable supervisor history must enrich card context',
    );

    // 4. Supervisor returns definitive 403 -> still fail-closed (never leak unauthorized session)!
    sessionReadMode = '403';
    await collector.handleEvent({
      cursor: 23,
      type: 'plugin.matters.delegation.escalated',
      source: 'plugin',
      agent: 'codex',
      pluginId: 'matters',
      resourceId: 'del-denied-403',
      sessionId: childId,
      observedAt: new Date().toISOString(),
      payload: {
        matterId,
        delegationId: 'del-denied-403',
        childSessionId: childId,
        supervisorSessionId: leadId,
        escalationRevision: 1,
      },
    });
    assert.equal(
      store
        .listInboxItems({ captainId: 'cap-t33b' })
        .find((i) => i.sourceTurnId === 'escalation:del-denied-403:1'),
      undefined,
      'definitive 403 on supervisor session must remain fail-closed',
    );
  } finally {
    collector.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

async function runStartupAttentionCatchupSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-t33c-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const lead = adapter.addSession('Platform Lead', dir);
  const child = adapter.addSession('发布子会话', dir);

  let matterId = '';
  let delegationId = '';
  let escalationRevision = 1;
  let pubLead = '';
  let pubChild = '';
  let workspaceId = '';
  let eventEpoch = '';

  // 1. Hub 1: create Matter, Delegation escalated to needs-human, and Captain instance.
  const hub1 = await startCaptainV2Hub({ dir, adapter, pglite });
  try {
    eventEpoch = hub1.events.epoch;
    const catalog = (
      await hub1.app.inject({ method: 'GET', url: '/api/sessions', headers: hub1.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    pubLead = catalog.find((s) => s.nativeId === lead.id)!.id;
    pubChild = catalog.find((s) => s.nativeId === child.id)!.id;

    const mRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub1.adminHeaders,
      payload: {
        title: 'Platform × Gateway',
        summary: '夜间无人值守发布验收',
        coordinatorSessionId: pubLead,
      },
    });
    assert.equal(mRes.statusCode, 200, mRes.body);
    matterId = (mRes.json() as { matter: { id: string } }).matter.id;

    const delRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: hub1.adminHeaders,
      payload: {
        matterId,
        supervisorSessionId: pubLead,
        childSessionId: pubChild,
        goal: '验证 Prod BFF 与 Web 零差异发布',
        maxAutoRounds: 3,
      },
    });
    assert.equal(delRes.statusCode, 200, delRes.body);
    delegationId = (delRes.json() as { id: string }).id;

    const escRes = await hub1.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${delegationId}/escalate`,
      headers: hub1.adminHeaders,
      payload: {
        reason: '主控验收消息送达状态未知（delivery_unknown），请先核对主控会话',
        options: ['核对主控后放行', '回滚本次变更'],
        toHuman: true,
      },
    });
    assert.equal(escRes.statusCode, 200, escRes.body);
    escalationRevision = (escRes.json() as { escalationRevision: number }).escalationRevision;

    const startCap = await hub1.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub1.adminHeaders,
      payload: {
        id: 'cap-t33c',
        name: '对账补录船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startCap.statusCode, 200, startCap.body);
    workspaceId = (startCap.json() as { captain: { workspaceId: string } }).captain.workspaceId;
  } finally {
    await hub1.close();
  }

  // 2. Simulate the exact post-incident DB state:
  //    - `captain_inbox` is empty (the escalation event was dropped before restart),
  //    - `captain_cursors` has ALREADY passed the event journal tail (so watchEvents will NOT replay it).
  if (backend === 'sqlite') {
    const store = new SqliteCaptainStore(dir);
    try {
      const existing = store.listInboxItems({ captainId: 'cap-t33c' });
      assert.ok(existing.length <= 1);
    } finally {
      store.close();
    }
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'plugins', 'captain', 'captain.sqlite'));
    db.exec(`DELETE FROM captain_inbox`);
    db.close();
    const s2 = new SqliteCaptainStore(dir);
    s2.saveCursor(workspaceId, 'upstream-collector', eventEpoch, 999_999);
    s2.close();
  } else {
    await pglite!.exec(`DELETE FROM public.pier_captain_inbox`);
    const pgStore = new PostgresCaptainStore(createPgliteContext(pglite!));
    await pgStore.init();
    await pgStore.saveCursor(workspaceId, 'upstream-collector', eventEpoch, 999_999);
    pgStore.close();
  }

  // Also make supervisor `lead` session unreadable during Hub 2 startup to verify
  // startup /api/attention catch-up works even when supervisor history is temporarily unavailable!
  const originalRead = adapter.read.bind(adapter);
  let blockSupervisorRead = true;
  adapter.read = async (nativeId: string) => {
    if (blockSupervisorRead && nativeId === lead.id) {
      throw new PierError('service_unavailable', 'supervisor temporarily unreachable on boot', 503);
    }
    return originalRead(nativeId);
  };

  // 3. Hub 2 (fresh restart): startup /api/attention catch-up MUST backfill exactly 1 L0 escalation card!
  const hub2 = await startCaptainV2Hub({ dir, adapter, pglite });
  let backfilledCardId = '';
  try {
    // Also force captain_cursors to the live epoch tail to prove watchEvents replay isn't what created it.
    const boot2 = await waitForCondition(async () => {
      const res = await hub2.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-t33c',
        headers: hub2.adminHeaders,
      });
      if (res.statusCode !== 200) return undefined;
      const body = res.json<CaptainBootstrapResponse>();
      return body.decisions.length >= 1 ? body : undefined;
    }, 5_000);

    assert.equal(boot2.decisions.length, 1, `${backend}: startup catch-up must create 1 card`);
    const card = boot2.decisions[0]!;
    backfilledCardId = card.id;
    assert.equal(card.sourceKind, 'escalation');
    assert.equal(card.severity, 'urgent');
    assert.equal(card.matterId, matterId);
    assert.equal(card.matterTitle, 'Platform × Gateway');
    assert.ok(card.question.includes('验证 Prod BFF 与 Web 零差异发布'));
    assert.ok(card.whyNeedsUser.includes('delivery_unknown'));
    assert.ok(card.evidence.some((line) => line.includes(delegationId)));

    const inbox2 = (
      await hub2.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/inbox?captainId=cap-t33c',
        headers: hub2.adminHeaders,
      })
    ).json<{ items: CaptainInboxItem[] }>().items;
    assert.equal(inbox2.length, 1);
    assert.equal(
      inbox2[0]!.sourceTurnId,
      buildEscalationSourceTurnId(delegationId, escalationRevision),
    );
  } finally {
    await hub2.close();
  }

  // 4. Hub 3 (second fresh restart, now with supervisor readable): MUST remain strictly 1 card (idempotent, 0 duplicates)!
  blockSupervisorRead = false;
  const hub3 = await startCaptainV2Hub({ dir, adapter, pglite });
  try {
    // Wait past the 50ms startup reconciliation timer so it definitely executes on Hub 3.
    await new Promise((r) => setTimeout(r, 250));

    const inbox3 = (
      await hub3.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/inbox?captainId=cap-t33c',
        headers: hub3.adminHeaders,
      })
    ).json<{ items: CaptainInboxItem[] }>().items;
    assert.equal(
      inbox3.length,
      1,
      `${backend}: repeated restarts must NEVER duplicate escalation cards`,
    );
    assert.equal(inbox3[0]!.id, backfilledCardId);
    assert.equal(
      inbox3[0]!.sourceTurnId,
      buildEscalationSourceTurnId(delegationId, escalationRevision),
    );
  } finally {
    await hub3.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('T3.3c: startup /api/attention reconciliation backfills live needs-human escalation idempotently across restarts (SQLite)', async () => {
  await runStartupAttentionCatchupSuite('sqlite');
});

test('T3.3c: startup /api/attention reconciliation backfills live needs-human escalation idempotently across restarts (PostgreSQL / PGlite)', async () => {
  await runStartupAttentionCatchupSuite('postgres');
});
