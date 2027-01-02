import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  formatPeerMessageEnvelope,
  type AttentionSnapshot,
  type Detail,
  type Message,
  type PierEvent,
  type ReplyImage,
  type ReplySettings,
} from '../../../packages/core/src/index.ts';
import type {
  PierPluginServerHost,
  PluginRequestAsInput,
  PluginSubject,
  SessionTopologyInfo,
} from '../../../packages/core/src/plugin.ts';
import { CaptainCaptureExclusions } from '../src/capture-exclusions.ts';
import {
  CHILD_DEFERRED_TO_ACTIVE_PARENT_REASON,
  SUPERSEDED_BY_PARENT_CLOSE_REASON,
  extractTriggerRequestIds,
  extractTurnTriggerUserMessages,
  isSyntheticUserEnvelopeMessage,
  resolveActiveManagedParentLead,
} from '../src/collector-lineage.ts';
import { CaptainEventPublisher } from '../src/events.ts';
import {
  CaptainUpstreamCollector,
  DEFAULT_CAPTAIN_SCOPE,
  PostgresCaptainStore,
  SqliteCaptainStore,
  buildEscalationSourceTurnId,
  evaluateOpenItemExternalResolution,
  type CaptainBootstrapResponse,
  type CaptainInboxItem,
  type CaptainInstance,
  type CaptainStore,
} from '../src/index.ts';
import {
  TriageTestAdapter,
  createPgliteContext,
  startCaptainV2Hub,
  waitForCondition,
} from './helpers.ts';

interface LineageMessageMeta {
  operationId?: string;
  sourceMessageId?: string;
}

/**
 * Extends `TriageTestAdapter` with durable user-message `operationId` / `sourceMessageId`
 * projection mirroring real runtimes (Codex / Claude / Agy) without modifying shared helpers.
 */
class LineageTestAdapter extends TriageTestAdapter {
  private readonly msgMeta = new Map<string, LineageMessageMeta>();
  sendIdentityMode: 'operationId' | 'sourceMessageId' = 'operationId';

  override async send(
    nativeId: string,
    text: string,
    _images?: readonly ReplyImage[],
    _settings?: ReplySettings,
    context?: { requestId: string },
  ) {
    const receipt = await super.send(nativeId, text);
    const session = this.sessions.get(nativeId);
    const lastMsg = session?.messages.at(-1);
    if (lastMsg && context?.requestId) {
      this.msgMeta.set(
        lastMsg.id,
        this.sendIdentityMode === 'sourceMessageId'
          ? { sourceMessageId: context.requestId }
          : { operationId: context.requestId },
      );
    }
    return receipt;
  }

  injectUserMessage(
    nativeId: string,
    text: string,
    opts?: { turnId?: string; operationId?: string; sourceMessageId?: string; addTurn?: boolean },
  ): string {
    const session = this.sessions.get(nativeId);
    if (!session) throw new Error(`Missing session ${nativeId}`);
    const turnId = opts?.turnId ?? `user-turn-${randomUUID().slice(0, 8)}`;
    const id = `u-${randomUUID().slice(0, 8)}`;
    session.messages.push({ id, role: 'user', text, turnId });
    if (opts?.operationId || opts?.sourceMessageId) {
      this.msgMeta.set(id, {
        ...(opts.operationId && { operationId: opts.operationId }),
        ...(opts.sourceMessageId && { sourceMessageId: opts.sourceMessageId }),
      });
    }
    if (opts?.addTurn) {
      session.turns.push({ id: turnId, status: 'running' });
    }
    session.updatedAt = new Date().toISOString();
    return turnId;
  }

  override async read(nativeId: string): Promise<Detail> {
    const detail = await super.read(nativeId);
    detail.messages = detail.messages.map((m) => {
      const meta = this.msgMeta.get(m.id);
      return meta ? { ...m, ...meta } : m;
    });
    return detail;
  }
}

