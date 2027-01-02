import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Command } from 'commander';
import { PGlite } from '@electric-sql/pglite';
import { PierError } from '../../../packages/core/src/index.ts';
import type {
  PierPluginServerHost,
  PluginOperationRecord,
} from '../../../packages/core/src/plugin.ts';
import type { HubAuthPolicy } from '../../../apps/daemon/src/hub-policy.ts';
import type { SessionMcpCredentials } from '../../../apps/daemon/src/storage/session-mcp-credentials.ts';
import { registerCaptainCli } from '../src/cli.ts';
import {
  buildDelegateToCaptainPrompt,
  type CaptainMcpInboxItemView,
} from '../src/delegate-prompt.ts';
import { CaptainEventPublisher } from '../src/events.ts';
import {
  PostgresCaptainStore,
  SqliteCaptainStore,
  inboxItemToDecisionCard,
  type CaptainBootstrapResponse,
  type CaptainInboxItem,
  type CaptainStore,
  type CaptainTriagePolicy,
} from '../src/index.ts';
import { CaptainInboxService } from '../src/service-inbox.ts';
import {
  TriageTestAdapter,
  V2_TEST_SOURCE,
  createPgliteContext,
  startCaptainV2Hub,
  waitForCondition,
} from './helpers.ts';

test('buildDelegateToCaptainPrompt builds complete redacted two-branch triage SOP without legacy blind-reply directive', () => {
  const now = '2027-01-01T01:24:00.000Z';
  const item: CaptainInboxItem = {
    id: 'item-delegate-unit-1',
    captainId: 'cap-1',
    ownerId: 'admin',
    matterId: 'matter-1',
    matterTitle: 'Platform Daily',
    sessionId: 'agy.source.lead-1',
    sessionTitle: 'Platform Daily主控',
    sourceTurnId: 'turn-3292',
    bucket: 'action_needed',
    priority: 'high',
    severity: 'decision',
    sourceKind: 'triage',
    question:
      'Track B #2 方案 A（18:02 CST 自动灰度）还是方案 B（提前找审批人审批）？需要明确给出选择。',
    whyNeedsUser: '存在未决方案取舍，需要你选定执行方向。',
    evidence: [
      '方案 A：18:02 自动免审灰度',
      '方案 B：提前走审批流，路径 /home/demo-user/projects/app/.env',
    ],
    options: [
      { id: 'opt-a', label: '方案 A', effect: '18:02 自动无审批灰度', recommended: true },
      { id: 'opt-b', label: '方案 B', effect: '提前找审批人审批' },
    ],
    triageReason: 'option_tradeoff',
    verdict: 'decision',
    summary:
      '完整上下文：\n- 已检查 token=sk-supersecret1234567890abcd\n- 正常摘要行：双分支待确认',
    state: 'open',
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  const card = inboxItemToDecisionCard(item);
  const prompt = buildDelegateToCaptainPrompt({
    item,
    card,
    delegatedVersion: 3,
    userNote: '先核查是不是旧回执；Bearer mysecrettokenvalue123456 绝不能泄露',
  });

  // Required structured metadata & full question / options / context
  assert.ok(prompt.includes('itemId: item-delegate-unit-1'));
  assert.ok(prompt.includes('version: 3'));
  assert.ok(prompt.includes('matterId: matter-1'));
  assert.ok(prompt.includes('matterTitle: Platform Daily'));
  assert.ok(prompt.includes('sourceSessionId: agy.source.lead-1'));
  assert.ok(prompt.includes('sourceTurnId: turn-3292'));
  assert.ok(prompt.includes('sourceKind: triage'));
  assert.ok(prompt.includes('triageReason: option_tradeoff'));
  assert.ok(prompt.includes('Track B #2 方案 A（18:02 CST 自动灰度）还是方案 B'));
  assert.ok(prompt.includes('[推荐] 方案 A'));
  assert.ok(prompt.includes('方案 B'));
  assert.ok(prompt.includes('双分支待确认'));

  // Two-branch read-first SOP present
  assert.ok(prompt.includes('session_read'));
  assert.ok(prompt.includes('captain_inbox_list'));
  assert.ok(prompt.includes('captain_inbox_resolve'));
  assert.ok(prompt.includes('分支 A'));
  assert.ok(prompt.includes('严禁向原主控'));
  assert.ok(prompt.includes('分支 B'));
  assert.ok(prompt.includes('绝不越权'));
  assert.ok(prompt.includes('authorizationBasis'));

  // Legacy dangerous blind-reply prompt strictly removed
  assert.equal(prompt.includes('请代表我处理'), false);
  assert.equal(prompt.includes('向原主控回复最终决定'), false);

  // Secrets & absolute paths redacted
  assert.equal(prompt.includes('sk-supersecret1234567890abcd'), false);
  assert.equal(prompt.includes('mysecrettokenvalue123456'), false);
  assert.equal(prompt.includes('/home/demo-user/projects/app/.env'), false);
  assert.equal(prompt.includes('/home/demo-user'), false);
  assert.ok(prompt.includes('[path]'));
});

async function runDelegateAndMcpLifecycleSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-e3-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const lead = adapter.addSession('核心发布主控', dir);
  const replacementLead = adapter.addSession('新任发布主控', dir);
  const hub = await startCaptainV2Hub({ dir, adapter, pglite });

  try {
    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const leadPubId = catalog.find((s) => s.nativeId === lead.id)!.id;
    const replacementPubId = catalog.find((s) => s.nativeId === replacementLead.id)!.id;

    const matterRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: { title: '发布门禁治理', summary: '灰度发布决策', coordinatorSessionId: leadPubId },
    });
    assert.equal(matterRes.statusCode, 200, matterRes.body);
    const matterId = (matterRes.json() as { matter: { id: string } }).matter.id;

    const startReqId = randomUUID();
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-e3',
        name: '甄别船长',
        agent: 'codex',
        cwd: dir,
        requestId: startReqId,
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const capSessionId = (startRes.json() as { sessionId: string }).sessionId;
    const capNativeId = [...adapter.sessions.values()].find((s) =>
      capSessionId.endsWith(`.${s.id}`),
    )!.id;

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

    const createDecisionCard = async (turnKey: string, text: string) => {
      const turnId = adapter.failTurn(lead.id, text, turnKey, {
        kind: 'unknown',
        detail: `failed ${turnKey}`,
        retryable: true,
      });
      await hub.events.queueNative(leadPubId, { type: 'turn.failed', turnId });
      await hub.events.publishNative();
      return waitForCondition(async () => {
        const res = await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-e3',
          headers: hub.adminHeaders,
        });
        const body = res.json<CaptainBootstrapResponse>();
        return body.decisions.find((d) => d.sessionId === leadPubId);
      });
    };

    const callTool = (
      toolName: string,
      payload: Record<string, unknown>,
      opts?: { headers?: Record<string, string>; query?: string },
    ) =>
      hub.app.inject({
        method: 'POST',
        url: `/api/agent/tools/${toolName}${opts?.query ?? ''}`,
        headers: opts?.headers ?? rwHeaders,
        payload,
      });

    // 1. Delegate transitions open -> delegated (NOT replied), sends structured prompt to Captain, 0 msgs to lead
    const card1 = await createDecisionCard(
      'e3-turn-1',
      '请拍板选择缓存实现方案：\n- **方案 A（推荐）**：引入本地 LRU 缓存\n- **方案 B**：每次直接查询数据库\n选方案 A 还是方案 B？',
    );
    const leadSentBefore1 = adapter.sentFor(lead.id).length;
    const capSentBefore1 = adapter.sentFor(capNativeId).length;

    const del1Res = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${card1.id}/decide`,
      headers: hub.adminHeaders,
      payload: { delegateToCaptain: true, replyText: '先查一下是否已落实' },
    });
    assert.equal(del1Res.statusCode, 200, del1Res.body);
    const del1Body = del1Res.json<{ ok: boolean; receiptNote: string; item: CaptainInboxItem }>();
    assert.equal(del1Body.ok, true);
    assert.equal(del1Body.item.state, 'delegated');
    assert.equal(del1Body.item.replyRequestId, undefined);
    assert.equal(del1Body.item.version, 3);
    assert.ok(del1Body.receiptNote.includes('交给船长甄别'));
    assert.equal(adapter.sentFor(lead.id).length, leadSentBefore1, '0 msgs to lead on delegate');
    assert.equal(adapter.sentFor(capNativeId).length, capSentBefore1 + 1);

    const prompt1 = adapter.sentFor(capNativeId).at(-1)!;
    assert.ok(prompt1.includes(`itemId: ${card1.id}`));
    assert.ok(prompt1.includes(`version: ${del1Body.item.version}`));
    assert.ok(prompt1.includes(`matterId: ${matterId}`));
    assert.ok(prompt1.includes(`sourceSessionId: ${leadPubId}`));
    assert.ok(prompt1.includes('sourceTurnId: e3-turn-1'));
    assert.ok(prompt1.includes('triageReason: l0_turn_failed'));
    assert.ok(prompt1.includes('先查一下是否已落实'));
    assert.ok(prompt1.includes('分支 A') && prompt1.includes('分支 B'));
    assert.equal(prompt1.includes('向原主控回复最终决定'), false);
    assert.equal(prompt1.includes('请代表我处理'), false);

    // Bootstrap open decisions is now 0, while /inbox?state=delegated exposes it
    const bootAfterDel1 = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-e3',
        headers: hub.adminHeaders,
      })
    ).json<CaptainBootstrapResponse>();
    assert.equal(bootAfterDel1.decisions.length, 0);

    const httpDelegated = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/inbox?captainId=cap-e3&state=delegated',
      headers: hub.adminHeaders,
    });
    assert.equal(httpDelegated.statusCode, 200);
    assert.equal(httpDelegated.json<{ items: CaptainInboxItem[] }>().items[0]?.id, card1.id);

    const invalidStateRes = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/inbox?state=not_a_real_state',
      headers: hub.adminHeaders,
    });
    assert.equal(invalidStateRes.statusCode, 400);

    // 2. captain_inbox_list (works on read-only AND read-write access)
    const roListRes = await callTool('captain_inbox_list', {}, { query: '?access=read' });
    assert.equal(roListRes.statusCode, 200, roListRes.body);
    const listed = roListRes.json<{ items: CaptainMcpInboxItemView[] }>().items;
    assert.equal(listed.length, 1);
    const view1 = listed[0]!;
    assert.equal(view1.itemId, card1.id);
    assert.equal(view1.version, del1Body.item.version);
    assert.equal(view1.state, 'delegated');
    assert.equal(view1.matterId, matterId);
    assert.equal(view1.sessionId, leadPubId);
    assert.equal(view1.sourceTurnId, 'e3-turn-1');
    assert.equal(view1.triageReason, 'l0_turn_failed');
    assert.ok(view1.question.includes('执行异常中断'));
    assert.ok(view1.options.length >= 2);
    assert.ok(view1.summary.length > 0);
    assert.ok(Array.isArray(view1.context) && view1.context.length > 0);

    // Read-only access MUST be rejected on captain_inbox_resolve
    const roResolveRes = await callTool(
      'captain_inbox_resolve',
      { action: 'dismiss', itemId: card1.id, expectedVersion: view1.version },
      { query: '?access=read' },
    );
    assert.equal(roResolveRes.statusCode, 403);

    // Optimistic lock mismatch -> 409 with zero mutation
    const staleRes = await callTool('captain_inbox_resolve', {
      action: 'dismiss',
      itemId: card1.id,
      expectedVersion: view1.version + 99,
    });
    assert.equal(staleRes.statusCode, 409);

    // 3. Action 1: dismiss -> silent close, closeReason persisted, triageReason preserved, 0 msgs to lead
    const dismissRes = await callTool('captain_inbox_resolve', {
      action: 'dismiss',
      itemId: card1.id,
      expectedVersion: view1.version,
      reason: '经查原会话已落实，属误报',
    });
    assert.equal(dismissRes.statusCode, 200, dismissRes.body);
    const dismissBody = dismissRes.json<{ ok: boolean; item: CaptainMcpInboxItemView }>();
    assert.equal(dismissBody.ok, true);
    assert.equal(dismissBody.item.state, 'dismissed');
    assert.equal(dismissBody.item.triageReason, 'l0_turn_failed');
    assert.ok(dismissBody.item.closeReason?.includes('captain_dismiss:'));
    assert.equal(
      adapter.sentFor(lead.id).length,
      leadSentBefore1,
      'dismiss MUST send 0 messages to origin lead',
    );

    // 4. Action 2: archive_progress (with learnScope: 'matter') -> archived + digest + policy, 0 msgs to lead
    const card2 = await createDecisionCard(
      'e3-turn-2',
      '请确认是否要改用方案 A 还是方案 B 处理灰度限流？\n- 方案 A：固定窗口\n- 方案 B：令牌桶',
    );
    const del2Res = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${card2.id}/decide`,
      headers: hub.adminHeaders,
      payload: { delegateToCaptain: true },
    });
    assert.equal(del2Res.statusCode, 200);
    const del2Item = del2Res.json<{ item: CaptainInboxItem }>().item;
    const leadBeforeArchive = adapter.sentFor(lead.id).length;

    const archiveRes = await callTool('captain_inbox_resolve', {
      action: 'archive_progress',
      itemId: card2.id,
      expectedVersion: del2Item.version,
      reason: '纯进展播报',
      learnScope: 'matter',
      note: '船长归档该事项常规播报',
    });
    assert.equal(archiveRes.statusCode, 200, archiveRes.body);
    const archiveBody = archiveRes.json<{
      ok: boolean;
      item: CaptainMcpInboxItemView;
      policy?: CaptainTriagePolicy;
    }>();
    assert.equal(archiveBody.ok, true);
    assert.equal(archiveBody.item.state, 'archived');
    assert.ok(archiveBody.item.closeReason?.includes('captain_archive:'));
    assert.equal(archiveBody.policy?.patternKind, 'matter');
    assert.equal(archiveBody.policy?.action, 'digest');
    assert.equal(
      adapter.sentFor(lead.id).length,
      leadBeforeArchive,
      'archive_progress MUST send 0 messages to origin lead',
    );

    // Remove the learned matter policy so subsequent test cards on this matter surface normally
    const delPolRes = await hub.app.inject({
      method: 'DELETE',
      url: `/api/plugins/captain/policies/${archiveBody.policy!.id}`,
      headers: hub.adminHeaders,
    });
    assert.equal(delPolRes.statusCode, 200);

    // 5. Action 3: reopen -> returns delegated item back to open with verification note, user can decide cleanly
    const card3 = await createDecisionCard('e3-turn-3', '高风险确认：请确认是否立即清理旧分区表？');
    const del3Item = (
      await hub.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/inbox/${card3.id}/decide`,
        headers: hub.adminHeaders,
        payload: { delegateToCaptain: true },
      })
    ).json<{ item: CaptainInboxItem }>().item;
    const leadBeforeReopen = adapter.sentFor(lead.id).length;

    const reopenRes = await callTool('captain_inbox_resolve', {
      action: 'reopen',
      itemId: card3.id,
      expectedVersion: del3Item.version,
      note: '已核实涉及不可逆删表，需你亲自拍板',
      question: '确认是否立即执行不可逆旧分区表清理？',
    });
    assert.equal(reopenRes.statusCode, 200, reopenRes.body);
    const reopenBody = reopenRes.json<{
      ok: boolean;
      item: CaptainMcpInboxItemView;
      note?: string;
    }>();
    assert.equal(reopenBody.item.state, 'open');
    assert.equal(reopenBody.item.replyRequestId, undefined);
    assert.ok(reopenBody.item.closeReason?.includes('captain_reopen:'));
    assert.equal(reopenBody.note, '已核实涉及不可逆删表，需你亲自拍板');
    assert.equal(
      adapter.sentFor(lead.id).length,
      leadBeforeReopen,
      'reopen MUST send 0 messages to origin lead',
    );

    const bootAfterReopen = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-e3',
        headers: hub.adminHeaders,
      })
    ).json<CaptainBootstrapResponse>();
    assert.equal(bootAfterReopen.decisions.length, 1);
    assert.equal(bootAfterReopen.decisions[0]?.id, card3.id);
    assert.ok(bootAfterReopen.decisions[0]?.question.includes('不可逆旧分区表清理'));

    // User decides on the reopened card -> succeeds with no stale-claim conflict!
    const userDecideReopened = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${card3.id}/decide`,
      headers: hub.adminHeaders,
      payload: { optionId: bootAfterReopen.decisions[0]!.options[1]!.id },
    });
    assert.equal(userDecideReopened.statusCode, 200, userDecideReopened.body);
    assert.equal(userDecideReopened.json<{ item: CaptainInboxItem }>().item.state, 'replied');
    assert.equal(adapter.sentFor(lead.id).length, leadBeforeReopen + 1);

    // 6. Action 4: reply -> requires authorizationBasis, delivers to lead, records replyRequestId
    const card4 = await createDecisionCard(
      'e3-turn-4',
      '请确认选择发布窗口：\n- 方案 A：18:02 自动执行\n- 方案 B：明天 10:00 执行\n选方案 A 还是方案 B？',
    );
    const del4Item = (
      await hub.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/inbox/${card4.id}/decide`,
        headers: hub.adminHeaders,
        payload: { delegateToCaptain: true },
      })
    ).json<{ item: CaptainInboxItem }>().item;

    // Missing authorizationBasis -> 400
    const badReplyRes = await callTool('captain_inbox_resolve', {
      action: 'reply',
      itemId: card4.id,
      expectedVersion: del4Item.version,
      replyText: '擅自拍板执行方案 A',
    });
    assert.equal(badReplyRes.statusCode, 400);

    const leadBeforeReply = adapter.sentFor(lead.id).length;
    const explicitReqId = randomUUID();
    const replyRes = await callTool('captain_inbox_resolve', {
      action: 'reply',
      itemId: card4.id,
      expectedVersion: del4Item.version,
      replyText: '按用户明确授权执行方案 A（18:02 自动灰度）',
      authorizationBasis: '用户补充说明已明确授权低风险方案 A',
      requestId: explicitReqId,
    });
    assert.equal(replyRes.statusCode, 200, replyRes.body);
    const replyBody = replyRes.json<{
      ok: boolean;
      item: CaptainMcpInboxItemView;
      replyRequestId: string;
    }>();
    assert.equal(replyBody.item.state, 'replied');
    assert.equal(replyBody.replyRequestId, explicitReqId);
    assert.equal(replyBody.item.replyRequestId, explicitReqId);
    assert.ok(replyBody.item.closeReason?.includes('captain_reply:'));
    assert.equal(adapter.sentFor(lead.id).length, leadBeforeReply + 1);
    assert.equal(adapter.sentFor(lead.id).at(-1), '按用户明确授权执行方案 A（18:02 自动灰度）');

    // 7. lead_session_changed protection on action: 'reply'
    const card5 = await createDecisionCard('e3-turn-5', '请确认是否发布新版本？');
    const del5Item = (
      await hub.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/inbox/${card5.id}/decide`,
        headers: hub.adminHeaders,
        payload: { delegateToCaptain: true },
      })
    ).json<{ item: CaptainInboxItem }>().item;

    // Rotate matter coordinator away from `leadPubId`
    const bindReplacement = await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${encodeURIComponent(matterId)}/sessions`,
      headers: hub.adminHeaders,
      payload: { sessionId: replacementPubId, role: 'coordinator' },
    });
    assert.equal(bindReplacement.statusCode, 200, bindReplacement.body);
    const demoteOld = await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${encodeURIComponent(matterId)}/sessions`,
      headers: hub.adminHeaders,
      payload: { sessionId: leadPubId, role: 'member' },
    });
    assert.equal(demoteOld.statusCode, 200, demoteOld.body);

    const leadBeforeStaleReply = adapter.sentFor(lead.id).length;
    const staleLeadReply = await callTool('captain_inbox_resolve', {
      action: 'reply',
      itemId: card5.id,
      expectedVersion: del5Item.version,
      replyText: '批准发布',
      authorizationBasis: '用户明确授权',
    });
    assert.equal(staleLeadReply.statusCode, 409, staleLeadReply.body);
    assert.equal(
      staleLeadReply.json<{ error: { code: string } }>().error.code,
      'lead_session_changed',
    );
    assert.equal(
      adapter.sentFor(lead.id).length,
      leadBeforeStaleReply,
      'must NOT send to demoted/stale lead session',
    );
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('E3 delegate prompt + delegated state + captain_inbox_list/resolve 4 actions (SQLite)', async () => {
  await runDelegateAndMcpLifecycleSuite('sqlite');
});

