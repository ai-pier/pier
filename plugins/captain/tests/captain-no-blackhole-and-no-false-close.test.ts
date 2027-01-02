import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  parsePeerMessageEnvelope,
  parseSystemEnvelopes,
} from '../../../packages/core/src/index.ts';
import type { SessionMcpCredentials } from '../../../apps/daemon/src/storage/session-mcp-credentials.ts';
import type { CaptainBootstrapResponse } from '../src/index.ts';
import {
  TriageTestAdapter,
  V2_TEST_SOURCE,
  startCaptainV2Hub,
  waitForCondition,
} from './helpers.ts';

class RelayControlAdapter extends TriageTestAdapter {
  readonly failSendNativeIds = new Set<string>();

  pushUserMessage(nativeId: string, text: string, turnId: string): void {
    const base = this.readSyncSession(nativeId);
    base.messages.push({ id: `u-${randomUUID()}`, role: 'user', text, turnId });
    base.updatedAt = new Date().toISOString();
  }

  private readSyncSession(nativeId: string) {
    const sessions = (
      this as unknown as {
        sessions: Map<
          string,
          {
            messages: Array<{
              id: string;
              role: 'user' | 'assistant';
              text: string;
              turnId?: string;
            }>;
            updatedAt: string;
          }
        >;
      }
    ).sessions;
    const rec = sessions.get(nativeId);
    if (!rec) throw new Error(`Missing session ${nativeId}`);
    return rec;
  }

  override async send(nativeId: string, text: string) {
    if (this.failSendNativeIds.has(nativeId)) {
      throw new PierError('runtime_unavailable', `Parent ${nativeId} offline`, 503);
    }
    return super.send(nativeId, text);
  }
}