function makeItem(overrides: Partial<CaptainInboxItem> = {}): CaptainInboxItem {
  const now = '2027-01-01T01:16:05.000Z';
  return {
    id: 'item-1',
    captainId: 'cap-1',
    ownerId: 'admin',
    matterId: 'm-1',
    matterTitle: 'Platform Daily',
    sessionId: 'codex.src.lead-1',
    sourceTurnId: 'turn-1',
    bucket: 'action_needed',
    priority: 'high',
    severity: 'decision',
    sourceKind: 'triage',
    triageReason: 'option_tradeoff',
    verdict: 'decision',
    summary: '选方案 A 还是方案 B？',
    state: 'open',
    version: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeDetail(messages: Message[], turns?: Detail['turns']): Detail {
  return {
    session: {
      id: 'codex.src.lead-1',
      agent: 'codex',
      nativeId: 'lead-1',
      title: 'Platform Daily主控',
      cwd: '/workspace/demo',
      updatedAt: '2027-01-01T01:17:07.000Z',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages,
    turns: turns ?? [{ id: 'turn-1', status: 'completed' }],
    approvals: [],
    pendingQuestions: [],
  };
}

function makeCaptain(overrides: Partial<CaptainInstance> = {}): CaptainInstance {
  const now = '2027-01-01T00:00:00.000Z';
  return {
    workspaceId: 'ws-1',
    ownerId: 'admin',
    id: 'cap-1',
    name: '船长',
    enabled: true,
    agent: 'codex',
    cwd: '/workspace/demo',
    generation: 1,
    scope: { ...DEFAULT_CAPTAIN_SCOPE },
    policyRevision: 1,
    version: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const OPTION_DECISION_PROMPT = [
  'Track B #2 灰度窗口需要你拍板：',
  '- **方案 A（推荐 · 0 审批）**：18:02 CST 自动挂载无审批灰度',
  '- **方案 B（提前切）**：18:00 前人工走审批切换',
  '选 **方案 A** 还是 **方案 B**？',
].join('\n');

test('isSyntheticUserEnvelopeMessage, extractTurnTriggerUserMessages & resolveActiveManagedParentLead cover all fallback reasons', async () => {
  const peerEnvelope = formatPeerMessageEnvelope('单向汇报父主控：已完成排查', {
    fromSessionId: 'codex.src.child-1',
    fromTitle: 'Platform Daily主控',
    replyMode: 'none',
  });
  assert.equal(isSyntheticUserEnvelopeMessage({ role: 'user', text: peerEnvelope }), true);
  assert.equal(
    isSyntheticUserEnvelopeMessage({
      role: 'user',
      text: '<pier-matter-events>\n[delegation.completed] del-1\n</pier-matter-events>',
    }),
    true,
  );
  assert.equal(
    isSyntheticUserEnvelopeMessage({
      role: 'user',
      text: '<pier-matter-escalation-alert>\nEscalation notice\n</pier-matter-escalation-alert>',
    }),
    true,
  );
  assert.equal(
    isSyntheticUserEnvelopeMessage({
      role: 'user',
      text: '<pier-intake-wakeup kind="coordinator">\ncheck\n</pier-intake-wakeup>',
    }),
    true,
  );
  assert.equal(
    isSyntheticUserEnvelopeMessage({
      role: 'user',
      text: '确认按方案 A 执行\n\n<pier-matter>\nmatter=Platform\n</pier-matter>',
    }),
    false,
  );
  assert.equal(
    isSyntheticUserEnvelopeMessage({
      role: 'user',
      text: '刚才那条 <pier-matter-events> 报错我已经修好了',
    }),
    false,
  );
  assert.equal(isSyntheticUserEnvelopeMessage({ role: 'assistant', text: peerEnvelope }), false);

  const messages: Message[] = [
    { id: 'u1', role: 'user', text: 'first', turnId: 't1', operationId: 'op-1' },
    { id: 'a1', role: 'assistant', text: 'first reply', turnId: 't1' },
    { id: 'u2', role: 'user', text: 'confirm', turnId: 't2', operationId: 'op-2' },
    { id: 'a2c', role: 'assistant', text: 'working...', turnId: 't3' },
    { id: 'a2f', role: 'assistant', text: '收到确认', turnId: 't3' },
    { id: 'a3', role: 'assistant', text: 'spontaneous follow-up', turnId: 't4' },
  ];
  const trigT3 = extractTurnTriggerUserMessages(messages, 't3');
  assert.deepEqual(
    trigT3.map((m) => m.id),
    ['u2'],
  );
  assert.deepEqual(extractTriggerRequestIds(trigT3), ['op-2']);
  assert.deepEqual(extractTurnTriggerUserMessages(messages, 't4'), []);
  assert.deepEqual(
    extractTurnTriggerUserMessages(messages, 't1').map((m) => m.id),
    ['u1'],
  );

  // Explicit fallback reasons in resolveActiveManagedParentLead
  const capAll = makeCaptain({ id: 'cap-all' });
  const capChildOnly = makeCaptain({
    id: 'cap-child-only',
    scope: {
      kind: 'groups',
      groupIds: ['m-child'],
      includeDescendants: true,
      excludeGroupIds: [],
      isolatedGroupIds: [],
    },
  });
  const topology = new Map<string, SessionTopologyInfo>([
    [
      's-parent',
      { groupId: 'm-parent', groupTitle: '父事项', role: 'lead', isManagedChild: false },
    ],
    [
      's-child',
      {
        groupId: 'm-child',
        groupTitle: '子事项',
        ancestorGroupIds: ['m-parent'],
        role: 'lead',
        isManagedChild: false,
      },
    ],
  ]);

  const topLevel = await resolveActiveManagedParentLead({
    sessionId: 's-parent',
    ancestorGroupIds: [],
    ownerTopology: topology,
    ownerCaptains: [capAll],
    winnerCaptainId: 'cap-all',
  });
  assert.deepEqual(topLevel, { deferred: false, fallbackReason: 'top_level_matter' });

  const noParentLead = await resolveActiveManagedParentLead({
    sessionId: 's-child',
    ancestorGroupIds: ['m-missing-lead'],
    ownerTopology: topology,
    ownerCaptains: [capAll],
    winnerCaptainId: 'cap-all',
  });
  assert.deepEqual(noParentLead, { deferred: false, fallbackReason: 'no_active_parent_lead' });

  const outsideScope = await resolveActiveManagedParentLead({
    sessionId: 's-child',
    ancestorGroupIds: ['m-parent'],
    ownerTopology: topology,
    ownerCaptains: [capChildOnly],
    winnerCaptainId: 'cap-child-only',
  });
  assert.deepEqual(outsideScope, {
    deferred: false,
    fallbackReason: 'parent_outside_captain_scope',
  });

  const inactiveParent = await resolveActiveManagedParentLead({
    sessionId: 's-child',
    ancestorGroupIds: ['m-parent'],
    ownerTopology: topology,
    ownerCaptains: [capAll],
    winnerCaptainId: 'cap-all',
    verifyActiveMatters: async () => new Map(),
  });
  assert.deepEqual(inactiveParent, {
    deferred: false,
    fallbackReason: 'parent_unreadable_or_inactive',
  });

  const coordinatorUnavailable = await resolveActiveManagedParentLead({
    sessionId: 's-child',
    ancestorGroupIds: ['m-parent'],
    ownerTopology: topology,
    ownerCaptains: [capAll],
    winnerCaptainId: 'cap-all',
    verifyActiveMatters: async () =>
      new Map([
        ['m-parent', { matterId: 'm-parent', title: '父事项', hasActiveCoordinator: false }],
      ]),
  });
  assert.deepEqual(coordinatorUnavailable, {
    deferred: false,
    fallbackReason: 'no_active_parent_lead',
  });

  const activeParent = await resolveActiveManagedParentLead({
    sessionId: 's-child',
    ancestorGroupIds: ['m-parent'],
    ownerTopology: topology,
    ownerCaptains: [capAll],
    winnerCaptainId: 'cap-all',
    verifyActiveMatters: async () =>
      new Map([
        [
          'm-parent',
          {
            matterId: 'm-parent',
            title: '父事项',
            hasActiveCoordinator: true,
            activeCoordinatorSessionId: 's-parent',
          },
        ],
      ]),
  });
  assert.deepEqual(activeParent, {
    deferred: true,
    parentMatterId: 'm-parent',
    parentMatterTitle: '父事项',
    parentLeadSessionId: 's-parent',
  });
});

test('evaluateOpenItemExternalResolution ignores synthetic system/peer user envelopes while honoring real human replies', () => {
  const peerMsg = formatPeerMessageEnvelope('子会话上报进展', {
    fromSessionId: 'codex.src.child-1',
    replyMode: 'none',
  });
  const baseAssistant: Message = {
    id: 'a-1',
    role: 'assistant',
    text: '选方案 A 还是方案 B？',
    turnId: 'turn-1',
    at: '2027-01-01T01:16:05.000Z',
  };

  for (const syntheticText of [
    '<pier-matter-events>\n[delegation.completed] del-965c8075\n</pier-matter-events>',
    peerMsg,
    '<pier-matter-escalation-alert>\nattention\n</pier-matter-escalation-alert>',
  ]) {
    assert.equal(
      evaluateOpenItemExternalResolution({
        item: makeItem(),
        detail: makeDetail(
          [
            baseAssistant,
            {
              id: 'u-sys',
              role: 'user',
              text: syntheticText,
              turnId: 'turn-2',
              at: '2027-01-01T01:17:07.000Z',
            },
          ],
          [
            { id: 'turn-1', status: 'completed' },
            { id: 'turn-2', status: 'running' },
          ],
        ),
      }),
      undefined,
    );

    assert.equal(
      evaluateOpenItemExternalResolution({
        item: makeItem({ sourceKind: 'escalation', sourceTurnId: 'escalation:del-1:1' }),
        detail: makeDetail([
          {
            id: 'u-sys',
            role: 'user',
            text: syntheticText,
            turnId: 'turn-2',
            at: '2027-01-01T01:17:07.000Z',
          },
        ]),
      }),
      undefined,
    );

    const afterSysTurn = evaluateOpenItemExternalResolution({
      item: makeItem(),
      detail: makeDetail(
        [
          baseAssistant,
          {
            id: 'u-sys',
            role: 'user',
            text: syntheticText,
            turnId: 'turn-2',
            at: '2027-01-01T01:17:07.000Z',
          },
          {
            id: 'a-2',
            role: 'assistant',
            text: '回调已消化，当前无异常。',
            turnId: 'turn-2',
            at: '2027-01-01T01:17:09.000Z',
          },
        ],
        [
          { id: 'turn-1', status: 'completed' },
          { id: 'turn-2', status: 'completed' },
        ],
      ),
    });
    assert.equal(
      afterSysTurn,
      undefined,
      'synthetic system/peer/route turn MUST NOT auto-supersede an unanswered decision card',
    );
  }

  const afterHumanReply = evaluateOpenItemExternalResolution({
    item: makeItem(),
    detail: makeDetail(
      [
        baseAssistant,
        {
          id: 'u-sys',
          role: 'user',
          text: '<pier-matter-events>\n[delegation.completed] del-1\n</pier-matter-events>',
          turnId: 'turn-2',
          at: '2027-01-01T01:17:07.000Z',
        },
        {
          id: 'u-human',
          role: 'user',
          text: '确认按方案 A 执行',
          turnId: 'turn-3',
          at: '2027-01-01T01:18:00.000Z',
        },
      ],
      [
        { id: 'turn-1', status: 'completed' },
        { id: 'turn-2', status: 'completed' },
        { id: 'turn-3', status: 'running' },
      ],
    ),
  });
  assert.equal(afterHumanReply?.state, 'resolved_externally');
  assert.equal(afterHumanReply?.reason, 'auto_close:user_replied_in_origin');
});

async function runReplyEchoAcrossRestartSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-echo-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new LineageTestAdapter();
  const lead = adapter.addSession('Platform Daily主控', dir);
  const captainId = 'cap-echo';
  let pubLead = '';

  const hub1 = await startCaptainV2Hub({ dir, adapter, pglite });
  let replyReqId1 = '';
  try {
    const catalog = (
      await hub1.app.inject({ method: 'GET', url: '/api/sessions', headers: hub1.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    pubLead = catalog.find((s) => s.nativeId === lead.id)!.id;

    const mRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub1.adminHeaders,
      payload: { title: 'Platform Daily', summary: '日常研发治理', coordinatorSessionId: pubLead },
    });
    assert.equal(mRes.statusCode, 200, mRes.body);

    const startRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub1.adminHeaders,
      payload: {
        id: captainId,
        name: '回声防线船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);

    const t1 = adapter.failTurn(lead.id, OPTION_DECISION_PROMPT, 'turn-orig-1', {
      kind: 'unknown',
      detail: 'rollout check interrupted',
      retryable: true,
    });
    await hub1.events.queueNative(pubLead, { type: 'turn.failed', turnId: t1 });
    await hub1.events.publishNative();

    const boot1 = await waitForCondition(async () => {
      const body = (
        await hub1.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub1.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.length === 1 ? body : undefined;
    });
    const d1 = boot1.decisions[0]!;
    assert.equal(d1.options.length, 2);

    replyReqId1 = randomUUID();
    const decideRes = await hub1.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${d1.id}/decide`,
      headers: hub1.adminHeaders,
      payload: { optionId: d1.options[0]!.id, requestId: replyReqId1 },
    });
    assert.equal(decideRes.statusCode, 200, decideRes.body);
  } finally {
    await hub1.close();
  }

  // Fresh restarted Daemon instance (zero in-memory state).
  const hub2 = await startCaptainV2Hub({ dir, adapter, pglite });
  try {
    const digestBefore = (
      await hub2.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
        headers: hub2.adminHeaders,
      })
    ).json<CaptainBootstrapResponse>().digest.entries.length;

    const echoTurn = adapter.completeTurn(
      lead.id,
      '选 方案 A 还是 方案 B？已按你的确认记录方案，18:02 准时执行。',
      'turn-echo-after-restart',
    );
    await hub2.events.queueNative(pubLead, { type: 'turn.completed', turnId: echoTurn });
    await hub2.events.publishNative();

    const bootAfterEcho = await waitForCondition(async () => {
      const body = (
        await hub2.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub2.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.digest.entries.length > digestBefore ? body : undefined;
    });
    assert.equal(
      bootAfterEcho.decisions.length,
      0,
      `${backend}: reply echo after restart must be suppressed into digest`,
    );

    // Control check: non-L0 prose NEVER pops inbox even without reply echo; L0 failure surfaces normally.
    adapter.injectUserMessage(lead.id, '重新帮我确认下发布方案', {
      operationId: randomUUID(),
      turnId: 'turn-non-echo-u',
    });
    const nonEchoProse = adapter.completeTurn(
      lead.id,
      '选 方案 A 还是 方案 B？请再次确认当前灰度方向。',
      'turn-non-echo-prose',
    );
    await hub2.events.queueNative(pubLead, { type: 'turn.completed', turnId: nonEchoProse });
    await hub2.events.publishNative();
    const digestAfterProse = await waitForCondition(async () => {
      const body = (
        await hub2.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub2.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.digest.entries.some((e) => e.summary.includes('灰度方向')) ? body : undefined;
    });
    assert.equal(digestAfterProse.decisions.length, 0, 'non-L0 prose must never pop Needs Me');

    const nonEchoFail = adapter.failTurn(lead.id, '再次执行失败中断。', 'turn-non-echo-fail', {
      kind: 'unknown',
      detail: 'second failure',
      retryable: true,
    });
    await hub2.events.queueNative(pubLead, { type: 'turn.failed', turnId: nonEchoFail });
    await hub2.events.publishNative();

    const bootNonEcho = await waitForCondition(async () => {
      const body = (
        await hub2.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub2.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.length === 1 ? body : undefined;
    });
    const d2 = bootNonEcho.decisions[0]!;

    // sourceMessageId-only runtime echo is caught, while L0 approval gate remains exempt.
    adapter.sendIdentityMode = 'sourceMessageId';
    const replyReqId2 = randomUUID();
    const decideRes2 = await hub2.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${d2.id}/decide`,
      headers: hub2.adminHeaders,
      payload: { optionId: d2.options[0]!.id, requestId: replyReqId2 },
    });
    assert.equal(decideRes2.statusCode, 200, decideRes2.body);

    const digestBefore2 = bootNonEcho.digest.entries.length;
    const echoTurn2 = adapter.completeTurn(
      lead.id,
      '选 方案 A 还是 方案 B？已按指示准备执行中。',
      'turn-echo-source-msg-id',
    );
    await hub2.events.queueNative(pubLead, { type: 'turn.completed', turnId: echoTurn2 });
    await hub2.events.publishNative();

    await waitForCondition(async () => {
      const body = (
        await hub2.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub2.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.digest.entries.length > digestBefore2 ? body : undefined;
    });

    adapter.setWaitingApproval(lead.id, {
      key: 'appr-echo-exempt-1',
      title: '执行生产灰度切换脚本',
      description: 'pnpm rollout:prod --phase=1',
      choices: ['accept', 'decline'],
    });
    const dAppr = await adapter.read(lead.id);
    dAppr.session.id = pubLead;
    await hub2.events.detail(dAppr);

    const bootAfterL0 = await waitForCondition(async () => {
      const body = (
        await hub2.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub2.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.some((c) => c.sourceKind === 'approval') ? body : undefined;
    });
    assert.equal(bootAfterL0.decisions.length, 1);
    assert.equal(bootAfterL0.decisions[0]!.sourceKind, 'approval');
    assert.equal(bootAfterL0.decisions[0]!.severity, 'urgent');
  } finally {
    await hub2.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain v2 persistent reply_request_id echo gate survives restart and exempts L0 gates (SQLite)', async () => {
  await runReplyEchoAcrossRestartSuite('sqlite');
});

test('Captain v2 persistent reply_request_id echo gate survives restart and exempts L0 gates (PostgreSQL / PGlite)', async () => {
  await runReplyEchoAcrossRestartSuite('postgres');
});

/**
 * Entry-layer hierarchy gating E2E suite (SQLite + PostgreSQL/PGlite):
 * 1. Top-level matter L1 decision & delegation.escalated -> open inbox normally.
 * 2. Child matter under active managed parent lead -> even full "方案 A vs 方案 B" L1 &
 *    live/startup-attention delegation.escalated defer to digest (`child_deferred_to_active_parent`),
 *    open inbox = 0; parent's own decision request surfaces cleanly as 1 open card.
 * 3. Multi-level nesting (grandchild -> child -> top active parent) defers upward along ancestorGroupIds
 *    even when the intermediate child loses its active coordinator.
 * 4. Child L0 physical gates (approval / input) stay exempt and never deadlock.
 */
async function runEntryHierarchyGatingSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-hierarchy-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new LineageTestAdapter();
  const topSoloLead = adapter.addSession('顶层独立主控', dir);
  const topSoloWorker = adapter.addSession('顶层独立子工', dir);
  const parentLead = adapter.addSession('Platform × Gateway 联合主控', dir);
  const childLead = adapter.addSession('Platform Daily主控', dir);
  const childWorker = adapter.addSession('Platform Daily子工', dir);
  const grandChildLead = adapter.addSession('热点拆表孙主控', dir);
  const captainId = 'cap-hierarchy';

  let pubTopSolo = '';
  let pubTopWorker = '';
  let pubParent = '';
  let pubChild = '';
  let pubChildWorker = '';
  let pubGrandChild = '';
  let topSoloMatterId = '';
  let parentMatterId = '';
  let childMatterId = '';

  const hub1 = await startCaptainV2Hub({ dir, adapter, pglite });
  try {
    const catalog = (
      await hub1.app.inject({ method: 'GET', url: '/api/sessions', headers: hub1.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    pubTopSolo = catalog.find((s) => s.nativeId === topSoloLead.id)!.id;
    pubTopWorker = catalog.find((s) => s.nativeId === topSoloWorker.id)!.id;
    pubParent = catalog.find((s) => s.nativeId === parentLead.id)!.id;
    pubChild = catalog.find((s) => s.nativeId === childLead.id)!.id;
    pubChildWorker = catalog.find((s) => s.nativeId === childWorker.id)!.id;
    pubGrandChild = catalog.find((s) => s.nativeId === grandChildLead.id)!.id;

    // 1) Top-level standalone matter
    const topRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub1.adminHeaders,
      payload: { title: '顶层独立事项', summary: '无父事项', coordinatorSessionId: pubTopSolo },
    });
    assert.equal(topRes.statusCode, 200, topRes.body);
    topSoloMatterId = (topRes.json() as { matter: { id: string } }).matter.id;

    // 2) 3-level hierarchy: parent -> child -> grandchild
    const parentRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub1.adminHeaders,
      payload: {
        title: 'Platform × Gateway',
        summary: '顶层活跃父事项',
        coordinatorSessionId: pubParent,
      },
    });
    assert.equal(parentRes.statusCode, 200, parentRes.body);
    parentMatterId = (parentRes.json() as { matter: { id: string } }).matter.id;

    const childRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub1.adminHeaders,
      payload: {
        title: 'Platform Daily',
        summary: '二级子事项',
        parentId: parentMatterId,
        coordinatorSessionId: pubChild,
      },
    });
    assert.equal(childRes.statusCode, 200, childRes.body);
    childMatterId = (childRes.json() as { matter: { id: string } }).matter.id;

    const grandRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub1.adminHeaders,
      payload: {
        title: '热点拆表',
        summary: '三级孙事项',
        parentId: childMatterId,
        coordinatorSessionId: pubGrandChild,
      },
    });
    assert.equal(grandRes.statusCode, 200, grandRes.body);

    const startRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub1.adminHeaders,
      payload: {
        id: captainId,
        name: '层级收口船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);

    // --- Check 1: Top-level non-L0 prose stays in digest (0 direct popup), while L0 failure & delegation.escalated enter open inbox normally ---
    const tTopNonL0 = adapter.completeTurn(
      topSoloLead.id,
      OPTION_DECISION_PROMPT,
      'turn-top-nonl0',
    );
    await hub1.events.queueNative(pubTopSolo, { type: 'turn.completed', turnId: tTopNonL0 });
    await hub1.events.publishNative();
    await waitForCondition(async () => {
      const body = (
        await hub1.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub1.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.digest.entries.some((e) => e.matterId === topSoloMatterId) ? body : undefined;
    });
    assert.equal(
      (
        await hub1.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub1.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>().decisions.length,
      0,
      'non-L0 prose must NOT directly enter open inbox',
    );

    const tTopL0Fail = adapter.failTurn(
      topSoloLead.id,
      '顶层任务执行失败中断',
      'turn-top-l0-fail',
      {
        kind: 'unknown',
        detail: 'top-level failure',
        retryable: true,
      },
    );
    await hub1.events.queueNative(pubTopSolo, { type: 'turn.failed', turnId: tTopL0Fail });
    await hub1.events.publishNative();

    const delTopRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: hub1.adminHeaders,
      payload: {
        matterId: topSoloMatterId,
        supervisorSessionId: pubTopSolo,
        childSessionId: pubTopWorker,
        goal: '顶层发布验收',
      },
    });
    assert.equal(delTopRes.statusCode, 200, delTopRes.body);
    const delTopId = (delTopRes.json() as { id: string }).id;
    const escTopRes = await hub1.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${delTopId}/escalate`,
      headers: hub1.adminHeaders,
      payload: { reason: '顶层委托需人工拍板', toHuman: true },
    });
    assert.equal(escTopRes.statusCode, 200, escTopRes.body);

    const bootTop = await waitForCondition(async () => {
      const body = (
        await hub1.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub1.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      const kinds = new Set(body.decisions.map((d) => d.sourceKind));
      return kinds.has('failed') && kinds.has('escalation') ? body : undefined;
    });
    assert.equal(
      bootTop.decisions.length,
      2,
      `${backend}: top-level L0 failed + escalation both surface`,
    );

    // Dismiss top-level items so open inbox starts at 0 for hierarchy tests
    for (const card of bootTop.decisions) {
      const res = await hub1.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/inbox/${card.id}/dismiss`,
        headers: hub1.adminHeaders,
        payload: { expectedVersion: 1 },
      });
      assert.equal(res.statusCode, 200, res.body);
    }

    // --- Check 2: Child with active managed parent -> L1 "方案 A vs 方案 B" & live escalation defer to digest, open = 0 ---
    const digestCountBeforeChild = (
      await hub1.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
        headers: hub1.adminHeaders,
      })
    ).json<CaptainBootstrapResponse>().digest.entries.length;

    const tChildL1 = adapter.completeTurn(
      childLead.id,
      OPTION_DECISION_PROMPT,
      'turn-child-l1-defer',
    );
    await hub1.events.queueNative(pubChild, { type: 'turn.completed', turnId: tChildL1 });
    await hub1.events.publishNative();

    const bootAfterChildL1 = await waitForCondition(async () => {
      const body = (
        await hub1.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub1.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.digest.entries.length > digestCountBeforeChild ? body : undefined;
    });
    assert.equal(
      bootAfterChildL1.decisions.length,
      0,
      `${backend}: child L1 tradeoff MUST defer at entry layer (open = 0)`,
    );
    const deferredL1Event = hub1.emittedEvents.find(
      (ev) =>
        ev.type === 'plugin.captain.digest.ready' &&
        ev.sessionId === pubChild &&
        ev.payload?.triageReason === CHILD_DEFERRED_TO_ACTIVE_PARENT_REASON,
    );
    assert.ok(deferredL1Event, 'digest.ready must record child_deferred_to_active_parent');
    assert.equal(deferredL1Event.payload?.deferredToParentMatterId, parentMatterId);

    // Child delegation.escalated (needs-human) ALSO defers at entry layer (live event)
    const digestBeforeEsc = bootAfterChildL1.digest.entries.length;
    const delChildRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: hub1.adminHeaders,
      payload: {
        matterId: childMatterId,
        supervisorSessionId: pubChild,
        childSessionId: pubChildWorker,
        goal: '子事项灰度核验',
      },
    });
    assert.equal(delChildRes.statusCode, 200, delChildRes.body);
    const delChildId = (delChildRes.json() as { id: string }).id;
    const escChildRes = await hub1.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${delChildId}/escalate`,
      headers: hub1.adminHeaders,
      payload: { reason: '子事项委托升级，应交由父主控消化', toHuman: true },
    });
    assert.equal(escChildRes.statusCode, 200, escChildRes.body);

    const bootAfterChildEsc = await waitForCondition(async () => {
      const body = (
        await hub1.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub1.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.digest.entries.length > digestBeforeEsc ? body : undefined;
    });
    assert.equal(
      bootAfterChildEsc.decisions.length,
      0,
      `${backend}: child live delegation.escalated MUST defer at entry layer (open = 0)`,
    );

    // --- Check 3: Multi-level nesting (grandchild -> child -> active parent) ---
    const digestBeforeGrand1 = bootAfterChildEsc.digest.entries.length;
    const tGrand1 = adapter.completeTurn(grandChildLead.id, OPTION_DECISION_PROMPT, 'turn-grand-1');
    await hub1.events.queueNative(pubGrandChild, { type: 'turn.completed', turnId: tGrand1 });
    await hub1.events.publishNative();

    const bootAfterGrand1 = await waitForCondition(async () => {
      const body = (
        await hub1.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub1.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.digest.entries.length > digestBeforeGrand1 ? body : undefined;
    });
    assert.equal(bootAfterGrand1.decisions.length, 0);
    const grand1Ev = hub1.emittedEvents.findLast(
      (ev) => ev.type === 'plugin.captain.digest.ready' && ev.sessionId === pubGrandChild,
    );
    assert.equal(grand1Ev?.payload?.triageReason, CHILD_DEFERRED_TO_ACTIVE_PARENT_REASON);
    assert.equal(
      grand1Ev?.payload?.deferredToParentMatterId,
      childMatterId,
      'grandchild defers first to nearest active parent (childMatterId)',
    );

    // Now demote intermediate childLead to member so childMatter has NO active coordinator,
    // while top-level parentMatter STILL has active parentLead -> grandchild must defer upward to parentMatter!
    const demoteChildRes = await hub1.app.inject({
      method: 'POST',
      url: `/api/matters/${childMatterId}/sessions`,
      headers: hub1.adminHeaders,
      payload: { sessionId: pubChild, role: 'member' },
    });
    assert.equal(demoteChildRes.statusCode, 200, demoteChildRes.body);

    const digestBeforeGrand2 = bootAfterGrand1.digest.entries.length;
    const tGrand2 = adapter.completeTurn(grandChildLead.id, OPTION_DECISION_PROMPT, 'turn-grand-2');
    await hub1.events.queueNative(pubGrandChild, { type: 'turn.completed', turnId: tGrand2 });
    await hub1.events.publishNative();

    const bootAfterGrand2 = await waitForCondition(async () => {
      const body = (
        await hub1.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub1.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.digest.entries.length > digestBeforeGrand2 ? body : undefined;
    });
    assert.equal(bootAfterGrand2.decisions.length, 0);
    const grand2Ev = hub1.emittedEvents.findLast(
      (ev) => ev.type === 'plugin.captain.digest.ready' && ev.sessionId === pubGrandChild,
    );
    assert.equal(grand2Ev?.payload?.triageReason, CHILD_DEFERRED_TO_ACTIVE_PARENT_REASON);
    assert.equal(
      grand2Ev?.payload?.deferredToParentMatterId,
      parentMatterId,
      'when intermediate child loses lead, grandchild defers upward along ancestorGroupIds to active grandparent',
    );

    // Restore childLead as coordinator for startup catch-up check below
    await hub1.app.inject({
      method: 'POST',
      url: `/api/matters/${childMatterId}/sessions`,
      headers: hub1.adminHeaders,
      payload: { sessionId: pubChild, role: 'coordinator' },
    });

    // --- Check 4: Child L0 physical approval gate remains exempt (no deadlock!) ---
    adapter.setWaitingApproval(childLead.id, {
      key: 'appr-child-physical-1',
      title: '读取生产灰度配置',
      description: 'tcc read prod',
      choices: ['accept', 'decline'],
    });
    const dChildAppr = await adapter.read(childLead.id);
    dChildAppr.session.id = pubChild;
    await hub1.events.detail(dChildAppr);

    const bootAfterL0 = await waitForCondition(async () => {
      const body = (
        await hub1.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub1.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.some((d) => d.sessionId === pubChild && d.sourceKind === 'approval')
        ? body
        : undefined;
    });
    assert.equal(bootAfterL0.decisions.length, 1);
    assert.equal(bootAfterL0.decisions[0]!.sourceKind, 'approval');
    assert.equal(bootAfterL0.decisions[0]!.severity, 'urgent');

    // Clear L0 approval so open = 0 before parent escalation & restart catch-up verification
    adapter.clearWaiting(childLead.id);
    const dChildClear = await adapter.read(childLead.id);
    dChildClear.session.id = pubChild;
    await hub1.events.detail(dChildClear);
    await waitForCondition(async () => {
      const body = (
        await hub1.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub1.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.length === 0 ? body : undefined;
    });
  } finally {
    await hub1.close();
  }

  // --- Check 5: Restart Hub 2 -> startup `/api/attention` catch-up MUST NOT backfill child needs-human escalation,
  //     and when parentLead itself requests a decision, parent surfaces cleanly as 1 open card! ---
  const hub2 = await startCaptainV2Hub({ dir, adapter, pglite });
  try {
    // Allow startup /api/attention reconciliation to finish
    await new Promise((r) => setTimeout(r, 250));
    const bootAfterRestart = (
      await hub2.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
        headers: hub2.adminHeaders,
      })
    ).json<CaptainBootstrapResponse>();
    assert.equal(
      bootAfterRestart.decisions.length,
      0,
      `${backend}: startup /api/attention catch-up MUST NOT create open card for child escalation under active parent`,
    );

    // Parent cannot decide alone and asks the user -> exactly 1 open parent decision card!
    const peerFromChild = formatPeerMessageEnvelope('子事项汇总两套方案请父主控拍板', {
      fromSessionId: pubChild,
      fromTitle: 'Platform Daily主控',
      fromAgent: 'codex',
      replyMode: 'none',
    });
    adapter.injectUserMessage(parentLead.id, peerFromChild, { turnId: 'turn-parent-final' });
    const tParent = adapter.failTurn(
      parentLead.id,
      '父主控汇总后执行发布前校验失败，需要用户确认处理方案。',
      'turn-parent-final',
      { kind: 'unknown', detail: 'parent pre-release validation failed', retryable: true },
    );
    await hub2.events.queueNative(pubParent, { type: 'turn.failed', turnId: tParent });
    await hub2.events.publishNative();

    const bootParent = await waitForCondition(async () => {
      const body = (
        await hub2.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub2.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.length === 1 ? body : undefined;
    });
    assert.equal(bootParent.decisions[0]!.sessionId, pubParent);
    assert.equal(bootParent.decisions[0]!.options.length, 2);
    assert.equal(bootParent.decisions[0]!.options[0]!.recommended, true);
  } finally {
    await hub2.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain v2 entry-layer hierarchy gating: top-level direct, child L1/escalation deferred (live+startup), multi-level nesting, L0 exempt (SQLite)', async () => {
  await runEntryHierarchyGatingSuite('sqlite');
});

test('Captain v2 entry-layer hierarchy gating: top-level direct, child L1/escalation deferred (live+startup), multi-level nesting, L0 exempt (PostgreSQL / PGlite)', async () => {
  await runEntryHierarchyGatingSuite('postgres');
});

/**
 * Explicit degradation boundary + defense-in-depth causal convergence suite (SQLite + PostgreSQL/PGlite):
 * - (a) Parent matter archived -> child degrades directly to open inbox (L1 + escalation).
 * - (b) Parent matter has NO active coordinator -> child degrades directly to open inbox (no drop!),
 *       and when parent coordinator subsequently activates and consolidates child peer report,
 *       defense-in-depth `peer_source_session_id` + `supersedeOpenL1InboxBySessions` supersedes child L1
 *       without harming child L0 approval or unrelated sibling L1.
 * - (c) Parent matter outside captain scope -> child degrades directly to open inbox (L1 + escalation).
 * - Out-of-order defense-in-depth (`parent -> child`) still suppresses late child L1 while exempting L0.
 */
async function runExplicitDegradationAndDefenseInDepthSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-degrade-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new LineageTestAdapter();
  // Case (a): archived parent
  const archParentLead = adapter.addSession('已归档父主控', dir);
  const archChildLead = adapter.addSession('已归档父的子主控', dir);
  const archChildWorker = adapter.addSession('已归档父的子工', dir);
  // Case (b): parent without active coordinator -> later activated for defense-in-depth supersede
  const noLeadParentSession = adapter.addSession('后激活父主控', dir);
  const childLeadB = adapter.addSession('无父主控子主控B', dir);
  const siblingLeadB = adapter.addSession('兄弟子主控B2', dir);
  const childLeadC = adapter.addSession('乱序测试子主控C', dir);
  // Case (c): parent outside captain scope
  const scopedParentLead = adapter.addSession('范围外父主控', dir);
  const scopedChildLead = adapter.addSession('范围内子主控', dir);
  const scopedChildWorker = adapter.addSession('范围内子工', dir);

  const hub = await startCaptainV2Hub({ dir, adapter, pglite });
  try {
    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const idOf = (nativeId: string) => catalog.find((s) => s.nativeId === nativeId)!.id;
    const pubArchParent = idOf(archParentLead.id);
    const pubArchChild = idOf(archChildLead.id);
    const pubArchWorker = idOf(archChildWorker.id);
    const pubNoLeadParent = idOf(noLeadParentSession.id);
    const pubChildB = idOf(childLeadB.id);
    const pubSiblingB = idOf(siblingLeadB.id);
    const pubChildC = idOf(childLeadC.id);
    const pubScopedParent = idOf(scopedParentLead.id);
    const pubScopedChild = idOf(scopedChildLead.id);
    const pubScopedWorker = idOf(scopedChildWorker.id);

    const createMatter = async (payload: Record<string, unknown>) => {
      const res = await hub.app.inject({
        method: 'POST',
        url: '/api/matters/bootstrap',
        headers: hub.adminHeaders,
        payload,
      });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json() as { matter: { id: string } }).matter.id;
    };

    // Case (a): parent archived after child created
    const archParentId = await createMatter({
      title: '归档父事项',
      summary: '即将归档',
      coordinatorSessionId: pubArchParent,
    });
    const archChildId = await createMatter({
      title: '归档父的子事项',
      summary: '应显式降级',
      parentId: archParentId,
      coordinatorSessionId: pubArchChild,
    });
    const archiveRes = await hub.app.inject({
      method: 'PATCH',
      url: `/api/matters/${archParentId}`,
      headers: hub.adminHeaders,
      payload: { status: 'archived' },
    });
    assert.equal(archiveRes.statusCode, 200, archiveRes.body);

    // Case (b): parent exists & active, initially has NO active coordinator (demoted to member)
    const noLeadParentId = await createMatter({
      title: '无主控父事项',
      summary: '主控暂离',
      coordinatorSessionId: pubNoLeadParent,
    });
    const demoteRes = await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${noLeadParentId}/sessions`,
      headers: hub.adminHeaders,
      payload: { sessionId: pubNoLeadParent, role: 'member' },
    });
    assert.equal(demoteRes.statusCode, 200, demoteRes.body);

    await createMatter({
      title: '子事项B',
      summary: '降级入箱后由父接班收敛',
      parentId: noLeadParentId,
      coordinatorSessionId: pubChildB,
    });
    await createMatter({
      title: '兄弟子事项B2',
      summary: '独立阻塞不被误杀',
      parentId: noLeadParentId,
      coordinatorSessionId: pubSiblingB,
    });
    await createMatter({
      title: '子事项C',
      summary: '乱序纵深测试',
      parentId: noLeadParentId,
      coordinatorSessionId: pubChildC,
    });

    // Case (c): active parent with active lead, outside scoped captain
    const scopedParentId = await createMatter({
      title: '范围外父事项',
      summary: '不在专职船长范围',
      coordinatorSessionId: pubScopedParent,
    });
    const scopedChildId = await createMatter({
      title: '范围内子事项',
      summary: '专职船长仅纳管子事项',
      parentId: scopedParentId,
      coordinatorSessionId: pubScopedChild,
    });

    // Start 2 captains:
    // - `cap-child-scope` explicitly scoped ONLY to `scopedChildId` (parent is outside its scope!)
    // - `cap-main` catch-all for Case (a) and Case (b)
    const startScoped = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-child-scope',
        name: '子事项专职船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
        scope: {
          kind: 'groups',
          groupIds: [scopedChildId],
          includeDescendants: true,
          excludeGroupIds: [],
          isolatedGroupIds: [],
        },
      },
    });
    assert.equal(startScoped.statusCode, 200, startScoped.body);

    const startMain = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-main',
        name: '主船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startMain.statusCode, 200, startMain.body);

    // --- Verify (a): Archived parent -> child L1 & delegation.escalated degrade directly to open inbox ---
    const tArchL1 = adapter.completeTurn(archChildLead.id, OPTION_DECISION_PROMPT, 'turn-arch-l1');
    // Explicit user whitelist policy (`action: 'decision'`) for degradation & defense-in-depth consolidation checks
    for (const capId of ['cap-main', 'cap-child-scope']) {
      const polRes = await hub.app.inject({
        method: 'POST',
        url: '/api/plugins/captain/ops/policies',
        headers: hub.adminHeaders,
        payload: {
          captainId: capId,
          patternKind: 'keyword',
          patternValue: '方案 A',
          action: 'decision',
          scope: 'global',
        },
      });
      assert.equal(polRes.statusCode, 200, polRes.body);
    }

    await hub.events.queueNative(pubArchChild, { type: 'turn.completed', turnId: tArchL1 });
    await hub.events.publishNative();

    const delArch = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: hub.adminHeaders,
      payload: {
        matterId: archChildId,
        supervisorSessionId: pubArchChild,
        childSessionId: pubArchWorker,
        goal: '归档父子委托验收',
      },
    });
    assert.equal(delArch.statusCode, 200, delArch.body);
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${(delArch.json() as { id: string }).id}/escalate`,
      headers: hub.adminHeaders,
      payload: { reason: '父已归档，子升级需直达船长', toHuman: true },
    });

    await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-main',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      const archItems = body.decisions.filter((d) => d.sessionId === pubArchChild);
      return archItems.length === 2 ? archItems : undefined;
    });

    // --- Verify (c): Parent outside captain scope -> child L1 & escalation degrade to cap-child-scope ---
    const tScopedL1 = adapter.completeTurn(
      scopedChildLead.id,
      OPTION_DECISION_PROMPT,
      'turn-scoped-l1',
    );
    await hub.events.queueNative(pubScopedChild, { type: 'turn.completed', turnId: tScopedL1 });
    await hub.events.publishNative();

    const delScoped = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: hub.adminHeaders,
      payload: {
        matterId: scopedChildId,
        supervisorSessionId: pubScopedChild,
        childSessionId: pubScopedWorker,
        goal: '范围外父子委托验收',
      },
    });
    assert.equal(delScoped.statusCode, 200, delScoped.body);
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${(delScoped.json() as { id: string }).id}/escalate`,
      headers: hub.adminHeaders,
      payload: { reason: '父不在当前船长纳管范围，直达专职船长', toHuman: true },
    });

    const bootScoped = await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-child-scope',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.length === 2 ? body : undefined;
    });
    assert.deepEqual(
      new Set(bootScoped.decisions.map((d) => d.sourceKind)),
      new Set(['triage', 'escalation']),
      `${backend}: child whose parent is outside captain scope degrades directly to open inbox`,
    );

    // --- Verify (b): Parent has NO active coordinator -> childB & siblingB degrade directly to open inbox,
    //     then parent coordinator activates and consolidates childB via defense-in-depth supersede! ---
    const tChildBL1 = adapter.completeTurn(
      childLeadB.id,
      OPTION_DECISION_PROMPT,
      'turn-child-b-l1',
    );
    const tSiblingBL1 = adapter.completeTurn(
      siblingLeadB.id,
      '兄弟事项策略：\n- **方案 A（推荐）**：10% 灰度\n- **方案 B**：全量\n选方案 A 还是方案 B？',
      'turn-sib-b-l1',
    );
    await hub.events.queueNative(pubChildB, { type: 'turn.completed', turnId: tChildBL1 });
    await hub.events.queueNative(pubSiblingB, { type: 'turn.completed', turnId: tSiblingBL1 });
    await hub.events.publishNative();

    await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-main',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      const hasB = body.decisions.some(
        (d) => d.sessionId === pubChildB && d.sourceKind === 'triage',
      );
      const hasSib = body.decisions.some((d) => d.sessionId === pubSiblingB);
      return hasB && hasSib ? body : undefined;
    });

    // Also open an L0 approval on childLeadB to confirm zero collateral damage on supersede
    adapter.setWaitingApproval(childLeadB.id, {
      key: 'appr-child-b-l0',
      title: '读取受保护表',
      description: 'tcc read',
      choices: ['accept', 'decline'],
    });
    const dBAppr = await adapter.read(childLeadB.id);
    dBAppr.session.id = pubChildB;
    await hub.events.detail(dBAppr);

    const bootBeforeActivate = await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-main',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.some((d) => d.sessionId === pubChildB && d.sourceKind === 'approval')
        ? body
        : undefined;
    });
    const childBL1 = bootBeforeActivate.decisions.find(
      (d) => d.sessionId === pubChildB && d.sourceKind === 'triage',
    )!;
    const childBL0 = bootBeforeActivate.decisions.find(
      (d) => d.sessionId === pubChildB && d.sourceKind === 'approval',
    )!;
    const siblingBL1 = bootBeforeActivate.decisions.find((d) => d.sessionId === pubSiblingB)!;
    assert.ok(childBL1.triageReason?.startsWith('policy:'));

    // Now parent coordinator activates and receives peer report from childB -> produces P1
    const promoteRes = await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${noLeadParentId}/sessions`,
      headers: hub.adminHeaders,
      payload: { sessionId: pubNoLeadParent, role: 'coordinator' },
    });
    assert.equal(promoteRes.statusCode, 200, promoteRes.body);

    adapter.injectUserMessage(
      noLeadParentSession.id,
      formatPeerMessageEnvelope('子事项 B 上报方案取舍请父主控汇总拍板', {
        fromSessionId: pubChildB,
        fromTitle: '无父主控子主控B',
        replyMode: 'none',
      }),
      { turnId: 'turn-parent-b-p1' },
    );
    const tParentP1 = adapter.completeTurn(
      noLeadParentSession.id,
      OPTION_DECISION_PROMPT,
      'turn-parent-b-p1',
    );
    await hub.events.queueNative(pubNoLeadParent, { type: 'turn.completed', turnId: tParentP1 });
    await hub.events.publishNative();

    const bootAfterP1 = await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-main',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      const hasP1 = body.decisions.some((d) => d.sessionId === pubNoLeadParent);
      const childBL1Superseded = !body.decisions.some((d) => d.id === childBL1.id);
      return hasP1 && childBL1Superseded ? body : undefined;
    });
    const p1 = bootAfterP1.decisions.find((d) => d.sessionId === pubNoLeadParent)!;
    assert.ok(
      bootAfterP1.decisions.some((d) => d.id === childBL0.id),
      'child L0 preserved',
    );
    assert.ok(
      bootAfterP1.decisions.some((d) => d.id === siblingBL1.id),
      'sibling L1 preserved',
    );

    const [openInbox, supInbox] = await Promise.all([
      hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/inbox?captainId=cap-main&state=open',
        headers: hub.adminHeaders,
      }),
      hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/inbox?captainId=cap-main&state=superseded',
        headers: hub.adminHeaders,
      }),
    ]);
    assert.equal(
      openInbox.json<{ items: CaptainInboxItem[] }>().items.find((i) => i.id === p1.id)
        ?.peerSourceSessionId,
      pubChildB,
    );
    const supChild = supInbox
      .json<{ items: CaptainInboxItem[] }>()
      .items.find((i) => i.id === childBL1.id)!;
    assert.equal(supChild.supersededByItemId, p1.id);
    assert.equal(supChild.closeReason, SUPERSEDED_BY_PARENT_CLOSE_REASON);
    assert.ok(supChild.triageReason?.startsWith('policy:'));

    // Out-of-order defense-in-depth: parent emits P2 sourced from childC, then parent temporarily loses
    // active coordinator, yet late-arriving childC L1 is STILL caught by `peer_source_session_id`!
    adapter.injectUserMessage(
      noLeadParentSession.id,
      formatPeerMessageEnvelope('子事项 C 上报两套方案请拍板', {
        fromSessionId: pubChildC,
        fromTitle: '乱序测试子主控C',
        replyMode: 'none',
      }),
      { turnId: 'turn-parent-p2' },
    );
    const tParentP2 = adapter.completeTurn(
      noLeadParentSession.id,
      '子事项 C 汇总：\n- **方案 A（推荐）**：扩至 50%\n- **方案 B**：维持 10%\n选方案 A 还是方案 B？',
      'turn-parent-p2',
    );
    await hub.events.queueNative(pubNoLeadParent, { type: 'turn.completed', turnId: tParentP2 });
    await hub.events.publishNative();

    const bootAfterP2 = await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-main',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.some((d) => d.sessionId === pubNoLeadParent && d.id !== p1.id)
        ? body
        : undefined;
    });

    // Demote parent again so entry-layer gating degrades, proving the secondary `peer_source_session_id` guard works!
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${noLeadParentId}/sessions`,
      headers: hub.adminHeaders,
      payload: { sessionId: pubNoLeadParent, role: 'member' },
    });

    const digestBeforeLateC = bootAfterP2.digest.entries.length;
    const openBeforeLateC = bootAfterP2.decisions.length;
    const tLateC = adapter.completeTurn(childLeadC.id, OPTION_DECISION_PROMPT, 'turn-late-c');
    await hub.events.queueNative(pubChildC, { type: 'turn.completed', turnId: tLateC });
    await hub.events.publishNative();

    const bootAfterLateC = await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-main',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.digest.entries.length > digestBeforeLateC ? body : undefined;
    });
    assert.equal(bootAfterLateC.decisions.length, openBeforeLateC);
    assert.equal(
      bootAfterLateC.decisions.some((d) => d.sessionId === pubChildC),
      false,
    );
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain v2 explicit degradation boundaries (archived parent, no active lead, out-of-scope parent) + defense-in-depth causal convergence (SQLite)', async () => {
  await runExplicitDegradationAndDefenseInDepthSuite('sqlite');
});

