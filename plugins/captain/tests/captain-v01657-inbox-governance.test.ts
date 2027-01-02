import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  parsePeerMessageEnvelope,
  type Detail,
  type Message,
} from '../../../packages/core/src/index.ts';
import type { HubAuthPolicy } from '../../../apps/daemon/src/hub-policy.ts';
import type { SessionMcpCredentials } from '../../../apps/daemon/src/storage/session-mcp-credentials.ts';
import type { CaptainMcpInboxItemView } from '../src/delegate-prompt.ts';
import type { CaptainInboxItemFullDetail } from '../src/inbox-detail-loader.ts';
import {
  PostgresCaptainStore,
  SqliteCaptainStore,
  type CaptainBootstrapResponse,
  type CaptainInboxItem,
  type CaptainStore,
} from '../src/index.ts';
import type { CaptainInboxBatchResult } from '../src/schemas-inbox-governance.ts';
import {
  TriageTestAdapter,
  V2_TEST_SOURCE,
  createPgliteContext,
  startCaptainV2Hub,
  waitForCondition,
} from './helpers.ts';

interface RichMessagePatch {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  turnId: string;
  provisional?: boolean;
  phase?: 'commentary' | 'final_answer';
  presentation?: Message['presentation'];
}

class GovernanceTestAdapter extends TriageTestAdapter {
  private readonly extraMessages = new Map<string, RichMessagePatch[]>();
  readonly failSendNativeIds = new Set<string>();
  readonly unavailableReadNativeIds = new Set<string>();

  addRichMessages(nativeId: string, messages: readonly RichMessagePatch[]): void {
    const list = this.extraMessages.get(nativeId) ?? [];
    list.push(...messages);
    this.extraMessages.set(nativeId, list);
  }

  override async read(nativeId: string): Promise<Detail> {
    if (this.unavailableReadNativeIds.has(nativeId)) {
      throw new Error(`Session ${nativeId} temporarily unavailable`);
    }
    const base = await super.read(nativeId);
    const extras = this.extraMessages.get(nativeId);
    if (!extras?.length) return base;
    const mapped: Message[] = extras.map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
      turnId: m.turnId,
      at: base.session.updatedAt,
      ...(m.provisional !== undefined && { provisional: m.provisional }),
      ...(m.phase !== undefined && { phase: m.phase }),
      ...(m.presentation !== undefined && { presentation: m.presentation }),
    }));
    return {
      ...base,
      messages: [...mapped, ...base.messages],
    };
  }

  override async send(nativeId: string, text: string) {
    if (this.failSendNativeIds.has(nativeId)) {
      throw new PierError(
        'runtime_unavailable',
        `Simulated pre-write failure for ${nativeId}`,
        503,
      );
    }
    return super.send(nativeId, text);
  }
}

function buildLongProposalBody(tailMarker: string): string {
  const sections: string[] = [
    '请拍板选择下一阶段发布架构方案：',
    '- **方案 A（推荐）**：分阶段渐进灰度发布并启用自动健康回滚',
    '- **方案 B**：一次性全量切换并人工值守观测',
    '',
  ];
  for (let i = 1; i <= 38; i += 1) {
    sections.push(
      `### 第 ${i} 节 · 实施细节与验收口径\n` +
        `本节详细描述第 ${i} 个检查项的前置条件、边界约束、回滚验证步骤、指标阈值与依赖收敛方案，` +
        `确保评审人在单条详情中即可阅读完整方案而无需反复跳转原会话。`,
    );
  }
  sections.push(`结尾校验标记：${tailMarker}。请明确确认选择方案 A 还是方案 B？`);
  return sections.join('\n\n');
}