test('E3 delegate prompt + delegated state + captain_inbox_list/resolve 4 actions (PGlite / PostgreSQL)', async () => {
  await runDelegateAndMcpLifecycleSuite('postgres');
});

async function runMcpInboxAclFailClosedSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-e3-acl-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const leadA = adapter.addSession('用户A主控', dir);
  const leadB = adapter.addSession('用户B主控', dir);
  const sessionOwner = new Map<string, string>();
  let revokeB = false;

  const wsId = hostname();
  const capASession = `${V2_TEST_SOURCE}.cap-session-a`;
  const capBSession = `${V2_TEST_SOURCE}.cap-session-b`;
  const capARetiredSession = `${V2_TEST_SOURCE}.cap-session-a-retired`;

  const seedStore: CaptainStore = pglite
    ? new PostgresCaptainStore(createPgliteContext(pglite))
    : new SqliteCaptainStore(dir);
  await seedStore.init?.();
  await seedStore.createCaptain({
    workspaceId: wsId,
    ownerId: 'user-a',
    id: 'cap-a',
    name: '船长A',
    agent: 'codex',
    cwd: dir,
    sessionId: capASession,
    generation: 2,
  });
  await seedStore.createGeneration({
    captainId: 'cap-a',
    generation: 1,
    createRequestId: randomUUID(),
    sessionId: capARetiredSession,
    state: 'retired',
  });
  await seedStore.createGeneration({
    captainId: 'cap-a',
    generation: 2,
    createRequestId: randomUUID(),
    sessionId: capASession,
    state: 'active',
  });
  await seedStore.saveSubject('cap-a', { id: 'user-a', role: 'user' });

  await seedStore.createCaptain({
    workspaceId: wsId,
    ownerId: 'user-b',
    id: 'cap-b',
    name: '船长B',
    agent: 'codex',
    cwd: dir,
    sessionId: capBSession,
    generation: 1,
  });
  await seedStore.createGeneration({
    captainId: 'cap-b',
    generation: 1,
    createRequestId: randomUUID(),
    sessionId: capBSession,
    state: 'active',
  });
  await seedStore.saveSubject('cap-b', { id: 'user-b', role: 'user' });
  await seedStore.close();

  const policy: HubAuthPolicy = {
    async resolvePrincipal(req) {
      if (req.headers.authorization === 'Bearer tok-a') return { id: 'user-a', role: 'user' };
      if (req.headers.authorization === 'Bearer tok-b') return { id: 'user-b', role: 'user' };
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
    const headersA = { authorization: 'Bearer tok-a' };
    const headersB = { authorization: 'Bearer tok-b' };

    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const pubA = catalog.find((s) => s.nativeId === leadA.id)!.id;
    const pubB = catalog.find((s) => s.nativeId === leadB.id)!.id;
    sessionOwner.set(pubA, 'user-a');
    sessionOwner.set(pubB, 'user-b');

    const matterARes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: headersA,
      payload: { title: 'A机密事项', summary: '仅A可见', coordinatorSessionId: pubA },
    });
    const matterAId = (matterARes.json() as { matter: { id: string } }).matter.id;

    await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: headersB,
      payload: { title: 'B协作事项', summary: '仅B可见', coordinatorSessionId: pubB },
    });

    // Generate 1 open decision for A and 1 for B
    const turnA = adapter.failTurn(leadA.id, 'A机密执行失败中断，请确认。', 'acl-a-1', {
      kind: 'unknown',
      detail: 'tenant A error',
      retryable: true,
    });
    await hub.events.queueNative(pubA, { type: 'turn.failed', turnId: turnA });
    const turnB = adapter.failTurn(leadB.id, 'B协作执行失败中断，请确认。', 'acl-b-1', {
      kind: 'unknown',
      detail: 'tenant B error',
      retryable: true,
    });
    await hub.events.queueNative(pubB, { type: 'turn.failed', turnId: turnB });
    await hub.events.publishNative();

    const itemA = await waitForCondition(async () => {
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

    const invokeAsSession = (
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

    // 1. Missing callerSessionId -> 403
    assert.equal((await invokeAsSession('captain_inbox_list', {})).statusCode, 403);
    assert.equal(
      (await invokeAsSession('captain_inbox_resolve', { action: 'dismiss', itemId: itemA.id }))
        .statusCode,
      403,
    );

    // 2. Non-captain session (Matter lead) -> 403
    assert.equal((await invokeAsSession('captain_inbox_list', {}, pubA)).statusCode, 403);
    assert.equal(
      (
        await invokeAsSession(
          'captain_inbox_resolve',
          { action: 'dismiss', itemId: itemA.id },
          pubA,
        )
      ).statusCode,
      403,
    );

    // 3. Retired Captain generation -> 409
    assert.equal(
      (await invokeAsSession('captain_inbox_list', {}, capARetiredSession)).statusCode,
      409,
    );
    assert.equal(
      (
        await invokeAsSession(
          'captain_inbox_resolve',
          { action: 'dismiss', itemId: itemA.id },
          capARetiredSession,
        )
      ).statusCode,
      409,
    );

    // 4. Cross-tenant isolation: Captain B sees ONLY B's item and gets 404 on A's itemId
    const listB = await invokeAsSession('captain_inbox_list', {}, capBSession);
    assert.equal(listB.statusCode, 200, listB.body);
    assert.deepEqual(
      listB.json<{ items: CaptainMcpInboxItemView[] }>().items.map((i) => i.itemId),
      [itemB.id],
    );
    assert.equal(
      (await invokeAsSession('captain_inbox_list', { itemId: itemA.id }, capBSession)).statusCode,
      404,
    );
    assert.equal(
      (
        await invokeAsSession(
          'captain_inbox_resolve',
          { action: 'dismiss', itemId: itemA.id },
          capBSession,
        )
      ).statusCode,
      404,
    );

    // 5. Matter isolation -> hidden from list, 403 matter_isolated on itemId/resolve
    const isoRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-a/exclusions',
      headers: headersA,
      payload: { matterId: matterAId, mode: 'isolate' },
    });
    assert.equal(isoRes.statusCode, 200, isoRes.body);

    const listAAfterIso = await invokeAsSession('captain_inbox_list', {}, capASession);
    assert.equal(listAAfterIso.statusCode, 200);
    assert.equal(listAAfterIso.json<{ items: unknown[] }>().items.length, 0);

    const itemAAfterIso = await invokeAsSession(
      'captain_inbox_list',
      { itemId: itemA.id },
      capASession,
    );
    assert.equal(itemAAfterIso.statusCode, 403);
    assert.equal(itemAAfterIso.json<{ error: { code: string } }>().error.code, 'matter_isolated');

    const resolveAAfterIso = await invokeAsSession(
      'captain_inbox_resolve',
      { action: 'dismiss', itemId: itemA.id },
      capASession,
    );
    assert.equal(resolveAAfterIso.statusCode, 403);
    assert.equal(
      resolveAAfterIso.json<{ error: { code: string } }>().error.code,
      'matter_isolated',
    );

    // 6. Dynamically revoked Matter/Session ACL for User B -> fail-closed!
    revokeB = true;
    const listBAfterRevoke = await invokeAsSession('captain_inbox_list', {}, capBSession);
    assert.equal(listBAfterRevoke.statusCode, 200);
    assert.equal(listBAfterRevoke.json<{ items: unknown[] }>().items.length, 0);

    const resolveBAfterRevoke = await invokeAsSession(
      'captain_inbox_resolve',
      { action: 'dismiss', itemId: itemB.id },
      capBSession,
    );
    assert.equal(resolveBAfterRevoke.statusCode, 403);
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('E3 MCP inbox ACL fail-closed: non-captain, retired generation, cross-tenant, isolated, and revoked ACL (SQLite)', async () => {
  await runMcpInboxAclFailClosedSuite('sqlite');
});

test('E3 MCP inbox ACL fail-closed: non-captain, retired generation, cross-tenant, isolated, and revoked ACL (PGlite / PostgreSQL)', async () => {
  await runMcpInboxAclFailClosedSuite('postgres');
});

test('E3 CLI subcommands: pier captain inbox dismiss / snooze / learn-progress & --state delegated', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-e3-cli-'));
  const adapter = new TriageTestAdapter();
  const lead = adapter.addSession('CLI 测试主控', dir);
  const hub = await startCaptainV2Hub({ dir, adapter });

  try {
    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const leadPubId = catalog.find((s) => s.nativeId === lead.id)!.id;

    await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: { title: 'CLI 事项', summary: 'CLI 闭环', coordinatorSessionId: leadPubId },
    });
    await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-cli',
        name: 'CLI 船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });

    const createCard = async (turnKey: string, text: string) => {
      const turnId = adapter.failTurn(lead.id, text, turnKey, {
        kind: 'unknown',
        detail: `cli fail ${turnKey}`,
        retryable: true,
      });
      await hub.events.queueNative(leadPubId, { type: 'turn.failed', turnId });
      await hub.events.publishNative();
      return waitForCondition(async () => {
        const res = await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/inbox?captainId=cap-cli&state=open',
          headers: hub.adminHeaders,
        });
        return res
          .json<{ items: CaptainInboxItem[] }>()
          .items.find((i) => i.sourceTurnId === turnKey);
      });
    };

    const runCli = async (argv: string[]): Promise<string> => {
      const program = new Command();
      program.exitOverride();
      registerCaptainCli({
        program,
        config: { port: 0, state: dir, baseUrl: 'http://127.0.0.1:0' },
        output: (value: unknown) => {
          console.log(JSON.stringify(value, null, 2));
        },
        pluginDataDir: (pluginId: string) => join(dir, 'plugin-data', pluginId),
        env: {},
        options: {},
        client: () => ({
          async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
            const method = (init?.method ?? 'GET') as 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
            const bodyStr = typeof init?.body === 'string' ? init.body : undefined;
            const res = await hub.app.inject({
              method,
              url: path,
              headers: {
                ...hub.adminHeaders,
                ...(bodyStr !== undefined && { 'content-type': 'application/json' }),
              },
              ...(bodyStr !== undefined && { payload: JSON.parse(bodyStr) }),
            });
            if (res.statusCode >= 400) {
              throw new Error(`HTTP ${res.statusCode}: ${res.body}`);
            }
            return res.json<T>();
          },
        }),
      });
      const lines: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      };
      try {
        await program.parseAsync(['node', 'pier', ...argv]);
      } finally {
        console.log = origLog;
      }
      return lines.join('\n');
    };

    // 1. inbox dismiss with --reason (auto-resolving version)
    const item1 = await createCard('cli-t1', '请确认是否继续灰度放量？');
    const leadCountBefore = adapter.sentFor(lead.id).length;
    const dismissOut = await runCli([
      'captain',
      'inbox',
      'dismiss',
      item1.id,
      '--reason',
      'CLI 核实无需打扰',
      '--json',
    ]);
    const dismissed = JSON.parse(dismissOut) as { item: CaptainInboxItem };
    assert.equal(dismissed.item.id, item1.id);
    assert.equal(dismissed.item.state, 'dismissed');
    assert.ok(dismissed.item.closeReason?.includes('user_dismiss:CLI 核实无需打扰'));
    assert.equal(adapter.sentFor(lead.id).length, leadCountBefore);

    // 2. inbox snooze with --minutes
    const item2 = await createCard('cli-t2', '请确认是否切换配置？');
    const snoozeOut = await runCli([
      'captain',
      'inbox',
      'snooze',
      item2.id,
      '--minutes',
      '45',
      '--json',
    ]);
    const snoozed = JSON.parse(snoozeOut) as { item: CaptainInboxItem };
    assert.equal(snoozed.item.id, item2.id);
    assert.equal(snoozed.item.state, 'snoozed');
    assert.ok(snoozed.item.snoozeUntil);

    // 3. inbox --state delegated lists delegated items cleanly
    const item3 = await createCard('cli-t3', '请确认是否执行数据库索引重建？');
    await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${item3.id}/decide`,
      headers: hub.adminHeaders,
      payload: { delegateToCaptain: true },
    });
    const listDelOut = await runCli(['captain', 'inbox', '--state', 'delegated', '--json']);
    const listedDel = JSON.parse(listDelOut) as { items: CaptainInboxItem[] };
    assert.equal(listedDel.items.length, 1);
    assert.equal(listedDel.items[0]?.id, item3.id);

    // 4. inbox learn-progress with --scope matter --note
    const learnOut = await runCli([
      'captain',
      'inbox',
      'learn-progress',
      item3.id,
      '--scope',
      'matter',
      '--note',
      'CLI 归入常规进度',
      '--json',
    ]);
    const learned = JSON.parse(learnOut) as { ok: true; policy: CaptainTriagePolicy };
    assert.equal(learned.ok, true);
    assert.equal(learned.policy.patternKind, 'matter');
    assert.equal(learned.policy.note, 'CLI 归入常规进度');

    // 5. Remove the learned policy so subsequent cards surface, then verify top-level `pier captain dismiss` alias & invalid flags
    const delLearnedRes = await hub.app.inject({
      method: 'DELETE',
      url: `/api/plugins/captain/policies/${learned.policy.id}`,
      headers: hub.adminHeaders,
    });
    assert.equal(delLearnedRes.statusCode, 200);
    const item4 = await createCard('cli-t4', '请确认是否合并分支？');
    const aliasOut = await runCli(['captain', 'dismiss', item4.id, '--json']);
    assert.equal((JSON.parse(aliasOut) as { item: CaptainInboxItem }).item.state, 'dismissed');

    await assert.rejects(
      () => runCli(['captain', 'inbox', 'snooze', item2.id, '--minutes', 'not-a-num']),
      /Invalid --minutes/,
    );
    await assert.rejects(
      () => runCli(['captain', 'inbox', 'learn-progress', item2.id, '--scope', 'bogus']),
      /Invalid --scope/,
    );
  } finally {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * CR-04 + Codex Extra Finding #3 regression (SQLite + PostgreSQL/PGlite):
 * - (a) `captain_inbox_resolve(reply)` reusing a completed UUID against a DIFFERENT target session
 *   MUST fail closed with `409 request_conflict`, keep item in `delegated`/`open` (NEVER `replied`),
 *   release the un-dispatched claim, and return NO unrelated receipt.
 * - (b) `captain_inbox_resolve(reply)` reusing a completed UUID against the SAME target session
 *   with DIFFERENT text MUST fail closed with `409 request_conflict`, keep item in `open`/`delegated`
 *   (NEVER `replied`), and return NO unrelated receipt.
 * - (c) Routing evidence `ambiguous` (multiple active coordinators, `activeCoordinatorSessionId: null`)
 *   and `unavailable` (lead marked `workState: 'archived'` while topology still retains `role: 'lead'`,
 *   `activeCoordinatorSessionId: null`) MUST explicitly fail closed with `409 lead_session_changed`.
 */
async function runCr04McpReplyConflictAndRoutingEvidenceSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-cr04-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const lead1 = adapter.addSession('事项1主控', dir);
  const lead1Backup = adapter.addSession('事项1双主控候选', dir);
  const lead2 = adapter.addSession('事项2主控', dir);
  const hub = await startCaptainV2Hub({ dir, adapter, pglite });

  try {
    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const idOf = (nativeId: string) => catalog.find((s) => s.nativeId === nativeId)!.id;
    const pubLead1 = idOf(lead1.id);
    const pubLead1Backup = idOf(lead1Backup.id);
    const pubLead2 = idOf(lead2.id);

    const matter1Res = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: { title: 'CR04事项1', summary: '主控1发布治理', coordinatorSessionId: pubLead1 },
    });
    assert.equal(matter1Res.statusCode, 200, matter1Res.body);
    const matter1Id = (matter1Res.json() as { matter: { id: string } }).matter.id;

    const matter2Res = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: { title: 'CR04事项2', summary: '主控2灰度治理', coordinatorSessionId: pubLead2 },
    });
    assert.equal(matter2Res.statusCode, 200, matter2Res.body);

    const startReqId = randomUUID();
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-cr04',
        name: 'CR04防串回执船长',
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

    const callResolve = (payload: Record<string, unknown>) =>
      hub.app.inject({
        method: 'POST',
        url: '/api/agent/tools/captain_inbox_resolve',
        headers: rwHeaders,
        payload,
      });

    const createCard = async (
      nativeLeadId: string,
      pubLeadId: string,
      turnKey: string,
      prompt: string,
    ) => {
      const turnId = adapter.failTurn(nativeLeadId, prompt, turnKey, {
        kind: 'unknown',
        detail: `cr04 fail ${turnKey}`,
        retryable: true,
      });
      await hub.events.queueNative(pubLeadId, { type: 'turn.failed', turnId });
      await hub.events.publishNative();
      return waitForCondition(async () => {
        const res = await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/inbox?captainId=cap-cr04&state=open',
          headers: hub.adminHeaders,
        });
        return res
          .json<{ items: CaptainInboxItem[] }>()
          .items.find((i) => i.sessionId === pubLeadId && i.sourceTurnId === turnKey);
      });
    };

    const delegateCard = async (itemId: string): Promise<CaptainInboxItem> => {
      const res = await hub.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/inbox/${itemId}/decide`,
        headers: hub.adminHeaders,
        payload: { delegateToCaptain: true },
      });
      assert.equal(res.statusCode, 200, res.body);
      return res.json<{ item: CaptainInboxItem }>().item;
    };

    const getInboxItemByState = async (state: string, itemId: string) => {
      const res = await hub.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/inbox?captainId=cap-cr04&state=${state}`,
        headers: hub.adminHeaders,
      });
      assert.equal(res.statusCode, 200, res.body);
      return res.json<{ items: CaptainInboxItem[] }>().items.find((i) => i.id === itemId);
    };

    // Establish a genuine completed Journal operation for `completedUuid` on `pubLead1`
    const seedCard = await createCard(
      lead1.id,
      pubLead1,
      'cr04-seed',
      '请确认选择发布方案：\n- 方案 A：18:02 灰度\n- 方案 B：延后发布\n选方案 A 还是方案 B？',
    );
    const seedDelegated = await delegateCard(seedCard.id);
    const completedUuid = randomUUID();
    const seedReply = await callResolve({
      action: 'reply',
      itemId: seedDelegated.id,
      expectedVersion: seedDelegated.version,
      replyText: '已获用户授权：按方案 A 执行',
      authorizationBasis: '用户明确授权方案 A',
      requestId: completedUuid,
    });
    assert.equal(seedReply.statusCode, 200, seedReply.body);
    assert.equal(seedReply.json<{ item: CaptainMcpInboxItemView }>().item.state, 'replied');

    // (a) Reuse `completedUuid` on a DIFFERENT target session (`pubLead2`, state = delegated) -> 409 request_conflict
    const cardDiffSession = await createCard(
      lead2.id,
      pubLead2,
      'cr04-diff-session',
      '事项2需要拍板：\n- 方案 A：切换新索引\n- 方案 B：回滚索引\n选方案 A 还是方案 B？',
    );
    const delDiffSession = await delegateCard(cardDiffSession.id);
    const lead2SentBefore = adapter.sentFor(lead2.id).length;

    const conflictDiffRes = await callResolve({
      action: 'reply',
      itemId: delDiffSession.id,
      expectedVersion: delDiffSession.version,
      replyText: '已获用户授权：按方案 A 执行',
      authorizationBasis: '用户明确授权事项2',
      requestId: completedUuid,
    });
    assert.equal(conflictDiffRes.statusCode, 409, conflictDiffRes.body);
    const conflictDiffBody = conflictDiffRes.json<{
      error: { code: string };
      receipt?: unknown;
    }>();
    assert.equal(conflictDiffBody.error.code, 'request_conflict');
    assert.equal(conflictDiffBody.receipt, undefined, 'must NEVER leak unrelated receipt');
    assert.equal(adapter.sentFor(lead2.id).length, lead2SentBefore, '0 messages sent to lead2');

    const diffAfterConflict = await getInboxItemByState('delegated', delDiffSession.id);
    assert.ok(
      diffAfterConflict,
      `${backend}: card must stay delegated after cross-session request_conflict`,
    );
    assert.equal(
      diffAfterConflict.replyRequestId,
      undefined,
      'un-dispatched claim must be released after request_conflict',
    );
    assert.equal(
      await getInboxItemByState('replied', delDiffSession.id),
      undefined,
      'card must NEVER become replied on request_conflict',
    );

    // Confirm recovery with a brand-new UUID works cleanly (no deadlocked claim)
    const freshReqId = randomUUID();
    const retryDiffOk = await callResolve({
      action: 'reply',
      itemId: diffAfterConflict.id,
      expectedVersion: diffAfterConflict.version,
      replyText: '已获用户授权：事项2切换新索引',
      authorizationBasis: '用户明确授权事项2',
      requestId: freshReqId,
    });
    assert.equal(retryDiffOk.statusCode, 200, retryDiffOk.body);
    assert.equal(adapter.sentFor(lead2.id).length, lead2SentBefore + 1);

    // (b) Reuse `completedUuid` on the SAME target session (`pubLead1`) with DIFFERENT text -> 409 request_conflict
    // Verify BOTH `open` and `delegated` states stay untouched and never turn `replied`!
    const assertSameSessionTextConflict = async (
      item: CaptainInboxItem,
      expectedState: 'open' | 'delegated',
    ) => {
      const lead1SentBefore = adapter.sentFor(lead1.id).length;
      const conflictSameRes = await callResolve({
        action: 'reply',
        itemId: item.id,
        expectedVersion: item.version,
        replyText: '与原始已完成请求完全不同的新回复正文',
        authorizationBasis: '用户明确授权不同正文',
        requestId: completedUuid,
      });
      assert.equal(conflictSameRes.statusCode, 409, conflictSameRes.body);
      const body = conflictSameRes.json<{ error: { code: string }; receipt?: unknown }>();
      assert.equal(body.error.code, 'request_conflict');
      assert.equal(body.receipt, undefined, 'must NEVER return other operation receipt');
      assert.equal(adapter.sentFor(lead1.id).length, lead1SentBefore, '0 messages sent to lead1');

      const retained = await getInboxItemByState(expectedState, item.id);
      assert.ok(
        retained,
        `${backend}: ${expectedState} card must remain ${expectedState} after same-session text conflict`,
      );
      assert.equal(retained.replyRequestId, undefined);
      assert.equal(await getInboxItemByState('replied', item.id), undefined);
    };

    const cardSameOpen = await createCard(
      lead1.id,
      pubLead1,
      'cr04-same-open',
      '请确认是否扩大灰度至 30%？\n- 方案 A：扩至 30%\n- 方案 B：维持 10%\n选方案 A 还是方案 B？',
    );
    await assertSameSessionTextConflict(cardSameOpen, 'open');

    const cardSameDelegatedRaw = await createCard(
      lead1.id,
      pubLead1,
      'cr04-same-del',
      '请确认是否清理历史归档日志？\n- 方案 A：立即清理\n- 方案 B：延后一周\n选方案 A 还是方案 B？',
    );
    const cardSameDelegated = await delegateCard(cardSameDelegatedRaw.id);
    await assertSameSessionTextConflict(cardSameDelegated, 'delegated');

    // (c1) Routing evidence `ambiguous` (`activeCoordinatorSessionId: null`, 2 active coordinators) -> fail-closed 409!
    const bindSecondCoord = await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${encodeURIComponent(matter1Id)}/sessions`,
      headers: hub.adminHeaders,
      payload: { sessionId: pubLead1Backup, role: 'coordinator' },
    });
    assert.equal(bindSecondCoord.statusCode, 200, bindSecondCoord.body);

    const refreshedDelegatedForAmb = (await getInboxItemByState(
      'delegated',
      cardSameDelegated.id,
    ))!;
    const lead1BeforeAmb = adapter.sentFor(lead1.id).length;
    const backupBeforeAmb = adapter.sentFor(lead1Backup.id).length;
    const ambRes = await callResolve({
      action: 'reply',
      itemId: refreshedDelegatedForAmb.id,
      expectedVersion: refreshedDelegatedForAmb.version,
      replyText: '批准方案 A',
      authorizationBasis: '用户授权',
      requestId: randomUUID(),
    });
    assert.equal(ambRes.statusCode, 409, ambRes.body);
    assert.equal(
      ambRes.json<{ error: { code: string } }>().error.code,
      'lead_session_changed',
      `${backend}: ambiguous routing evidence MUST fail closed`,
    );
    assert.equal(adapter.sentFor(lead1.id).length, lead1BeforeAmb);
    assert.equal(adapter.sentFor(lead1Backup.id).length, backupBeforeAmb);
    assert.ok(await getInboxItemByState('delegated', cardSameDelegated.id));

    // Demote backup coordinator so only `pubLead1` remains lead in topology, then mark `pubLead1`
    // as `workState: 'archived'` so topology still keeps `role: 'lead'` while `/api/matters/routing-evidence`
    // returns `status: 'unavailable', activeCoordinatorSessionId: null`!
    const demoteBackup = await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${encodeURIComponent(matter1Id)}/sessions`,
      headers: hub.adminHeaders,
      payload: { sessionId: pubLead1Backup, role: 'member' },
    });
    assert.equal(demoteBackup.statusCode, 200, demoteBackup.body);

    const markLeadArchived = await hub.app.inject({
      method: 'PATCH',
      url: `/api/matters/sessions/${encodeURIComponent(pubLead1)}/index`,
      headers: hub.adminHeaders,
      payload: { matterId: matter1Id, workState: 'archived' },
    });
    assert.equal(markLeadArchived.statusCode, 200, markLeadArchived.body);
    const evidenceWhileHidden = (
      await hub.app.inject({
        method: 'GET',
        url: `/api/matters/routing-evidence?matterIds=${encodeURIComponent(matter1Id)}&limit=1`,
        headers: hub.adminHeaders,
      })
    ).json<{
      candidates: Array<{
        matterId: string;
        status: string;
        activeCoordinatorSessionId: string | null;
      }>;
    }>();
    assert.equal(evidenceWhileHidden.candidates[0]?.status, 'unavailable');
    assert.equal(evidenceWhileHidden.candidates[0]?.activeCoordinatorSessionId, null);

    // (c2) Routing evidence `unavailable` (`activeCoordinatorSessionId: null`) -> fail-closed 409!
    const refreshedDelegatedForUnavail = (await getInboxItemByState(
      'delegated',
      cardSameDelegated.id,
    ))!;
    const unavailRes = await callResolve({
      action: 'reply',
      itemId: refreshedDelegatedForUnavail.id,
      expectedVersion: refreshedDelegatedForUnavail.version,
      replyText: '批准方案 A',
      authorizationBasis: '用户授权',
      requestId: randomUUID(),
    });
    assert.equal(unavailRes.statusCode, 409, unavailRes.body);
    assert.equal(
      unavailRes.json<{ error: { code: string } }>().error.code,
      'lead_session_changed',
      `${backend}: unavailable routing evidence MUST fail closed`,
    );
    assert.equal(adapter.sentFor(lead1.id).length, lead1BeforeAmb);
    assert.ok(await getInboxItemByState('delegated', cardSameDelegated.id));
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('CR-04 MCP reply UUID conflict (diff session & same session diff text) + unavailable/ambiguous routing fail-closed (SQLite)', async () => {
  await runCr04McpReplyConflictAndRoutingEvidenceSuite('sqlite');
});

test('CR-04 MCP reply UUID conflict (diff session & same session diff text) + unavailable/ambiguous routing fail-closed (PGlite / PostgreSQL)', async () => {
  await runCr04McpReplyConflictAndRoutingEvidenceSuite('postgres');
});

test('CR-04 non-4xx reconciliation strictly fails closed when Journal operation sessionId, kind, or requestId mismatches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-cr04-op-mismatch-'));
  const store = new SqliteCaptainStore(dir);
  const wsId = 'ws-cr04-op';
  const targetSession = 'codex.src.lead-target';
  const otherSession = 'codex.src.lead-other';
  let recordedOp: PluginOperationRecord | undefined;

  const host: PierPluginServerHost = {
    stateDir: dir,
    options: {},
    workspace: () => ({ id: wsId, role: 'hub' }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => ({ id: 'admin', role: 'admin' }),
    requestAs: async () => {
      throw new PierError('response_lost', 'network reset after send', 502);
    },
    watchEvents: () => () => {},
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
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' }),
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
    readOperation: async () => recordedOp,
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

  try {
    const captain = store.createCaptain({
      workspaceId: wsId,
      ownerId: 'admin',
      id: 'cap-op-check',
      name: '对账校验船长',
      agent: 'codex',
      cwd: dir,
      sessionId: 'codex.src.cap-op-check',
    });
    const events = new CaptainEventPublisher(host, store);
    const inboxSvc = new CaptainInboxService({ host, store, events });

    const cases: Array<{ label: string; buildOp: (reqId: string) => PluginOperationRecord }> = [
      {
        label: 'mismatched sessionId',
        buildOp: (reqId) => ({
          requestId: reqId,
          sessionId: otherSession,
          kind: 'message',
          state: 'completed',
          receipt: { nativeId: 'other', sessionId: otherSession },
        }),
      },
      {
        label: 'mismatched operation kind',
        buildOp: (reqId) => ({
          requestId: reqId,
          sessionId: targetSession,
          kind: 'fork',
          state: 'completed',
          receipt: { nativeId: 'target', sessionId: targetSession },
        }),
      },
      {
        label: 'mismatched operation requestId',
        buildOp: () => ({
          requestId: randomUUID(),
          sessionId: targetSession,
          kind: 'message',
          state: 'completed',
          receipt: { nativeId: 'target', sessionId: targetSession },
        }),
      },
    ];

    for (const c of cases) {
      const { item } = store.createInboxItem({
        id: randomUUID(),
        captainId: captain.id,
        ownerId: 'admin',
        matterId: 'm-op',
        matterTitle: '对账测试事项',
        sessionId: targetSession,
        sourceTurnId: `turn-${randomUUID()}`,
        bucket: 'action_needed',
        priority: 'high',
        summary: `Check ${c.label}`,
      });
      const claimReqId = randomUUID();
      recordedOp = c.buildOp(claimReqId);
      await assert.rejects(
        () =>
          inboxSvc.deliverSubjectInboxMessage({
            subject: { id: 'admin', role: 'admin' },
            ownerId: 'admin',
            captain,
            item,
            expectedVersion: item.version,
            requestId: claimReqId,
            targetSessionId: targetSession,
            origin: 'automation',
            targetState: 'replied',
            text: '批准执行',
          }),
        (err: unknown) => err instanceof PierError && err.code === 'request_conflict',
        `Expected 409 request_conflict on ${c.label}`,
      );
      const after = store.getInboxItem(item.id);
      assert.equal(after?.state, 'open', `card must stay open on ${c.label}`);
      assert.equal(after?.replyRequestId, undefined, `claim must release on ${c.label}`);
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