test('Captain v2 explicit degradation boundaries (archived parent, no active lead, out-of-scope parent) + defense-in-depth causal convergence (PostgreSQL / PGlite)', async () => {
  await runExplicitDegradationAndDefenseInDepthSuite('postgres');
});

async function runReconciliationEnvelopeAndCloseReasonSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-reconcile-env-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new LineageTestAdapter();
  const lead = adapter.addSession('对账过滤主控', dir);
  const captainId = 'cap-reconcile-env';

  const hub = await startCaptainV2Hub({ dir, adapter, pglite });
  try {
    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const pubLead = catalog.find((s) => s.nativeId === lead.id)!.id;

    const mRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: { title: '对账过滤测试', summary: '防系统信封误关', coordinatorSessionId: pubLead },
    });
    assert.equal(mRes.statusCode, 200, mRes.body);

    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: captainId,
        name: '对账防误关船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);

    const t1 = adapter.failTurn(
      lead.id,
      '缓存策略迁移脚本执行失败中断，请确认处理。',
      'turn-env-1',
    );
    await hub.events.queueNative(pubLead, { type: 'turn.failed', turnId: t1 });
    await hub.events.publishNative();

    const boot1 = await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.length === 1 ? body : undefined;
    });
    const card = boot1.decisions[0]!;
    assert.equal(card.triageReason, 'l0_turn_failed');

    const peerMsg = formatPeerMessageEnvelope('跨会话同步消息', {
      fromSessionId: 'codex.src.other',
      replyMode: 'none',
    });
    for (const text of [
      '<pier-matter-events>\n[delegation.completed] del-965c8075\n</pier-matter-events>',
      peerMsg,
      '<pier-matter-escalation-alert>\nNotice\n</pier-matter-escalation-alert>',
    ]) {
      adapter.injectUserMessage(lead.id, text, { addTurn: true });
      const d = await adapter.read(lead.id);
      d.session.id = pubLead;
      await hub.events.detail(d);
    }

    await new Promise((r) => setTimeout(r, 200));

    const bootStillOpen = (
      await hub.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
        headers: hub.adminHeaders,
      })
    ).json<CaptainBootstrapResponse>();
    assert.equal(
      bootStillOpen.decisions.length,
      1,
      `${backend}: synthetic system/peer user messages must never auto-close open decision card`,
    );
    assert.equal(bootStillOpen.decisions[0]!.id, card.id);

    await adapter.send(lead.id, '我在原会话直接批准方案 A。');
    const dAfterHuman = await adapter.read(lead.id);
    dAfterHuman.session.id = pubLead;
    await hub.events.detail(dAfterHuman);

    await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.length === 0 ? body : undefined;
    });

    const resolvedItems = (
      await hub.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/inbox?captainId=${captainId}&state=resolved_externally`,
        headers: hub.adminHeaders,
      })
    ).json<{ items: CaptainInboxItem[] }>().items;
    const resolved = resolvedItems.find((i) => i.id === card.id)!;
    assert.ok(resolved);
    assert.equal(resolved.closeReason, 'auto_close:user_replied_in_origin');
    assert.equal(
      resolved.triageReason,
      'l0_turn_failed',
      `${backend}: resolveInboxExternally must preserve original triageReason without overwriting it`,
    );
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain v2 inbox-reconciliation ignores synthetic envelopes and writes closeReason without overwriting triageReason (SQLite)', async () => {
  await runReconciliationEnvelopeAndCloseReasonSuite('sqlite');
});

test('Captain v2 inbox-reconciliation ignores synthetic envelopes and writes closeReason without overwriting triageReason (PostgreSQL / PGlite)', async () => {
  await runReconciliationEnvelopeAndCloseReasonSuite('postgres');
});

/**
 * CR-01 regression (real Hub, SQLite + PostgreSQL/PGlite):
 * 3-level hierarchy `A (active lead) -> B (NO active lead) -> C (delegation.escalated)`:
 * Without authoritative `parentAlertHandled` (legacy payload/attention), Captain MUST
 * strictly check ONLY direct parent B (`ancestorGroupIds[0]`) and NEVER skip to
 * grandparent A — both on live `delegation.escalated` and after restart `/api/attention`
 * catch-up — so no silent black hole occurs.
 */
async function runCr01ThreeLevelLegacyEscalationSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-cr01-3level-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new LineageTestAdapter();
  const grandParentLead = adapter.addSession('祖父事项A主控', dir);
  const directParentLead = adapter.addSession('直属父B临时主控', dir);
  const childLead = adapter.addSession('孙事项C主控', dir);
  const childWorker = adapter.addSession('孙事项C子会话', dir);

  const captainId = 'cap-cr01-3level';
  let childMatterId = '';
  let delegationId = '';
  let workspaceId = '';
  let eventEpoch = '';

  const hub1 = await startCaptainV2Hub({ dir, adapter, pglite });
  try {
    eventEpoch = hub1.events.epoch;
    const catalog = (
      await hub1.app.inject({ method: 'GET', url: '/api/sessions', headers: hub1.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const idOf = (nativeId: string) => catalog.find((s) => s.nativeId === nativeId)!.id;
    const pubA = idOf(grandParentLead.id);
    const pubB = idOf(directParentLead.id);
    const pubC = idOf(childLead.id);
    const pubWorker = idOf(childWorker.id);

    const createMatter = async (payload: Record<string, unknown>) => {
      const res = await hub1.app.inject({
        method: 'POST',
        url: '/api/matters/bootstrap',
        headers: hub1.adminHeaders,
        payload,
      });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json() as { matter: { id: string } }).matter.id;
    };

    const matterA = await createMatter({
      title: '祖父事项 A',
      summary: '顶层有活跃主控',
      coordinatorSessionId: pubA,
    });
    const matterB = await createMatter({
      title: '直属父事项 B',
      summary: '中间层稍后失去活跃主控',
      parentId: matterA,
      coordinatorSessionId: pubB,
    });
    childMatterId = await createMatter({
      title: '孙事项 C',
      summary: '三级子事项升级不可落入黑洞',
      parentId: matterB,
      coordinatorSessionId: pubC,
    });

    // Demote direct parent B's lead so B has NO active coordinator while grandparent A remains active
    const demoteB = await hub1.app.inject({
      method: 'POST',
      url: `/api/matters/${matterB}/sessions`,
      headers: hub1.adminHeaders,
      payload: { sessionId: pubB, role: 'member' },
    });
    assert.equal(demoteB.statusCode, 200, demoteB.body);

    const startCap = await hub1.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub1.adminHeaders,
      payload: {
        id: captainId,
        name: 'CR01三级防黑洞船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startCap.statusCode, 200, startCap.body);
    workspaceId = (startCap.json() as { captain: { workspaceId: string } }).captain.workspaceId;

    // Live delegation.escalated on C -> MUST create open decision card (never skip B to suppress via A)
    const delRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: hub1.adminHeaders,
      payload: {
        matterId: childMatterId,
        supervisorSessionId: pubC,
        childSessionId: pubWorker,
        goal: '三级子事项发布核验',
      },
    });
    assert.equal(delRes.statusCode, 200, delRes.body);
    delegationId = (delRes.json() as { id: string }).id;

    const escRes = await hub1.app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${delegationId}/escalate`,
      headers: hub1.adminHeaders,
      payload: { reason: '直属父B无主控，孙事项升级必须入箱', toHuman: true },
    });
    assert.equal(escRes.statusCode, 200, escRes.body);

    const liveBoot = await waitForCondition(async () => {
      const body = (
        await hub1.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub1.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.find((d) => d.matterId === childMatterId) ? body : undefined;
    }, 5_000);
    const liveCard = liveBoot.decisions.find((d) => d.matterId === childMatterId)!;
    assert.equal(liveCard.sourceKind, 'escalation');
    assert.equal(liveCard.severity, 'urgent');
  } finally {
    await hub1.close();
  }

  // Wipe captain_inbox and advance cursor past event tail so restart ONLY tests `/api/attention` catch-up
  if (backend === 'sqlite') {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'plugins', 'captain', 'captain.sqlite'));
    db.exec('DELETE FROM captain_inbox; DELETE FROM captain_digest_archive;');
    db.close();
    const s = new SqliteCaptainStore(dir);
    s.saveCursor(workspaceId, 'upstream-collector', eventEpoch, 999_999);
    s.close();
  } else {
    await pglite!.exec(
      'DELETE FROM public.pier_captain_inbox; DELETE FROM public.pier_captain_digest_archive;',
    );
    const pgStore = new PostgresCaptainStore(createPgliteContext(pglite!));
    await pgStore.init();
    await pgStore.saveCursor(workspaceId, 'upstream-collector', eventEpoch, 999_999);
    pgStore.close();
  }

  const hub2 = await startCaptainV2Hub({ dir, adapter, pglite });
  try {
    const restartBoot = await waitForCondition(async () => {
      const body = (
        await hub2.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
          headers: hub2.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.find((d) => d.matterId === childMatterId) ? body : undefined;
    }, 5_000);
    const backfilled = restartBoot.decisions.find((d) => d.matterId === childMatterId)!;
    assert.equal(backfilled.sourceKind, 'escalation');
    assert.ok(
      backfilled.evidence.some((line) => line.includes(delegationId)),
      `${backend}: startup /api/attention catch-up must create open card for 3-level escalation`,
    );
  } finally {
    await hub2.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('CR-01 3-level ancestor black-hole regression (legacy payload, live + restart /api/attention catch-up, SQLite)', async () => {
  await runCr01ThreeLevelLegacyEscalationSuite('sqlite');
});

test('CR-01 3-level ancestor black-hole regression (legacy payload, live + restart /api/attention catch-up, PostgreSQL / PGlite)', async () => {
  await runCr01ThreeLevelLegacyEscalationSuite('postgres');
});

/**
 * CR-01 authoritative `parentAlertHandled` contract regression (SQLite + PostgreSQL/PGlite):
 * - (a) `parentAlertHandled: false` on live event and `/api/attention` catch-up -> NEVER
 *   suppressed even when grandparent A (or parent B) has an active coordinator -> creates open card.
 * - (b) `parentAlertHandled: true` + `parentAlertMatterId: B` when B is active and within this
 *   Captain's scope -> suppressed to `digest` with `deferredToParentMatterId = B` and
 *   `deferredToParentSessionId = leadB`, `open = 0`.
 * - (c) `parentAlertHandled: true` + `parentAlertMatterId: B` when B is OUTSIDE this Captain's
 *   scope -> explicitly degrades into Captain open inbox (never silently dropped).
 */
async function runCr01AuthoritativeParentAlertContractSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-cr01-auth-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const store: CaptainStore = pglite
    ? new PostgresCaptainStore(createPgliteContext(pglite))
    : new SqliteCaptainStore(dir);
  await store.init?.();

  const workspaceId = `ws-cr01-${backend}`;
  const matterA = 'matter-grandparent-a';
  const matterB = 'matter-parent-b';
  const matterC = 'matter-child-c';
  const leadA = 'codex.src.lead-a';
  const leadB = 'codex.src.lead-b';
  const leadC = 'codex.src.lead-c';
  const workerC = 'codex.src.worker-c';

  let topology = new Map<string, SessionTopologyInfo>();
  let attentionItems: AttentionSnapshot['items'] = [];
  let activeMatterCandidates: Array<{
    matterId: string;
    title: string;
    activeCoordinatorSessionId: string | null;
    coordinatorCount: number;
    status: 'idle' | 'unavailable';
  }> = [];
  const emitted: Array<{ type: string; payload?: Record<string, unknown> }> = [];

  const host: PierPluginServerHost = {
    stateDir: dir,
    options: {},
    workspace: () => ({ id: workspaceId, role: 'hub', sessionGroupingPluginId: 'matters' }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => undefined,
    requestAs: async <T = unknown>(_subject: PluginSubject, input: PluginRequestAsInput) => {
      if (input.url.startsWith('/api/matters/routing-evidence')) {
        const parsed = new URL(`http://local${input.url}`);
        const requested = (parsed.searchParams.get('matterIds') ?? '')
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean);
        const candidates = requested.length
          ? activeMatterCandidates.filter((c) => requested.includes(c.matterId))
          : activeMatterCandidates;
        return { candidates } as T;
      }
      if (input.url === '/api/attention') {
        return {
          generatedAt: new Date().toISOString(),
          total: attentionItems.length,
          dismissals: {},
          items: attentionItems,
        } satisfies AttentionSnapshot as T;
      }
      if (input.url.startsWith('/api/sessions/')) {
        return {
          session: {
            id: leadC,
            agent: 'codex',
            nativeId: 'lead-c',
            title: '孙事项C主控',
            cwd: dir,
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' },
          },
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
          turns: [],
          approvals: [],
          pendingQuestions: [],
        } satisfies Detail as T;
      }
      throw new PierError('not_found', `Unexpected url ${input.url}`, 404);
    },
    watchEvents: () => () => {},
    readSessionTopology: async () => topology,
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
    emitPluginEvent: (ev) => {
      emitted.push({ type: ev.type, payload: ev.payload });
    },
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

  const events = new CaptainEventPublisher(host, store);
  const exclusions = new CaptainCaptureExclusions(host, store);
  const collector = new CaptainUpstreamCollector({
    host,
    store,
    exclusions,
    events,
    retryPolicy: { maxRetries: 0, initialDelayMs: 5, bootReadyDelayMs: 0 },
  });

  try {
    await store.createCaptain({
      workspaceId,
      ownerId: 'admin',
      id: 'cap-all',
      name: '全量船长',
      agent: 'codex',
      cwd: dir,
      sessionId: 'codex.src.cap-all',
    });

    // Scenario A: A(active lead) -> B(NO active lead) -> C, with authoritative `parentAlertHandled: false`
    topology = new Map<string, SessionTopologyInfo>([
      [leadA, { groupId: matterA, groupTitle: '祖父A', role: 'lead', isManagedChild: false }],
      [
        leadC,
        {
          groupId: matterC,
          groupTitle: '孙事项C',
          ancestorGroupIds: [matterB, matterA],
          role: 'lead',
          isManagedChild: false,
        },
      ],
    ]);
    activeMatterCandidates = [
      {
        matterId: matterA,
        title: '祖父A',
        activeCoordinatorSessionId: leadA,
        coordinatorCount: 1,
        status: 'idle',
      },
      {
        matterId: matterB,
        title: '直属父B',
        activeCoordinatorSessionId: null,
        coordinatorCount: 0,
        status: 'unavailable',
      },
      {
        matterId: matterC,
        title: '孙事项C',
        activeCoordinatorSessionId: leadC,
        coordinatorCount: 1,
        status: 'idle',
      },
    ];

    // (a1) Live event carrying `parentAlertHandled: false` -> MUST open card (never suppressed)
    attentionItems = [];
    await collector.handleEvent({
      cursor: 101,
      type: 'plugin.matters.delegation.escalated',
      source: 'plugin',
      agent: 'codex',
      pluginId: 'matters',
      resourceId: 'del-live-unhandled',
      sessionId: workerC,
      observedAt: new Date().toISOString(),
      payload: {
        matterId: matterC,
        matterTitle: '孙事项C',
        delegationId: 'del-live-unhandled',
        supervisorSessionId: leadC,
        childSessionId: workerC,
        escalationRevision: 1,
        goal: '实时升级未获父承接',
        reason: '直属父B无活跃主控',
        parentAlertHandled: false,
      },
    });
    const afterLiveUnhandled = await store.listInboxItems({
      captainId: 'cap-all',
      states: ['open'],
    });
    assert.equal(
      afterLiveUnhandled.length,
      1,
      `${backend}: live parentAlertHandled=false must open`,
    );
    assert.equal(
      afterLiveUnhandled[0]!.sourceTurnId,
      buildEscalationSourceTurnId('del-live-unhandled', 1),
    );

    // (a2) Restart `/api/attention` catch-up carrying `parentAlertHandled: false` -> MUST open card
    attentionItems = [
      {
        id: 'plugin:matters:delegation:del-attn-unhandled',
        source: 'matters',
        reason: 'needs-human',
        severity: 'urgent',
        title: '孙事项C: 重启补录未获父承接',
        summary: '直属父B无活跃主控',
        sessionId: workerC,
        resourceId: 'del-attn-unhandled',
        parentResourceId: matterC,
        at: new Date().toISOString(),
        dismissible: false,
        metadata: {
          matterId: matterC,
          matterTitle: '孙事项C',
          delegationId: 'del-attn-unhandled',
          supervisorSessionId: leadC,
          childSessionId: workerC,
          escalationRevision: 1,
          parentAlertHandled: false,
        },
      },
    ];
    const catchupUnhandled = await collector.reconcilePendingEscalationsFromAttention();
    assert.equal(catchupUnhandled.created, 1);
    const openAfterAttnUnhandled = await store.listInboxItems({
      captainId: 'cap-all',
      states: ['open'],
    });
    assert.equal(openAfterAttnUnhandled.length, 2);

    // Dismiss the 2 open cards so open = 0 before testing `parentAlertHandled: true`
    for (const item of openAfterAttnUnhandled) {
      await store.updateInboxState(item.id, 'cap-all', item.version, { state: 'dismissed' });
    }

    // Scenario B: B has active lead AND is managed by `cap-all`, with `parentAlertHandled: true`
    topology.set(leadB, {
      groupId: matterB,
      groupTitle: '直属父B',
      ancestorGroupIds: [matterA],
      role: 'lead',
      isManagedChild: false,
    });
    activeMatterCandidates = [
      ...activeMatterCandidates.filter((c) => c.matterId !== matterB),
      {
        matterId: matterB,
        title: '直属父B',
        activeCoordinatorSessionId: leadB,
        coordinatorCount: 1,
        status: 'idle',
      },
    ];

    const digestBeforeHandled = (
      await store.listDigestEntries({ ownerId: 'admin', captainId: 'cap-all' })
    ).length;
    attentionItems = [
      {
        id: 'plugin:matters:delegation:del-handled-attn',
        source: 'matters',
        reason: 'needs-human',
        severity: 'urgent',
        title: '孙事项C: 已由直属父B承接',
        summary: '父主控B已接管',
        sessionId: workerC,
        resourceId: 'del-handled-attn',
        parentResourceId: matterC,
        at: new Date().toISOString(),
        dismissible: false,
        metadata: {
          matterId: matterC,
          matterTitle: '孙事项C',
          delegationId: 'del-handled-attn',
          supervisorSessionId: leadC,
          childSessionId: workerC,
          escalationRevision: 1,
          parentAlertHandled: true,
          parentAlertMatterId: matterB,
          parentAlertSessionId: leadB,
        },
      },
    ];
    await collector.handleEvent({
      cursor: 102,
      type: 'plugin.matters.delegation.escalated',
      source: 'plugin',
      agent: 'codex',
      pluginId: 'matters',
      resourceId: 'del-handled-live',
      sessionId: workerC,
      observedAt: new Date().toISOString(),
      payload: {
        matterId: matterC,
        matterTitle: '孙事项C',
        delegationId: 'del-handled-live',
        supervisorSessionId: leadC,
        childSessionId: workerC,
        escalationRevision: 1,
        goal: '实时升级已由父B承接',
        reason: '已通知父B主控',
        parentAlertHandled: true,
        parentAlertMatterId: matterB,
        parentAlertSessionId: leadB,
      },
    });
    const catchupHandled = await collector.reconcilePendingEscalationsFromAttention();
    assert.equal(catchupHandled.created, 0);
    assert.equal(catchupHandled.skipped, 1);

    const openAfterHandled = await store.listInboxItems({ captainId: 'cap-all', states: ['open'] });
    assert.equal(openAfterHandled.length, 0, `${backend}: handled escalation must keep open = 0`);
    const digestsAfterHandled = await store.listDigestEntries({
      ownerId: 'admin',
      captainId: 'cap-all',
    });
    assert.equal(digestsAfterHandled.length, digestBeforeHandled + 2);
    const deferredEvents = emitted.filter(
      (ev) =>
        ev.type === 'digest.ready' &&
        ev.payload?.triageReason === CHILD_DEFERRED_TO_ACTIVE_PARENT_REASON,
    );
    assert.equal(deferredEvents.length, 2);
    for (const ev of deferredEvents) {
      assert.equal(ev.payload?.deferredToParentMatterId, matterB);
      assert.equal(ev.payload?.deferredToParentSessionId, leadB);
    }

    // Scenario C (P1-01): While `cap-all` manages BOTH B and C (`parentWinner.id === winner.id`),
    // even when live event AND cold-start `/api/attention` claim
    // `parentAlertHandled: true, parentAlertMatterId: B, parentAlertSessionId: leadB`,
    // if routing-evidence reports `status: 'unavailable', coordinatorCount: 0`
    // (`hasActiveCoordinator: false`) OR a mismatched active coordinator session ID,
    // Captain MUST NOT suppress and MUST create `open` decision cards on BOTH live & attention!
    activeMatterCandidates = [
      ...activeMatterCandidates.filter((c) => c.matterId !== matterB),
      {
        matterId: matterB,
        title: '直属父B',
        activeCoordinatorSessionId: null,
        coordinatorCount: 0,
        status: 'unavailable',
      },
    ];
    attentionItems = [
      {
        id: 'plugin:matters:delegation:del-p101-unavail-attn',
        source: 'matters',
        reason: 'needs-human',
        severity: 'urgent',
        title: '孙事项C: 路由证据显示父B无活跃主控（冷启动）',
        summary: '父B主控会话已消失，不可静默压制',
        sessionId: workerC,
        resourceId: 'del-p101-unavail-attn',
        parentResourceId: matterC,
        at: new Date().toISOString(),
        dismissible: false,
        metadata: {
          matterId: matterC,
          matterTitle: '孙事项C',
          delegationId: 'del-p101-unavail-attn',
          supervisorSessionId: leadC,
          childSessionId: workerC,
          escalationRevision: 1,
          parentAlertHandled: true,
          parentAlertMatterId: matterB,
          parentAlertSessionId: leadB,
        },
      },
    ];
    await collector.handleEvent({
      cursor: 103,
      type: 'plugin.matters.delegation.escalated',
      source: 'plugin',
      agent: 'codex',
      pluginId: 'matters',
      resourceId: 'del-p101-unavail-live',
      sessionId: workerC,
      observedAt: new Date().toISOString(),
      payload: {
        matterId: matterC,
        matterTitle: '孙事项C',
        delegationId: 'del-p101-unavail-live',
        supervisorSessionId: leadC,
        childSessionId: workerC,
        escalationRevision: 1,
        goal: '路由证据显示父B无活跃主控（实时）',
        reason: '父B原生主控会话消失，必须降级开卡',
        parentAlertHandled: true,
        parentAlertMatterId: matterB,
        parentAlertSessionId: leadB,
      },
    });
    const catchupP101 = await collector.reconcilePendingEscalationsFromAttention();
    assert.equal(catchupP101.created, 1);

    const openP101 = await store.listInboxItems({ captainId: 'cap-all', states: ['open'] });
    assert.equal(
      openP101.length,
      2,
      `${backend}: P1-01 unavailable routing-evidence must create open cards for BOTH live and /api/attention`,
    );
    assert.deepEqual(
      new Set(openP101.map((i) => i.sourceTurnId)),
      new Set([
        buildEscalationSourceTurnId('del-p101-unavail-live', 1),
        buildEscalationSourceTurnId('del-p101-unavail-attn', 1),
      ]),
    );

    // Mismatched coordinator session ID (`activeCoordinatorSessionId !== parentAlertSessionId`)
    // also degrades to an open card instead of silently suppressing.
    activeMatterCandidates = [
      ...activeMatterCandidates.filter((c) => c.matterId !== matterB),
      {
        matterId: matterB,
        title: '直属父B',
        activeCoordinatorSessionId: 'codex.src.lead-b-replaced',
        coordinatorCount: 1,
        status: 'idle',
      },
    ];
    await collector.handleEvent({
      cursor: 104,
      type: 'plugin.matters.delegation.escalated',
      source: 'plugin',
      agent: 'codex',
      pluginId: 'matters',
      resourceId: 'del-p101-session-mismatch',
      sessionId: workerC,
      observedAt: new Date().toISOString(),
      payload: {
        matterId: matterC,
        matterTitle: '孙事项C',
        delegationId: 'del-p101-session-mismatch',
        supervisorSessionId: leadC,
        childSessionId: workerC,
        escalationRevision: 1,
        goal: '父主控会话已切换不匹配',
        reason: '声称目标与当前活跃主控不一致，需开卡兜底',
        parentAlertHandled: true,
        parentAlertMatterId: matterB,
        parentAlertSessionId: leadB,
      },
    });
    const openAfterMismatch = await store.listInboxItems({
      captainId: 'cap-all',
      states: ['open'],
    });
    assert.equal(
      openAfterMismatch.some(
        (i) => i.sourceTurnId === buildEscalationSourceTurnId('del-p101-session-mismatch', 1),
      ),
      true,
      `${backend}: mismatched parentAlertSessionId must degrade to open card`,
    );

    // Restore healthy live coordinator on B before testing out-of-scope Captain degradation.
    activeMatterCandidates = [
      ...activeMatterCandidates.filter((c) => c.matterId !== matterB),
      {
        matterId: matterB,
        title: '直属父B',
        activeCoordinatorSessionId: leadB,
        coordinatorCount: 1,
        status: 'idle',
      },
    ];

    // Scenario D: `parentAlertHandled: true, parentAlertMatterId: B`, but a dedicated Captain ONLY
    // manages C (parent B is outside its scope) -> MUST explicitly degrade into open inbox!
    await store.createCaptain({
      workspaceId,
      ownerId: 'admin',
      id: 'cap-only-c',
      name: 'C专职船长',
      agent: 'codex',
      cwd: dir,
      sessionId: 'codex.src.cap-only-c',
      scope: {
        kind: 'groups',
        groupIds: [matterC],
        includeDescendants: true,
        excludeGroupIds: [],
        isolatedGroupIds: [],
      },
    });
    await collector.handleEvent({
      cursor: 105,
      type: 'plugin.matters.delegation.escalated',
      source: 'plugin',
      agent: 'codex',
      pluginId: 'matters',
      resourceId: 'del-parent-out-of-scope',
      sessionId: workerC,
      observedAt: new Date().toISOString(),
      payload: {
        matterId: matterC,
        matterTitle: '孙事项C',
        delegationId: 'del-parent-out-of-scope',
        supervisorSessionId: leadC,
        childSessionId: workerC,
        escalationRevision: 1,
        goal: '父B不在专职船长纳管范围',
        reason: '需降级进入C专职船长收件箱',
        parentAlertHandled: true,
        parentAlertMatterId: matterB,
        parentAlertSessionId: leadB,
      },
    });
    const openForOnlyC = await store.listInboxItems({ captainId: 'cap-only-c', states: ['open'] });
    assert.equal(
      openForOnlyC.length,
      1,
      `${backend}: parent outside captain scope must degrade into open inbox`,
    );
    assert.equal(
      openForOnlyC[0]!.sourceTurnId,
      buildEscalationSourceTurnId('del-parent-out-of-scope', 1),
    );
  } finally {
    collector.close();
    await store.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('CR-01 authoritative parentAlertHandled=false/true + out-of-scope degradation (SQLite)', async () => {
  await runCr01AuthoritativeParentAlertContractSuite('sqlite');
});

test('CR-01 authoritative parentAlertHandled=false/true + out-of-scope degradation (PostgreSQL / PGlite)', async () => {
  await runCr01AuthoritativeParentAlertContractSuite('postgres');
});

async function runChildTurnFailedHierarchyAndReasoningSuite(
  backend: 'sqlite' | 'postgres',
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), `pier-cap-failed-hierarchy-${backend}-`));
  let pglite: PGlite | undefined;
  let store: CaptainStore;
  if (backend === 'sqlite') {
    store = new SqliteCaptainStore(join(dir, 'captain.sqlite'));
  } else {
    pglite = new PGlite();
    const pg = new PostgresCaptainStore(createPgliteContext(pglite, 'public'));
    await pg.init();
    store = pg;
  }

  const workspaceId = 'ws-failed-hierarchy';
  const parentMatter = 'matter-parent-ops';
  const childMatter = 'matter-child-svc';
  const parentLead = 'agy.src.parent-lead';
  const childLead = 'agy.src.child-lead';
  const reasoningLeak =
    'Initial observation suggests a timeout or interruption occurred immediately following the previous delegation action.';

  let topology = new Map<string, SessionTopologyInfo>([
    [
      parentLead,
      { groupId: parentMatter, groupTitle: '顶层统筹事项', role: 'lead', isManagedChild: false },
    ],
    [
      childLead,
      {
        groupId: childMatter,
        groupTitle: '子服务事项',
        ancestorGroupIds: [parentMatter],
        role: 'lead',
        isManagedChild: false,
      },
    ],
  ]);
  let activeMatterCandidates: Array<{
    matterId: string;
    title: string;
    activeCoordinatorSessionId: string | null;
    coordinatorCount: number;
    status: string;
  }> = [
    {
      matterId: parentMatter,
      title: '顶层统筹事项',
      activeCoordinatorSessionId: parentLead,
      coordinatorCount: 1,
      status: 'idle',
    },
    {
      matterId: childMatter,
      title: '子服务事项',
      activeCoordinatorSessionId: childLead,
      coordinatorCount: 1,
      status: 'idle',
    },
  ];
  let currentChildDetail: Detail = {
    session: {
      id: childLead,
      agent: 'agy',
      nativeId: 'child-lead',
      title: '子服务主控',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'failed' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    turns: [{ id: 'turn-fail-1', status: 'failed' }],
    messages: [
      {
        id: 'turn-fail-1/step-1',
        role: 'user',
        turnId: 'turn-fail-1',
        text: '推进灰度验证并输出检查结果',
      },
      {
        id: 'turn-fail-1/step-2/reasoning',
        role: 'assistant',
        turnId: 'turn-fail-1',
        text: reasoningLeak,
        presentation: { kind: 'reasoning' },
      },
    ],
    lastFailure: {
      kind: 'unknown',
      detail: 'Agent execution terminated due to error.',
      retryable: true,
    },
    approvals: [],
    pendingQuestions: [],
  };

  const emitted: Array<{ type: string; payload?: Record<string, unknown> }> = [];
  const host: PierPluginServerHost = {
    stateDir: dir,
    options: {},
    workspace: () => ({ id: workspaceId, role: 'hub', sessionGroupingPluginId: 'matters' }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => undefined,
    requestAs: async <T>(_subject: unknown, input: { method: string; url: string }): Promise<T> => {
      if (input.url.startsWith('/api/matters/routing-evidence')) {
        const query = new URL(input.url, 'http://localhost').searchParams.get('matterIds') ?? '';
        const ids = query
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const candidates = ids.length
          ? activeMatterCandidates.filter((c) => ids.includes(c.matterId))
          : activeMatterCandidates;
        return { candidates } as T;
      }
      if (input.url.startsWith('/api/sessions/')) {
        return currentChildDetail as T;
      }
      throw new PierError('not_found', `Unexpected url ${input.url}`, 404);
    },
    watchEvents: () => () => {},
    readSessionTopology: async () => topology,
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
    emitPluginEvent: (ev) => {
      emitted.push({ type: ev.type, payload: ev.payload });
    },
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
    createSession: async () => ({ nativeId: 'n1', sessionId: 'agy.s1', turnId: 't1' }),
    log: () => {},
  };

  const events = new CaptainEventPublisher(host, store);
  const exclusions = new CaptainCaptureExclusions(host, store);
  const collector = new CaptainUpstreamCollector({
    host,
    store,
    exclusions,
    events,
    retryPolicy: { maxRetries: 0, initialDelayMs: 5, bootReadyDelayMs: 0 },
  });

  try {
    await store.createCaptain({
      workspaceId,
      ownerId: 'admin',
      id: 'cap-main',
      name: '总船长',
      agent: 'codex',
      cwd: dir,
      sessionId: 'codex.src.cap-main',
    });

    // 1. Child matter `turn.failed` with ACTIVE co-managed parent lead -> MUST defer to digest (open = 0)
    await collector.handleEvent({
      cursor: 1,
      type: 'turn.failed',
      source: 'native',
      agent: 'agy',
      sessionId: childLead,
      turnId: 'turn-fail-1',
      observedAt: new Date().toISOString(),
      lastFailure: currentChildDetail.lastFailure,
    });

    const openWithActiveParent = await store.listInboxItems({
      captainId: 'cap-main',
      states: ['open'],
    });
    assert.equal(
      openWithActiveParent.length,
      0,
      `${backend}: child turn.failed with active parent lead must NOT bypass into urgent inbox`,
    );
    const digestsAfterFail = await store.listDigestEntries({
      ownerId: 'admin',
      captainId: 'cap-main',
    });
    assert.equal(digestsAfterFail.length, 1);
    assert.equal(digestsAfterFail[0]!.needsLook, true);
    assert.ok(digestsAfterFail[0]!.summary.includes('Agent execution terminated due to error.'));
    assert.ok(digestsAfterFail[0]!.summary.includes('顶层统筹事项'));
    assert.equal(
      digestsAfterFail[0]!.summary.includes('Initial observation'),
      false,
      `${backend}: deferred failure digest must NEVER leak English reasoning draft`,
    );
    assert.ok(
      emitted.some(
        (ev) =>
          ev.type === 'digest.ready' &&
          ev.payload?.triageReason === CHILD_DEFERRED_TO_ACTIVE_PARENT_REASON &&
          ev.payload?.deferredToParentMatterId === parentMatter,
      ),
    );

    // 2. Physical human gate (`waiting-approval`) on child WITH active parent STILL stays exempt
    currentChildDetail = {
      ...currentChildDetail,
      session: { ...currentChildDetail.session, activity: { state: 'waiting-approval' } },
      approvals: [
        {
          key: 'appr-child-1',
          title: '确认执行数据库迁移脚本',
          description: '运行只读校验后执行迁移',
          choices: ['accept', 'decline'],
        },
      ],
    };
    await collector.handleEvent({
      cursor: 2,
      type: 'approval.requested',
      source: 'native',
      agent: 'agy',
      sessionId: childLead,
      turnId: 'turn-appr-1',
      observedAt: new Date().toISOString(),
    });
    const openAfterApproval = await store.listInboxItems({
      captainId: 'cap-main',
      states: ['open'],
    });
    assert.equal(openAfterApproval.length, 1);
    assert.equal(openAfterApproval[0]!.sourceKind, 'approval');
    await store.updateInboxState(
      openAfterApproval[0]!.id,
      'cap-main',
      openAfterApproval[0]!.version,
      { state: 'dismissed' },
    );

    // 3. Explicit degradation: when parent has NO active coordinator, child `turn.failed` MUST surface
    //    to Captain urgent inbox with clean Chinese failure card & ZERO reasoning leakage!
    topology = new Map<string, SessionTopologyInfo>([
      [
        childLead,
        {
          groupId: childMatter,
          groupTitle: '子服务事项',
          ancestorGroupIds: [parentMatter],
          role: 'lead',
          isManagedChild: false,
        },
      ],
    ]);
    activeMatterCandidates = [
      {
        matterId: parentMatter,
        title: '顶层统筹事项',
        activeCoordinatorSessionId: null,
        coordinatorCount: 0,
        status: 'unavailable',
      },
      {
        matterId: childMatter,
        title: '子服务事项',
        activeCoordinatorSessionId: childLead,
        coordinatorCount: 1,
        status: 'idle',
      },
    ];
    currentChildDetail = {
      ...currentChildDetail,
      session: { ...currentChildDetail.session, activity: { state: 'failed' } },
      approvals: [],
      turns: [{ id: 'turn-fail-2', status: 'failed' }],
      messages: [
        {
          id: 'turn-fail-2/step-1',
          role: 'user',
          turnId: 'turn-fail-2',
          text: '推进灰度验证并输出检查结果',
        },
        {
          id: 'turn-fail-2/step-2/reasoning',
          role: 'assistant',
          turnId: 'turn-fail-2',
          text: reasoningLeak,
          presentation: { kind: 'reasoning' },
        },
      ],
    };
    await collector.handleEvent({
      cursor: 3,
      type: 'turn.failed',
      source: 'native',
      agent: 'agy',
      sessionId: childLead,
      turnId: 'turn-fail-2',
      observedAt: new Date().toISOString(),
      lastFailure: currentChildDetail.lastFailure,
    });
    const openAfterDegrade = await store.listInboxItems({
      captainId: 'cap-main',
      states: ['open'],
    });
    assert.equal(
      openAfterDegrade.length,
      1,
      `${backend}: child turn.failed without active parent must degrade cleanly into urgent inbox`,
    );
    const failedCard = openAfterDegrade[0]!;
    assert.equal(failedCard.sourceKind, 'failed');
    assert.equal(failedCard.triageReason, 'l0_turn_failed');
    assert.ok(failedCard.question?.includes('子服务事项'));
    assert.ok(failedCard.question?.includes('Agent execution terminated due to error.'));
    assert.equal(failedCard.question?.includes('Initial observation'), false);
    assert.equal(failedCard.summary.includes('Initial observation'), false);
    assert.ok(
      failedCard.evidence?.some((e) =>
        e.includes('异常信息：Agent execution terminated due to error.'),
      ),
    );
    assert.ok(failedCard.evidence?.some((e) => e.includes('触发任务：推进灰度验证并输出检查结果')));
    assert.equal(
      failedCard.evidence?.some((e) => e.includes('Initial observation')),
      false,
    );
  } finally {
    collector.close();
    await store.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Child turn.failed defers to active parent & strips reasoning drafts on degradation (SQLite)', async () => {
  await runChildTurnFailedHierarchyAndReasoningSuite('sqlite');
});

test('Child turn.failed defers to active parent & strips reasoning drafts on degradation (PostgreSQL / PGlite)', async () => {
  await runChildTurnFailedHierarchyAndReasoningSuite('postgres');
});