async function runFullGovernanceSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-gov-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new GovernanceTestAdapter();
  const parentLead = adapter.addSession('平台统筹父主控', dir);
  const childLead = adapter.addSession('灰度治理子主控', dir);
  const peerLead = adapter.addSession('独立协作事项主控', dir);
  const hub = await startCaptainV2Hub({ dir, adapter, pglite });

  try {
    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const parentPubId = catalog.find((s) => s.nativeId === parentLead.id)!.id;
    const childPubId = catalog.find((s) => s.nativeId === childLead.id)!.id;
    const peerPubId = catalog.find((s) => s.nativeId === peerLead.id)!.id;

    // 1. Create parent -> child hierarchy + independent peer matter
    const parentRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: {
        title: '核心发布父事项',
        summary: '顶层父事项统筹',
        coordinatorSessionId: parentPubId,
      },
    });
    assert.equal(parentRes.statusCode, 200, parentRes.body);
    const parentMatterId = (parentRes.json() as { matter: { id: string } }).matter.id;

    const childRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: {
        title: '子方案评审事项',
        summary: '挂在父事项下的子事项',
        parentId: parentMatterId,
        coordinatorSessionId: childPubId,
      },
    });
    assert.equal(childRes.statusCode, 200, childRes.body);
    const childMatterId = (childRes.json() as { matter: { id: string } }).matter.id;

    const peerRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: {
        title: '同级协作目标事项',
        summary: '接收转交的独立事项',
        coordinatorSessionId: peerPubId,
      },
    });
    assert.equal(peerRes.statusCode, 200, peerRes.body);
    const peerMatterId = (peerRes.json() as { matter: { id: string } }).matter.id;

    // Start Captain and obtain trusted MCP credential
    const startReqId = randomUUID();
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-gov',
        name: '治理船长',
        agent: 'codex',
        cwd: dir,
        requestId: startReqId,
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);

    const creds = hub.journal.sessionCredentials as SessionMcpCredentials;
    const wrapped = creds.wrap(V2_TEST_SOURCE, {
      access: () => 'read-write',
      servers: () => ({ pier_sessions: { command: 'node', args: [], env: {} } }),
      remember: () => {},
    });
    const capRwCred = wrapped.servers('read-write', { requestId: startReqId }).pier_sessions?.env
      ?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(capRwCred);
    const rwHeaders = { 'x-pier-mcp-session-credential': capRwCred };

    const callTool = (
      toolName: string,
      payload: Record<string, unknown>,
      opts?: { query?: string; headers?: Record<string, string> },
    ) =>
      hub.app.inject({
        method: 'POST',
        url: `/api/agent/tools/${toolName}${opts?.query ?? ''}`,
        headers: opts?.headers ?? rwHeaders,
        payload,
      });

    // -------------------------------------------------------------------------
    // Part 1: 3500+ char long proposal with reasoning/commentary/provisional/<think>
    //         -> captain_inbox_get & GET /inbox/:id preserve full untruncated body
    //         with 0 thinking drafts + full parent/ancestor topology!
    // -------------------------------------------------------------------------
    const tailMarker = 'TAIL_MARKER_FULL_PROPOSAL_3600_OK';
    const cleanLongProposal = buildLongProposalBody(tailMarker);
    assert.ok(
      cleanLongProposal.length > 3500,
      `expected > 3500 chars, got ${cleanLongProposal.length}`,
    );

    const longTurnId = 'gov-long-turn-1';
    adapter.addRichMessages(childLead.id, [
      {
        id: `${longTurnId}/reasoning`,
        role: 'assistant',
        text: 'INTERNAL_REASONING_DRAFT_MUST_NOT_LEAK',
        turnId: longTurnId,
      },
      {
        id: `${longTurnId}-commentary`,
        role: 'assistant',
        text: 'INTERMEDIATE_COMMENTARY_MUST_NOT_LEAK',
        turnId: longTurnId,
        phase: 'commentary',
      },
      {
        id: `${longTurnId}-provisional`,
        role: 'assistant',
        text: 'PROVISIONAL_STREAM_MUST_NOT_LEAK',
        turnId: longTurnId,
        provisional: true,
      },
    ]);
    // Emit as waiting-input (L0) so a child matter with active parent surfaces directly in inbox
    const wrappedWithThink =
      `<think>INLINE_THINK_SECRET_DRAFT</think>\n` +
      `<thinking>SECOND_THINK_BLOCK</thinking>\n` +
      cleanLongProposal;
    adapter.completeTurn(childLead.id, wrappedWithThink, longTurnId);
    adapter.setWaitingInput(childLead.id, {
      key: `q-${longTurnId}`,
      turnId: longTurnId,
      blocking: true,
      skip: 'none',
      questions: [
        {
          id: 'q1',
          title: '请确认选择方案 A 还是方案 B？',
          allowCustom: true,
          options: [
            { value: 'opt-a', label: '方案 A', description: '渐进灰度 + 自动回滚' },
            { value: 'opt-b', label: '方案 B', description: '一次性全量切换' },
          ],
        },
      ],
    });
    await hub.events.queueNative(childPubId, {
      type: 'turn.completed',
      turnId: longTurnId,
    });
    await hub.events.publishNative();

    const childCard = await waitForCondition(async () => {
      const boot = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-gov',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return boot.decisions.find((d) => d.matterId === childMatterId);
    });

    // 1a. captain_inbox_get works on read-only access and returns full 3500+ char body + topology
    //     while the live pendingQuestion binds exact turnId -> origin_session
    const mcpGetRes = await callTool(
      'captain_inbox_get',
      { itemId: childCard.id },
      { query: '?access=read' },
    );
    assert.equal(mcpGetRes.statusCode, 200, mcpGetRes.body);
    const mcpDetail = mcpGetRes.json<{ item: CaptainInboxItemFullDetail }>().item;
    assert.equal(mcpDetail.itemId, childCard.id);
    assert.equal(mcpDetail.originSessionId, childPubId);
    assert.equal(mcpDetail.fullBodySource, 'origin_session');
    assert.ok(
      mcpDetail.fullBody.length >= 3500,
      `MCP fullBody must not truncate at 1200/2000, got ${mcpDetail.fullBody.length}`,
    );
    assert.ok(mcpDetail.fullBody.includes(tailMarker));
    assert.ok(
      mcpDetail.summary.length >= 3500 && mcpDetail.summary.includes(tailMarker),
      'Persisted summary should also retain > 2000 chars up to 16_000 threshold',
    );
    assert.equal(mcpDetail.fullBody.includes('INLINE_THINK_SECRET_DRAFT'), false);

    // Clear waiting state after live origin_session verification so subsequent turns don't re-trigger L0
    adapter.clearWaiting(childLead.id);
    assert.equal(mcpDetail.fullBody.includes('SECOND_THINK_BLOCK'), false);
    assert.equal(mcpDetail.fullBody.includes('INTERNAL_REASONING_DRAFT_MUST_NOT_LEAK'), false);
    assert.equal(mcpDetail.fullBody.includes('INTERMEDIATE_COMMENTARY_MUST_NOT_LEAK'), false);
    assert.equal(mcpDetail.fullBody.includes('PROVISIONAL_STREAM_MUST_NOT_LEAK'), false);
    assert.equal(mcpDetail.parentMatterId, parentMatterId);
    assert.equal(mcpDetail.parentMatterTitle, '核心发布父事项');
    assert.deepEqual(mcpDetail.ancestorMatterIds, [parentMatterId]);
    assert.ok(mcpDetail.options.length >= 2);
    assert.ok(mcpDetail.evidence.length > 0);
    assert.ok(mcpDetail.question.length > 0);
    assert.ok(mcpDetail.whyNeedsUser.length > 0);
    assert.ok(mcpDetail.version >= 1);

    // 1b. REST GET /api/plugins/captain/inbox/:id returns identical untruncated detail + topology
    const httpGetRes = await hub.app.inject({
      method: 'GET',
      url: `/api/plugins/captain/inbox/${childCard.id}`,
      headers: hub.adminHeaders,
    });
    assert.equal(httpGetRes.statusCode, 200, httpGetRes.body);
    const httpDetail = httpGetRes.json<{ item: CaptainInboxItemFullDetail }>().item;
    assert.equal(httpDetail.fullBody, mcpDetail.fullBody);
    assert.equal(httpDetail.parentMatterId, parentMatterId);
    assert.equal(httpDetail.parentMatterTitle, '核心发布父事项');
    assert.deepEqual(httpDetail.ancestorMatterIds, [parentMatterId]);

    // 1c. Origin session unavailable fallback -> falls back to full untruncated persisted summary!
    adapter.unavailableReadNativeIds.add(childLead.id);
    try {
      const fallbackMcp = await callTool('captain_inbox_get', { itemId: childCard.id });
      assert.equal(fallbackMcp.statusCode, 200, fallbackMcp.body);
      const fbMcpItem = fallbackMcp.json<{ item: CaptainInboxItemFullDetail }>().item;
      assert.equal(fbMcpItem.fullBodySource, 'persisted_summary');
      assert.ok(fbMcpItem.fullBody.length >= 3500 && fbMcpItem.fullBody.includes(tailMarker));

      const fallbackHttp = await hub.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/inbox/${childCard.id}`,
        headers: hub.adminHeaders,
      });
      assert.equal(fallbackHttp.statusCode, 200, fallbackHttp.body);
      const fbHttpItem = fallbackHttp.json<{ item: CaptainInboxItemFullDetail }>().item;
      assert.equal(fbHttpItem.fullBodySource, 'persisted_summary');
      assert.ok(fbHttpItem.fullBody.length >= 3500 && fbHttpItem.fullBody.includes(tailMarker));
    } finally {
      adapter.unavailableReadNativeIds.delete(childLead.id);
    }

    // 1d. sourceKind === 'failed' uses strictTurn: true (does NOT bleed earlier turn's text)
    const oldTurnId = adapter.completeTurn(
      parentLead.id,
      'OLD_PRIOR_TURN_TEXT_MUST_NOT_BLEED_INTO_FAILED_DETAIL',
      'gov-parent-old-ok',
    );
    assert.ok(oldTurnId);
    const failedTurnId = adapter.failTurn(parentLead.id, '', 'gov-parent-failed-1', {
      kind: 'unknown',
      detail: 'Simulated build exit code 137',
      retryable: true,
    });
    await hub.events.queueNative(parentPubId, {
      type: 'turn.failed',
      turnId: failedTurnId,
    });
    await hub.events.publishNative();
    const failedCard = await waitForCondition(async () => {
      const res = await hub.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/inbox?captainId=cap-gov&matterId=${encodeURIComponent(parentMatterId)}`,
        headers: hub.adminHeaders,
      });
      return res
        .json<{ items: CaptainInboxItem[] }>()
        .items.find((i) => i.sourceTurnId === 'gov-parent-failed-1');
    });
    const failedDetailRes = await callTool('captain_inbox_get', { itemId: failedCard.id });
    assert.equal(failedDetailRes.statusCode, 200, failedDetailRes.body);
    const failedDetail = failedDetailRes.json<{ item: CaptainInboxItemFullDetail }>().item;
    assert.equal(failedDetail.sourceKind, 'failed');
    assert.equal(failedDetail.fullBodySource, 'persisted_summary');
    assert.equal(
      failedDetail.fullBody.includes('OLD_PRIOR_TURN_TEXT_MUST_NOT_BLEED_INTO_FAILED_DETAIL'),
      false,
      'strictTurn must prevent bleeding prior turn assistant text into failed turn detail',
    );
    assert.ok(failedDetail.fullBody.includes('Simulated build exit code 137'));
    assert.equal(
      (
        await callTool('captain_inbox_resolve', {
          action: 'dismiss',
          itemId: failedCard.id,
          expectedVersion: failedDetail.version,
        })
      ).statusCode,
      200,
    );

    // -------------------------------------------------------------------------
    // Part 2: captain_inbox_list(matterId) + snooze + REST reopen
    // -------------------------------------------------------------------------
    const peerTurn1 = adapter.failTurn(
      peerLead.id,
      '异步任务重试器执行失败中断，请确认恢复方案。',
      'gov-peer-1',
      { kind: 'unknown', detail: 'async worker retry failed', retryable: true },
    );
    await hub.events.queueNative(peerPubId, { type: 'turn.failed', turnId: peerTurn1 });
    await hub.events.publishNative();

    const peerCard1 = await waitForCondition(async () => {
      const res = await hub.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/inbox?captainId=cap-gov&matterId=${encodeURIComponent(peerMatterId)}`,
        headers: hub.adminHeaders,
      });
      const items = res.json<{ items: CaptainInboxItem[] }>().items;
      return items.find((i) => i.sourceTurnId === 'gov-peer-1');
    });

    const listOnlyPeer = await callTool('captain_inbox_list', { matterId: peerMatterId });
    assert.equal(listOnlyPeer.statusCode, 200, listOnlyPeer.body);
    const peerListItems = listOnlyPeer.json<{ items: CaptainMcpInboxItemView[] }>().items;
    assert.equal(peerListItems.length, 1);
    assert.equal(peerListItems[0]?.itemId, peerCard1.id);

    // Snooze via captain_inbox_resolve with durationMinutes -> 0 messages to peerLead
    const peerSentBeforeSnooze = adapter.sentFor(peerLead.id).length;
    assert.equal(
      (
        await callTool(
          'captain_inbox_resolve',
          { action: 'snooze', itemId: peerCard1.id, durationMinutes: 30 },
          { query: '?access=read' },
        )
      ).statusCode,
      403,
      'read-only cred must be rejected on snooze',
    );
    assert.equal(
      (
        await callTool('captain_inbox_resolve', {
          action: 'snooze',
          itemId: peerCard1.id,
          durationMinutes: 30,
          until: new Date(Date.now() + 60 * 60_000).toISOString(),
        })
      ).statusCode,
      400,
      'cannot pass both durationMinutes and until',
    );
    assert.equal(
      (
        await callTool('captain_inbox_resolve', {
          action: 'snooze',
          itemId: peerCard1.id,
          until: '2020-01-01T00:00:00.000Z',
        })
      ).statusCode,
      400,
      'past until must be rejected',
    );

    const snoozeRes = await callTool('captain_inbox_resolve', {
      action: 'snooze',
      itemId: peerCard1.id,
      expectedVersion: peerCard1.version,
      durationMinutes: 120,
      reason: '等待依赖发布窗口确认',
    });
    assert.equal(snoozeRes.statusCode, 200, snoozeRes.body);
    const snoozeBody = snoozeRes.json<{
      ok: boolean;
      action: string;
      item: CaptainMcpInboxItemView;
      snoozeUntil: string;
    }>();
    assert.equal(snoozeBody.ok, true);
    assert.equal(snoozeBody.action, 'snooze');
    assert.equal(snoozeBody.item.state, 'snoozed');
    assert.ok(snoozeBody.snoozeUntil && Date.parse(snoozeBody.snoozeUntil) > Date.now());
    assert.ok(snoozeBody.item.closeReason?.includes('captain_snooze:'));
    assert.equal(
      adapter.sentFor(peerLead.id).length,
      peerSentBeforeSnooze,
      'snooze MUST send 0 messages to origin lead',
    );

    // Also test snooze with explicit future ISO-8601 `until`
    const futureUntil = new Date(Date.now() + 240 * 60_000).toISOString();
    const snoozeUntilRes = await callTool('captain_inbox_resolve', {
      action: 'snooze',
      itemId: peerCard1.id,
      expectedVersion: snoozeBody.item.version,
      until: futureUntil,
    });
    assert.equal(snoozeUntilRes.statusCode, 200, snoozeUntilRes.body);
    const snoozedV2 = snoozeUntilRes.json<{ item: CaptainMcpInboxItemView }>().item;
    assert.equal(snoozedV2.snoozeUntil, futureUntil);

    // Reopen via REST POST /api/plugins/captain/inbox/:id/reopen -> 0 messages to origin lead
    const reopenHttpRes = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${peerCard1.id}/reopen`,
      headers: hub.adminHeaders,
      payload: {
        expectedVersion: snoozedV2.version,
        note: '窗口已打开，恢复待处理',
      },
    });
    assert.equal(reopenHttpRes.statusCode, 200, reopenHttpRes.body);
    const reopenedHttp = reopenHttpRes.json<{ ok: boolean; item: CaptainInboxItem }>();
    assert.equal(reopenedHttp.ok, true);
    assert.equal(reopenedHttp.item.state, 'open');
    assert.equal(reopenedHttp.item.snoozeUntil, undefined);
    assert.equal(adapter.sentFor(peerLead.id).length, peerSentBeforeSnooze);

    // -------------------------------------------------------------------------
    // Part 3: Atomic handoff (target: 'parent', target: 'matter', Fail-Closed)
    // -------------------------------------------------------------------------
    // 3a. Fail-Closed when target delivery fails: card MUST remain open with unchanged version!
    adapter.failSendNativeIds.add(parentLead.id);
    const childSentBeforeFail = adapter.sentFor(childLead.id).length;
    try {
      const failHandoffRes = await callTool('captain_inbox_handoff', {
        itemId: childCard.id,
        target: 'parent',
        note: '请父事项统筹此子方案评审',
      });
      assert.ok(
        failHandoffRes.statusCode >= 500,
        `expected failure, got ${failHandoffRes.statusCode}: ${failHandoffRes.body}`,
      );

      const afterFailDetail = (await callTool('captain_inbox_get', { itemId: childCard.id })).json<{
        item: CaptainInboxItemFullDetail;
      }>().item;
      assert.equal(afterFailDetail.state, 'open', 'Fail-Closed: card must remain open');
      assert.ok(
        afterFailDetail.version >= mcpDetail.version,
        'Fail-Closed: durable claim released cleanly on terminal send failure',
      );
      assert.equal(afterFailDetail.replyRequestId, undefined);
      assert.equal(afterFailDetail.closeReason, undefined);
      assert.equal(adapter.sentFor(childLead.id).length, childSentBeforeFail);
    } finally {
      adapter.failSendNativeIds.delete(parentLead.id);
    }

    const readyForHandoffDetail = (
      await callTool('captain_inbox_get', { itemId: childCard.id })
    ).json<{ item: CaptainInboxItemFullDetail }>().item;

    // 3b. Atomic handoff target='parent' -> concurrent duplicate callers MUST only deliver ONCE!
    const parentSentBefore = adapter.sentFor(parentLead.id).length;
    const childSentBefore = adapter.sentFor(childLead.id).length;
    const handoffReqId = randomUUID();
    const [parentHandoffRes, duplicateHandoffRes] = await Promise.all([
      callTool('captain_inbox_handoff', {
        itemId: childCard.id,
        target: 'parent',
        expectedVersion: readyForHandoffDetail.version,
        note: '子事项涉及全局发布门禁，交由父主控统一决策',
        requestId: handoffReqId,
      }),
      callTool('captain_inbox_handoff', {
        itemId: childCard.id,
        target: 'parent',
        expectedVersion: readyForHandoffDetail.version,
        note: '并发重复转交请求（必须被 claim-before-send 拒绝且 0 重复投递）',
        requestId: randomUUID(),
      }),
    ]);
    const handoffPair = [parentHandoffRes, duplicateHandoffRes];
    const okHandoffRes = handoffPair.find((r) => r.statusCode === 200);
    const conflictHandoffRes = handoffPair.find((r) => r.statusCode === 409);
    assert.ok(
      okHandoffRes,
      `expected exactly one 200 handoff, got ${handoffPair.map((r) => r.statusCode)}`,
    );
    assert.ok(
      conflictHandoffRes,
      `expected concurrent duplicate handoff to fail 409, got ${handoffPair.map((r) => r.statusCode)}`,
    );
    const parentHandoffBody = okHandoffRes!.json<{
      ok: boolean;
      action: string;
      item: CaptainMcpInboxItemView;
      targetMatterId: string;
      targetSessionId: string;
      requestId: string;
    }>();
    assert.equal(parentHandoffBody.ok, true);
    assert.equal(parentHandoffBody.action, 'handoff');
    assert.equal(parentHandoffBody.targetMatterId, parentMatterId);
    assert.equal(parentHandoffBody.targetSessionId, parentPubId);
    assert.equal(parentHandoffBody.item.state, 'dismissed');
    assert.equal(parentHandoffBody.item.closeReason, `captain_handoff:${parentMatterId}`);
    assert.equal(
      adapter.sentFor(childLead.id).length,
      childSentBefore,
      'handoff MUST send 0 messages to origin lead',
    );
    assert.equal(
      adapter.sentFor(parentLead.id).length,
      parentSentBefore + 1,
      'concurrent duplicate handoff MUST deliver EXACTLY 1 message to target lead',
    );

    const handedMessage = adapter.sentFor(parentLead.id).at(-1)!;
    const parsedEnvelope = parsePeerMessageEnvelope(handedMessage);
    assert.ok(
      parsedEnvelope.meta,
      'Handoff message MUST use canonical <pier-peer-message> envelope',
    );
    assert.equal(parsedEnvelope.meta?.replyMode, 'none');
    assert.ok(
      parsedEnvelope.text.includes(tailMarker),
      'Handoff envelope must carry full 3500-char body',
    );
    assert.ok(parsedEnvelope.text.includes(`originMatterId: ${childMatterId}`));

    // 3c. Top-level matter with target='parent' -> 409 no_parent_matter; self-handoff -> 400
    const noParentRes = await callTool('captain_inbox_handoff', {
      itemId: peerCard1.id,
      target: 'parent',
    });
    assert.equal(noParentRes.statusCode, 409);
    assert.equal(noParentRes.json<{ error: { code: string } }>().error.code, 'no_parent_matter');

    const selfHandoffRes = await callTool('captain_inbox_handoff', {
      itemId: peerCard1.id,
      target: 'matter',
      targetMatterId: peerMatterId,
    });
    assert.equal(selfHandoffRes.statusCode, 400);
    assert.equal(
      selfHandoffRes.json<{ error: { code: string } }>().error.code,
      'invalid_handoff_target',
    );

    // 3d. REST POST /api/plugins/captain/inbox/:id/handoff with target='matter' -> targetMatterId
    const parentSentBeforeHttpHandoff = adapter.sentFor(parentLead.id).length;
    const peerSentBeforeHttpHandoff = adapter.sentFor(peerLead.id).length;
    const httpHandoffRes = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${peerCard1.id}/handoff`,
      headers: hub.adminHeaders,
      payload: {
        target: 'matter',
        targetMatterId: parentMatterId,
        expectedVersion: reopenedHttp.item.version,
        note: '由人工通过 REST 转交至父事项主控',
      },
    });
    assert.equal(httpHandoffRes.statusCode, 200, httpHandoffRes.body);
    const httpHandoffBody = httpHandoffRes.json<{
      ok: boolean;
      item: CaptainInboxItem;
      targetMatterId: string;
    }>();
    assert.equal(httpHandoffBody.ok, true);
    assert.equal(httpHandoffBody.item.state, 'dismissed');
    assert.equal(httpHandoffBody.item.closeReason, `captain_handoff:${parentMatterId}`);
    assert.equal(adapter.sentFor(peerLead.id).length, peerSentBeforeHttpHandoff);
    assert.equal(adapter.sentFor(parentLead.id).length, parentSentBeforeHttpHandoff + 1);
    assert.ok(parsePeerMessageEnvelope(adapter.sentFor(parentLead.id).at(-1)!).meta);

    // 3e & 3f. Regression P1-2 (no wrong-turn borrowing) & P1-3 (SQL pushdown + count aggregation >200)
    const regStore: CaptainStore = pglite
      ? new PostgresCaptainStore(createPgliteContext(pglite))
      : new SqliteCaptainStore(dir);
    try {
      const newerUnrelatedMarker = 'UNRELATED_NEWER_TURN_MUST_NEVER_BE_BORROWED_999';
      adapter.completeTurn(
        peerLead.id,
        `全新无关回复：${newerUnrelatedMarker}`,
        'peer-newer-unrelated',
      );
      const escalationItem = (
        await regStore.createInboxItem({
          id: randomUUID(),
          captainId: 'cap-gov',
          ownerId: 'admin',
          matterId: peerMatterId,
          matterTitle: 'Peer Matter',
          sessionId: peerPubId,
          sessionTitle: 'Peer Lead',
          sourceTurnId: 'escalation:del-synthetic-1:1',
          sourceKind: 'escalation',
          severity: 'urgent',
          priority: 'urgent',
          bucket: 'action_needed',
          verdict: 'decision',
          triageReason: 'escalation',
          summary: '原升级卡片唯一事实正文：等待审批通过上线',
          question: '是否同意该升级放行？',
        })
      ).item;
      const escDetail = (await callTool('captain_inbox_get', { itemId: escalationItem.id })).json<{
        item: CaptainInboxItemFullDetail;
      }>().item;
      assert.equal(escDetail.fullBodySource, 'persisted_summary');
      assert.ok(escDetail.fullBody.includes('原升级卡片唯一事实正文'));
      assert.ok(
        !escDetail.fullBody.includes(newerUnrelatedMarker),
        'escalation item MUST NOT borrow newer unrelated session turn text',
      );

      const buriedItem = (
        await regStore.createInboxItem({
          id: randomUUID(),
          captainId: 'cap-gov',
          ownerId: 'admin',
          matterId: childMatterId,
          matterTitle: 'Child Matter',
          sessionId: childPubId,
          sessionTitle: 'Child Lead',
          sourceTurnId: 'buried-before-205-turn',
          sourceKind: 'triage',
          severity: 'decision',
          priority: 'high',
          bucket: 'action_needed',
          verdict: 'decision',
          summary: '埋在 205 条其他事项卡片之前的目标卡片',
          question: '请确认埋藏卡片可被 matterId 下推检索？',
        })
      ).item;
      for (let idx = 0; idx < 205; idx++) {
        await regStore.createInboxItem({
          id: randomUUID(),
          captainId: 'cap-gov',
          ownerId: 'admin',
          matterId: parentMatterId,
          matterTitle: 'Parent Matter',
          sessionId: parentPubId,
          sessionTitle: 'Parent Lead',
          sourceTurnId: `filler-turn-${idx}`,
          sourceKind: 'triage',
          severity: 'decision',
          priority: 'normal',
          bucket: 'action_needed',
          verdict: 'decision',
          summary: `填充卡片 ${idx}`,
          question: `填充问题 ${idx}？`,
        });
      }
      const countsAfter205 = await regStore.countOpenActionableInboxBySession({
        captainId: 'cap-gov',
        ownerId: 'admin',
      });
      const parentCountRow = countsAfter205.find((r) => r.matterId === parentMatterId);
      const childCountRow = countsAfter205.find((r) => r.matterId === childMatterId);
      assert.ok(
        (parentCountRow?.count ?? 0) >= 205,
        `SQL count aggregation must exceed 200 cap (got ${parentCountRow?.count})`,
      );
      assert.equal(childCountRow?.count, 1, 'buried child item must be counted accurately');

      const buriedBatchRes = await callTool('captain_inbox_batch', {
        action: 'dismiss',
        matterId: childMatterId,
        reason: 'p1_3_pushdown_cleanup',
      });
      assert.equal(buriedBatchRes.statusCode, 200, buriedBatchRes.body);
      const buriedBatch = buriedBatchRes.json<CaptainInboxBatchResult>();
      assert.ok(
        buriedBatch.processed.some((p) => p.itemId === buriedItem.id),
        'batch by matterId MUST find item past 200 unrelated rows via SQL WHERE pushdown',
      );
      await regStore.updateInboxState(escalationItem.id, 'cap-gov', escalationItem.version, {
        state: 'dismissed',
        closeReason: 'test_cleanup',
      });
      for (const filler of await regStore.listInboxItems({
        captainId: 'cap-gov',
        ownerId: 'admin',
        matterId: parentMatterId,
        state: 'open',
        limit: 500,
      })) {
        if (filler.sourceTurnId?.startsWith('filler-turn-')) {
          await regStore.updateInboxState(filler.id, 'cap-gov', filler.version, {
            state: 'dismissed',
            closeReason: 'test_cleanup',
          });
        }
      }
    } finally {
      await regStore.close();
    }

    // -------------------------------------------------------------------------
    // Part 4: captain_inbox_batch & REST POST /inbox/batch (itemIds & matterId)
    // -------------------------------------------------------------------------
    const createPeerCard = async (turnKey: string, q: string) => {
      const turnId = adapter.failTurn(peerLead.id, q, turnKey, {
        kind: 'unknown',
        detail: `batch failure ${turnKey}`,
        retryable: true,
      });
      await hub.events.queueNative(peerPubId, { type: 'turn.failed', turnId });
      await hub.events.publishNative();
      return waitForCondition(async () => {
        const res = await hub.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/inbox?captainId=cap-gov&matterId=${encodeURIComponent(peerMatterId)}`,
          headers: hub.adminHeaders,
        });
        return res
          .json<{ items: CaptainInboxItem[] }>()
          .items.find((i) => i.sourceTurnId === turnKey);
      });
    };

    const batchItem1 = await createPeerCard(
      'gov-batch-1',
      '批量测试 1：选方案 A 还是方案 B？\n- 方案 A：默认\n- 方案 B：备选',
    );
    // Transition batchItem1 to snoozed so it remains resolvable when subsequent turns arrive
    assert.equal(
      (
        await callTool('captain_inbox_resolve', {
          action: 'snooze',
          itemId: batchItem1.id,
          durationMinutes: 60,
        })
      ).statusCode,
      200,
    );
    const batchItem2 = await createPeerCard(
      'gov-batch-2',
      '批量测试 2：选方案 A 还是方案 B？\n- 方案 A：默认\n- 方案 B：备选',
    );
    assert.equal(
      (
        await callTool('captain_inbox_resolve', {
          action: 'snooze',
          itemId: batchItem2.id,
          durationMinutes: 60,
        })
      ).statusCode,
      200,
    );
    const inflightItem = await createPeerCard(
      'gov-batch-inflight',
      '批量测试 3（投递中）：选方案 A 还是方案 B？\n- 方案 A：默认\n- 方案 B：备选',
    );
    const parentBatchKeep = await (async () => {
      const turnId = adapter.failTurn(
        parentLead.id,
        '父事项执行失败需要处理。',
        'gov-parent-keep',
        { kind: 'unknown', detail: 'parent task aborted', retryable: true },
      );
      await hub.events.queueNative(parentPubId, { type: 'turn.failed', turnId });
      await hub.events.publishNative();
      return waitForCondition(async () => {
        const res = await hub.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/inbox?captainId=cap-gov&matterId=${encodeURIComponent(parentMatterId)}`,
          headers: hub.adminHeaders,
        });
        return res
          .json<{ items: CaptainInboxItem[] }>()
          .items.find((i) => i.sourceTurnId === 'gov-parent-keep');
      });
    })();

    // Simulate an inflight reply claim on `inflightItem` using the same backing store
    const inspectStore: CaptainStore = pglite
      ? new PostgresCaptainStore(createPgliteContext(pglite))
      : new SqliteCaptainStore(dir);
    try {
      const claimed = await inspectStore.claimInboxReply(
        inflightItem.id,
        'cap-gov',
        inflightItem.version,
        randomUUID(),
      );
      assert.ok(claimed?.replyRequestId, 'inflight claim should persist');
    } finally {
      await inspectStore.close();
    }

    const peerSentBeforeBatch = adapter.sentFor(peerLead.id).length;
    const parentSentBeforeBatch = adapter.sentFor(parentLead.id).length;

    // 4a. MCP captain_inbox_batch by itemIds: dismisses 2, skips inflight + already-dismissed, fails missing
    assert.equal(
      (
        await callTool(
          'captain_inbox_batch',
          { action: 'dismiss', itemIds: [batchItem1.id] },
          { query: '?access=read' },
        )
      ).statusCode,
      403,
      'read-only cred must be rejected on batch',
    );
    const batchByIdsRes = await callTool('captain_inbox_batch', {
      action: 'dismiss',
      itemIds: [batchItem1.id, batchItem2.id, inflightItem.id, peerCard1.id, 'non-existent-id'],
      reason: '批量核销过期提醒',
    });
    assert.equal(batchByIdsRes.statusCode, 200, batchByIdsRes.body);
    const batchByIds = batchByIdsRes.json<CaptainInboxBatchResult>();
    assert.equal(batchByIds.ok, false);
    assert.equal(batchByIds.action, 'dismiss');
    assert.deepEqual(
      batchByIds.processed.map((p) => p.itemId).sort(),
      [batchItem1.id, batchItem2.id].sort(),
    );
    assert.ok(
      batchByIds.skipped.some(
        (s) => s.itemId === inflightItem.id && s.reason === 'reply_in_progress',
      ),
      'must skip item with inflight reply',
    );
    assert.ok(
      batchByIds.skipped.some(
        (s) => s.itemId === peerCard1.id && s.reason === 'invalid_inbox_state',
      ),
    );
    assert.ok(
      batchByIds.failed.some(
        (f) => f.itemId === 'non-existent-id' && f.code === 'inbox_item_not_found',
      ),
    );
    assert.equal(
      adapter.sentFor(peerLead.id).length,
      peerSentBeforeBatch,
      'batch dismiss MUST send 0 messages to origin lead',
    );

    // 4b. MCP captain_inbox_batch by matterId (archive_progress) + REST POST /inbox/batch
    // Snooze inflightItem? No, keep inflightItem claimed while creating two more resolvable items for peerMatterId:
    const batchItem3 = await createPeerCard(
      'gov-batch-3',
      '批量归档测试 3：选方案 A 还是方案 B？\n- 方案 A：归档\n- 方案 B：保留',
    );
    assert.equal(
      (
        await callTool('captain_inbox_resolve', {
          action: 'snooze',
          itemId: batchItem3.id,
          durationMinutes: 90,
        })
      ).statusCode,
      200,
    );
    const batchItem4 = await createPeerCard(
      'gov-batch-4',
      '批量归档测试 4：选方案 A 还是方案 B？\n- 方案 A：归档\n- 方案 B：保留',
    );
    // Re-seed an inflight claim on a fresh snoozed item so matterId batch also verifies reply_in_progress skip
    const inflightItem2 = await createPeerCard(
      'gov-batch-inflight-2',
      '批量归档测试 5（投递中）：选方案 A 还是方案 B？\n- 方案 A：归档\n- 方案 B：保留',
    );
    // Wait: creating inflightItem2 may reconcile open batchItem4, so snooze batchItem4 first!
    const inspectStore2: CaptainStore = pglite
      ? new PostgresCaptainStore(createPgliteContext(pglite))
      : new SqliteCaptainStore(dir);
    try {
      const latest4 = await inspectStore2.getInboxItem(batchItem4.id);
      if (latest4 && latest4.state !== 'open') {
        await inspectStore2.updateInboxState(latest4.id, 'cap-gov', latest4.version, {
          state: 'snoozed',
          snoozeUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
        });
      }
      const claimed2 = await inspectStore2.claimInboxReply(
        inflightItem2.id,
        'cap-gov',
        inflightItem2.version,
        randomUUID(),
      );
      assert.ok(claimed2?.replyRequestId);
    } finally {
      await inspectStore2.close();
    }
    const batchByMatterRes = await callTool('captain_inbox_batch', {
      action: 'archive_progress',
      matterId: peerMatterId,
      reason: '该事项阶段播报统一归档',
      learnScope: 'matter',
    });
    assert.equal(batchByMatterRes.statusCode, 200, batchByMatterRes.body);
    const batchByMatter = batchByMatterRes.json<CaptainInboxBatchResult>();
    assert.equal(batchByMatter.ok, true);
    assert.deepEqual(
      batchByMatter.processed.map((p) => p.itemId).sort(),
      [batchItem3.id, batchItem4.id].sort(),
    );
    assert.ok(
      batchByMatter.skipped.some(
        (s) => s.itemId === inflightItem2.id && s.reason === 'reply_in_progress',
      ),
    );
    assert.equal(adapter.sentFor(peerLead.id).length, peerSentBeforeBatch);

    // Parent matter item must remain completely untouched, then settle it via REST POST /inbox/batch
    const restBatchRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/inbox/batch',
      headers: hub.adminHeaders,
      payload: {
        action: 'dismiss',
        matterId: parentMatterId,
        reason: '人工通过 REST 批量清理',
      },
    });
    assert.equal(restBatchRes.statusCode, 200, restBatchRes.body);
    const restBatch = restBatchRes.json<CaptainInboxBatchResult>();
    assert.equal(restBatch.ok, true);
    assert.deepEqual(
      restBatch.processed.map((p) => p.itemId),
      [parentBatchKeep.id],
    );
    assert.equal(adapter.sentFor(parentLead.id).length, parentSentBeforeBatch);
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function runGovernanceAclFailClosedSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-gov-acl-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new GovernanceTestAdapter();
  const leadA1 = adapter.addSession('租户A主控1', dir);
  const leadA2 = adapter.addSession('租户A主控2', dir);
  const leadB = adapter.addSession('租户B主控', dir);
  const sessionOwner = new Map<string, string>();
  let revokeB = false;

  const wsId = hostname();
  const capASession = `${V2_TEST_SOURCE}.gov-cap-a`;
  const capBSession = `${V2_TEST_SOURCE}.gov-cap-b`;

  const seedStore: CaptainStore = pglite
    ? new PostgresCaptainStore(createPgliteContext(pglite))
    : new SqliteCaptainStore(dir);
  await seedStore.init?.();
  for (const [id, ownerId, sessionId] of [
    ['cap-gov-a', 'user-a', capASession],
    ['cap-gov-b', 'user-b', capBSession],
  ] as const) {
    await seedStore.createCaptain({
      workspaceId: wsId,
      ownerId,
      id,
      name: `船长-${ownerId}`,
      agent: 'codex',
      cwd: dir,
      sessionId,
      generation: 1,
    });
    await seedStore.createGeneration({
      captainId: id,
      generation: 1,
      createRequestId: randomUUID(),
      sessionId,
      state: 'active',
    });
    await seedStore.saveSubject(id, { id: ownerId, role: 'user' });
  }
  await seedStore.close();

  const policy: HubAuthPolicy = {
    async resolvePrincipal(req) {
      if (req.headers.authorization === 'Bearer tok-gov-a') return { id: 'user-a', role: 'user' };
      if (req.headers.authorization === 'Bearer tok-gov-b') return { id: 'user-b', role: 'user' };
      return undefined;
    },
    async authorizeSession(principal, _action, ctx) {
      if (principal.role === 'admin') return true;
      const owner = sessionOwner.get(ctx.sessionId);
      if (owner === principal.id) return !(principal.id === 'user-b' && revokeB);
      return false;
    },
    async authorizeResource(principal, _action, ctx) {
      if (principal.role === 'admin') return true;
      if (ctx.resourceType === 'device' || ctx.pluginId === 'captain') return true;
      if (ctx.pluginId === 'matters') {
        if (ctx.ownerId === principal.id) return !(principal.id === 'user-b' && revokeB);
        return false;
      }
      return false;
    },
  };

  const hub = await startCaptainV2Hub({ dir, adapter, pglite, policy });

  try {
    const headersA = { authorization: 'Bearer tok-gov-a' };
    const headersB = { authorization: 'Bearer tok-gov-b' };

    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const pubA1 = catalog.find((s) => s.nativeId === leadA1.id)!.id;
    const pubA2 = catalog.find((s) => s.nativeId === leadA2.id)!.id;
    const pubB = catalog.find((s) => s.nativeId === leadB.id)!.id;
    sessionOwner.set(pubA1, 'user-a');
    sessionOwner.set(pubA2, 'user-a');
    sessionOwner.set(pubB, 'user-b');

    const matterA1Id = (
      (
        await hub.app.inject({
          method: 'POST',
          url: '/api/matters/bootstrap',
          headers: headersA,
          payload: { title: 'A核心事项', summary: '仅A可见', coordinatorSessionId: pubA1 },
        })
      ).json() as { matter: { id: string } }
    ).matter.id;

    const matterA2Id = (
      (
        await hub.app.inject({
          method: 'POST',
          url: '/api/matters/bootstrap',
          headers: headersA,
          payload: { title: 'A隔离目标事项', summary: '仅A可见', coordinatorSessionId: pubA2 },
        })
      ).json() as { matter: { id: string } }
    ).matter.id;

    const matterBId = (
      (
        await hub.app.inject({
          method: 'POST',
          url: '/api/matters/bootstrap',
          headers: headersB,
          payload: { title: 'B协作事项', summary: '仅B可见', coordinatorSessionId: pubB },
        })
      ).json() as { matter: { id: string } }
    ).matter.id;

    const turnA1 = adapter.failTurn(leadA1.id, 'A 执行失败中断，需确认。', 'acl-gov-a1', {
      kind: 'unknown',
      detail: 'tenant A failure',
      retryable: true,
    });
    await hub.events.queueNative(pubA1, { type: 'turn.failed', turnId: turnA1 });
    const turnB = adapter.failTurn(leadB.id, 'B 执行失败中断，需确认。', 'acl-gov-b1', {
      kind: 'unknown',
      detail: 'tenant B failure',
      retryable: true,
    });
    await hub.events.queueNative(pubB, { type: 'turn.failed', turnId: turnB });
    await hub.events.publishNative();

    const itemA1 = await waitForCondition(async () => {
      const boot = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap',
          headers: headersA,
        })
      ).json<CaptainBootstrapResponse>();
      return boot.decisions[0];
    });
    const itemB = await waitForCondition(async () => {
      const boot = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap',
          headers: headersB,
        })
      ).json<CaptainBootstrapResponse>();
      return boot.decisions[0];
    });

    const invokeTool = (
      toolName: string,
      payload: Record<string, unknown>,
      callerSessionId?: string,
    ) =>
      hub.app.inject({
        method: 'POST',
        url: `/api/agent/tools/${toolName}`,
        headers: {
          ...hub.adminHeaders,
          ...(callerSessionId !== undefined && { 'x-pier-mcp-session-id': callerSessionId }),
        },
        payload,
      });

    // 1. Cross-tenant matter targeting -> 403 forbidden (0 msgs delivered across tenants!)
    const leadA1SentBefore = adapter.sentFor(leadA1.id).length;
    const crossHandoffMcp = await invokeTool(
      'captain_inbox_handoff',
      { itemId: itemB.id, target: 'matter', targetMatterId: matterA1Id },
      capBSession,
    );
    assert.equal(crossHandoffMcp.statusCode, 403, crossHandoffMcp.body);
    assert.equal(adapter.sentFor(leadA1.id).length, leadA1SentBefore);

    const crossHandoffHttp = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${itemB.id}/handoff`,
      headers: headersB,
      payload: { target: 'matter', targetMatterId: matterA1Id },
    });
    assert.equal(crossHandoffHttp.statusCode, 403, crossHandoffHttp.body);
    assert.equal(adapter.sentFor(leadA1.id).length, leadA1SentBefore);

    assert.equal(
      (
        await invokeTool(
          'captain_inbox_batch',
          { action: 'dismiss', matterId: matterA1Id },
          capBSession,
        )
      ).statusCode,
      403,
    );
    assert.equal(
      (await invokeTool('captain_inbox_list', { matterId: matterA1Id }, capBSession)).statusCode,
      403,
    );
    assert.equal(
      (
        await hub.app.inject({
          method: 'POST',
          url: '/api/plugins/captain/inbox/batch',
          headers: headersB,
          payload: { action: 'dismiss', matterId: matterA1Id },
        })
      ).statusCode,
      403,
    );

    // Cross-tenant itemId access blocked
    assert.equal(
      (await invokeTool('captain_inbox_get', { itemId: itemA1.id }, capBSession)).statusCode,
      404,
    );
    assert.equal(
      (
        await hub.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/inbox/${itemA1.id}`,
          headers: headersB,
        })
      ).statusCode,
      404,
    );

    // 2. Isolate matterA2 -> handoff to isolated targetMatterId MUST return 403 matter_isolated
    const isoA2 = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-gov-a/exclusions',
      headers: headersA,
      payload: { matterId: matterA2Id, mode: 'isolate' },
    });
    assert.equal(isoA2.statusCode, 200, isoA2.body);

    const handoffToIsolated = await invokeTool(
      'captain_inbox_handoff',
      { itemId: itemA1.id, target: 'matter', targetMatterId: matterA2Id },
      capASession,
    );
    assert.equal(handoffToIsolated.statusCode, 403);
    assert.equal(
      handoffToIsolated.json<{ error: { code: string } }>().error.code,
      'matter_isolated',
    );
    assert.equal(adapter.sentFor(leadA2.id).length, 0);

    // 3. Isolate matterA1 -> get / GET /inbox/:id / snooze / batch / handoff / reopen ALL 403 matter_isolated
    const isoA1 = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-gov-a/exclusions',
      headers: headersA,
      payload: { matterId: matterA1Id, mode: 'isolate' },
    });
    assert.equal(isoA1.statusCode, 200, isoA1.body);

    for (const res of [
      await invokeTool('captain_inbox_get', { itemId: itemA1.id }, capASession),
      await invokeTool(
        'captain_inbox_resolve',
        { action: 'snooze', itemId: itemA1.id, durationMinutes: 30 },
        capASession,
      ),
      await invokeTool(
        'captain_inbox_batch',
        { action: 'dismiss', matterId: matterA1Id },
        capASession,
      ),
      await invokeTool(
        'captain_inbox_handoff',
        { itemId: itemA1.id, target: 'matter', targetMatterId: matterA2Id },
        capASession,
      ),
      await hub.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/inbox/${itemA1.id}`,
        headers: headersA,
      }),
      await hub.app.inject({
        method: 'POST',
        url: '/api/plugins/captain/inbox/batch',
        headers: headersA,
        payload: { action: 'dismiss', matterId: matterA1Id },
      }),
      await hub.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/inbox/${itemA1.id}/handoff`,
        headers: headersA,
        payload: { target: 'matter', targetMatterId: matterA2Id },
      }),
      await hub.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/inbox/${itemA1.id}/reopen`,
        headers: headersA,
        payload: {},
      }),
    ]) {
      assert.equal(res.statusCode, 403, res.body);
      assert.equal(res.json<{ error: { code: string } }>().error.code, 'matter_isolated');
    }

    // 4. Dynamically revoked ACL for User B -> 403 Fail-Closed across all new endpoints & tools
    revokeB = true;
    assert.equal(
      (await invokeTool('captain_inbox_get', { itemId: itemB.id }, capBSession)).statusCode,
      403,
    );
    assert.equal(
      (
        await hub.app.inject({
          method: 'GET',
          url: `/api/plugins/captain/inbox/${itemB.id}`,
          headers: headersB,
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await invokeTool(
          'captain_inbox_batch',
          { action: 'dismiss', matterId: matterBId },
          capBSession,
        )
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await invokeTool(
          'captain_inbox_handoff',
          { itemId: itemB.id, target: 'matter', targetMatterId: matterA1Id },
          capBSession,
        )
      ).statusCode,
      403,
    );
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain v0.16.57 inbox governance lifecycle (SQLite)', async () => {
  await runFullGovernanceSuite('sqlite');
});

test('Captain v0.16.57 inbox governance lifecycle (PGlite / PostgreSQL)', async () => {
  await runFullGovernanceSuite('postgres');
});

test('Captain v0.16.57 inbox governance ACL, cross-tenant & isolation fail-closed (SQLite)', async () => {
  await runGovernanceAclFailClosedSuite('sqlite');
});

test('Captain v0.16.57 inbox governance ACL, cross-tenant & isolation fail-closed (PGlite / PostgreSQL)', async () => {
  await runGovernanceAclFailClosedSuite('postgres');
});