async function runNoBlackholeAndNoFalseCloseE2E(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-cap-noblackhole-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new RelayControlAdapter();
  const parentLead = adapter.addSession('研发主事项主控', dir);
  const childLead = adapter.addSession('PM 与需求接待子主控', dir);
  const rootLead = adapter.addSession('核心平台主控', dir);
  const hub = await startCaptainV2Hub({ dir, adapter, pglite });

  try {
    const sessions = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const pubParent = sessions.find((s) => s.nativeId === parentLead.id)!.id;
    const pubChild = sessions.find((s) => s.nativeId === childLead.id)!.id;
    const pubRoot = sessions.find((s) => s.nativeId === rootLead.id)!.id;

    // Bootstrap parent -> child + independent root matter
    const parentRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: {
        title: '研发平台主事项',
        summary: '父事项统筹',
        coordinatorSessionId: pubParent,
      },
    });
    assert.equal(parentRes.statusCode, 200, parentRes.body);
    const parentMatterId = (parentRes.json() as { matter: { id: string } }).matter.id;

    const childRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: {
        title: 'PM 与需求接待',
        summary: '子事项负责需求核验与请审',
        parentId: parentMatterId,
        coordinatorSessionId: pubChild,
      },
    });
    assert.equal(childRes.statusCode, 200, childRes.body);

    const rootRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: {
        title: '核心底座研发',
        summary: '独立顶层事项',
        coordinatorSessionId: pubRoot,
      },
    });
    assert.equal(rootRes.statusCode, 200, rootRes.body);
    const rootMatterId = (rootRes.json() as { matter: { id: string } }).matter.id;

    // Start Captain + obtain trusted MCP credential
    const startReqId = randomUUID();
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-guard',
        name: '守卫船长',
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
    const capCred = wrapped.servers('read-write', { requestId: startReqId }).pier_sessions?.env
      ?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(capCred);
    const mcpHeaders = { 'x-pier-mcp-session-credential': capCred };

    const getBootstrap = async () =>
      (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-guard',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();

    // =========================================================================
    // Scenario 1 (Defect 1): Non-L0 child prose NEVER pops inbox or spams parent;
    // Child L0 `turn.failed` MUST automatically relay to active parent lead (0 black hole);
    // if parent relay fails, Fail-Open surfaces to Captain inbox!
    // =========================================================================
    const parentSentBeforeProgress = adapter.sentFor(parentLead.id).length;
    const tChildProg = adapter.completeTurn(
      childLead.id,
      '构建已通过，正在执行类型检查并推送代码，无需人工介入。',
      'turn-child-progress-1',
    );
    await hub.events.queueNative(pubChild, { type: 'turn.completed', turnId: tChildProg });
    await hub.events.publishNative();

    await waitForCondition(async () => {
      const b = await getBootstrap();
      return b.digest.entries.some((e) => e.summary.includes('构建已通过')) ? b : undefined;
    });
    assert.equal(
      adapter.sentFor(parentLead.id).length,
      parentSentBeforeProgress,
      'ordinary child progress MUST NOT spam active parent lead',
    );

    const childNonL0Prose = '双仓 MR 已就绪。待完工后再请你拍板发版，另外请确认方案 A 或方案 B？';
    const tChildNonL0 = adapter.completeTurn(childLead.id, childNonL0Prose, 'turn-child-nonl0-1');
    await hub.events.queueNative(pubChild, { type: 'turn.completed', turnId: tChildNonL0 });
    await hub.events.publishNative();

    await waitForCondition(async () => {
      const b = await getBootstrap();
      return b.digest.entries.some((e) => e.summary.includes('双仓 MR 已就绪')) ? b : undefined;
    });
    assert.equal(
      (await getBootstrap()).decisions.length,
      0,
      'non-L0 child prose MUST NOT directly pop a Captain inbox card',
    );

    // Child L0 failure relays cleanly to active parent lead (0 black hole, 0 inbox bypass)
    const tChildFail = adapter.failTurn(
      childLead.id,
      '子事项构建脚本报错中断，需要父主控介入排查。',
      'turn-child-l0-fail-1',
      { kind: 'unknown', detail: 'build exit code 1', retryable: true },
    );
    await hub.events.queueNative(pubChild, { type: 'turn.failed', turnId: tChildFail });
    await hub.events.publishNative();

    await waitForCondition(async () =>
      adapter.sentFor(parentLead.id).length > parentSentBeforeProgress ? true : undefined,
    );
    const relayedMsg = adapter.sentFor(parentLead.id).at(-1)!;
    const parsedRelay = parsePeerMessageEnvelope(relayedMsg);
    assert.ok(parsedRelay.meta, 'child->parent relay must use canonical <pier-peer-message>');
    assert.equal(parsedRelay.meta?.replyMode, 'none');
    assert.ok(parsedRelay.text.includes('l0_turn_failed'));
    assert.equal(
      (await getBootstrap()).decisions.length,
      0,
      'relayed child L0 failure defers to active parent without bypassing into inbox',
    );

    // Fail-open safety net: if active parent lead is unreachable during relay, child L0 failure
    // MUST surface into Captain inbox instead of vanishing into a black hole!
    adapter.failSendNativeIds.add(parentLead.id);
    try {
      const tChildFailOpen = adapter.failTurn(
        childLead.id,
        '父主控离线兜底测试：构建失败中断需要人工处理。',
        'turn-child-failopen-1',
        { kind: 'unknown', detail: 'parent offline fail-open', retryable: true },
      );
      await hub.events.queueNative(pubChild, { type: 'turn.failed', turnId: tChildFailOpen });
      await hub.events.publishNative();

      const bootFailOpen = await waitForCondition(async () => {
        const b = await getBootstrap();
        return b.decisions.find((d) => d.sessionId === pubChild) ? b : undefined;
      });
      const fallbackCard = bootFailOpen.decisions.find((d) => d.sessionId === pubChild)!;
      assert.ok(fallbackCard, 'failed parent relay MUST fail-open into Captain inbox');
      assert.equal(fallbackCard.sourceKind, 'failed');

      // Dismiss fallback card before next scenario
      await hub.app.inject({
        method: 'POST',
        url: '/api/agent/tools/captain_inbox_resolve',
        headers: mcpHeaders,
        payload: { itemId: fallbackCard.id, action: 'dismiss', reason: 'test_cleanup' },
      });
    } finally {
      adapter.failSendNativeIds.delete(parentLead.id);
    }

    // =========================================================================
    // Scenario 2 (Defect 2A): Open L0 decision card MUST NOT be closed by a
    // subsequent <pier-matter-events> synthetic turn 3s later!
    // =========================================================================
    const tRootDecision = adapter.failTurn(
      rootLead.id,
      '主控校验流水线异常中断，需要人工确认后续处理。',
      'turn-root-decision-1',
      { kind: 'unknown', detail: 'verification pipeline failed', retryable: true },
    );
    await hub.events.queueNative(pubRoot, { type: 'turn.failed', turnId: tRootDecision });
    await hub.events.publishNative();

    const rootDecisionCard = await waitForCondition(async () => {
      const b = await getBootstrap();
      return b.decisions.find((d) => d.matterId === rootMatterId);
    });
    assert.ok(rootDecisionCard, 'root L0 failure card must open in Captain inbox');

    // Now a child task completes 3 seconds later via <pier-matter-events> -> coordinator emits a progress update
    adapter.pushUserMessage(
      rootLead.id,
      '<pier-matter-events requestId="req-evt-1">\n- child=Shard C4 | status=reviewing\n</pier-matter-events>\n\n子会话终稿（del-1）\n已完成。',
      'turn-root-events-2',
    );
    const tRootAfterEvents = adapter.completeTurn(
      rootLead.id,
      '收到分片 C4 交付，正在执行合并后全量回归验证。',
      'turn-root-events-2',
    );
    await hub.events.queueNative(pubRoot, { type: 'turn.completed', turnId: tRootAfterEvents });
    await hub.events.publishNative();

    await waitForCondition(async () => {
      const b = await getBootstrap();
      return b.digest.entries.some((e) => e.summary.includes('收到分片 C4 交付')) ? b : undefined;
    });
    const afterEventsBoot = await getBootstrap();
    assert.ok(
      afterEventsBoot.decisions.some((d) => d.id === rootDecisionCard.id),
      `${backend}: unanswered L0 failure card MUST stay OPEN after synthetic <pier-matter-events> progress turn`,
    );

    // =========================================================================
    // Scenario 3 (Defect 2B): Open L0 decision card MUST NOT be closed by a
    // captain_route dispatch_existing message (neither user_replied_in_origin
    // nor superseded_by_newer_turn) — ONLY a genuine human reply closes it!
    // =========================================================================
    const tParentHighRisk = adapter.failTurn(
      parentLead.id,
      '上线前最后一步执行失败中断，请确认是否重试。',
      'turn-parent-highrisk-1',
      { kind: 'unknown', detail: 'pre-release check aborted', retryable: true },
    );
    await hub.events.queueNative(pubParent, { type: 'turn.failed', turnId: tParentHighRisk });
    await hub.events.publishNative();

    const highRiskCard = await waitForCondition(async () => {
      const b = await getBootstrap();
      return b.decisions.find((d) => d.matterId === parentMatterId);
    });
    assert.ok(highRiskCard, 'parent L0 failure card must open in Captain inbox');
    assert.equal(highRiskCard.severity, 'urgent');

    // Scenario 4 (Balance guard): Non-L0 prose referencing "方案 A / 待完工后再请你拍板发版" MUST NOT create a false popup!
    const tRootReceipt = adapter.completeTurn(
      rootLead.id,
      '收到确认，继续按当前方案推进：方案 A 定时任务已挂好，待完工后再请你拍板发版。',
      'turn-root-receipt-3',
    );
    await hub.events.queueNative(pubRoot, { type: 'turn.completed', turnId: tRootReceipt });
    await hub.events.publishNative();
    await waitForCondition(async () => {
      const b = await getBootstrap();
      return b.digest.entries.some((e) => e.summary.includes('收到确认')) ? b : undefined;
    });
    assert.equal(
      (await getBootstrap()).decisions.filter((d) => d.matterId === rootMatterId).length,
      1,
      'pure progress receipt mentioning 方案 A MUST NOT create a second false decision card',
    );

    // Immediately dispatch an unrelated task via captain_route to the SAME parentLead!
    const routeRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: mcpHeaders,
      payload: {
        action: 'dispatch_existing',
        itemKey: 'unrelated-route-1',
        matterId: parentMatterId,
        intent: '顺手补充同步一下今日夜间压测排期进度',
      },
    });
    assert.equal(routeRes.statusCode, 200, routeRes.body);
    const routedText = adapter.sentFor(parentLead.id).at(-1)!;
    assert.equal(
      parseSystemEnvelopes(routedText).hasSystemEnvelope,
      true,
      'captain_route must wrap outbound dispatches in <pier-route> system envelope',
    );

    // Simulate parentLead completing a progress reply for the unrelated Captain route
    const tParentRouteReply = adapter.completeTurn(
      parentLead.id,
      '收到，夜间压测排期进度已同步归档。',
      'turn-parent-route-2',
    );
    await hub.events.queueNative(pubParent, { type: 'turn.completed', turnId: tParentRouteReply });
    await hub.events.publishNative();

    await waitForCondition(async () => {
      const b = await getBootstrap();
      return b.digest.entries.some((e) => e.summary.includes('夜间压测排期进度已同步归档'))
        ? b
        : undefined;
    });

    // Trigger explicit reconciliation read via bootstrap/status
    const afterRouteBoot = await getBootstrap();
    assert.ok(
      afterRouteBoot.decisions.some((d) => d.id === highRiskCard.id),
      `${backend}: high_risk_confirmation MUST stay OPEN after unrelated captain_route dispatch`,
    );

    // Finally, a genuine HUMAN user replies directly in the origin session -> MUST auto-close!
    adapter.pushUserMessage(parentLead.id, '同意放行，发吧', 'turn-parent-human-3');
    await hub.events.queueNative(pubParent, {
      type: 'turn.started',
      turnId: 'turn-parent-human-3',
    });
    await hub.events.publishNative();

    await waitForCondition(async () => {
      const b = await getBootstrap();
      return !b.decisions.some((d) => d.id === highRiskCard.id) ? true : undefined;
    });
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain zero-blackhole child relay & zero-false-close on synthetic/route turns E2E (SQLite)', async () => {
  await runNoBlackholeAndNoFalseCloseE2E('sqlite');
});

test('Captain zero-blackhole child relay & zero-false-close on synthetic/route turns E2E (PGlite / PostgreSQL)', async () => {
  await runNoBlackholeAndNoFalseCloseE2E('postgres');
});
