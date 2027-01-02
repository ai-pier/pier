import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import type { Detail } from '../../../packages/core/src/index.ts';
import {
  cleanMarkdownText,
  evaluateOpenItemExternalResolution,
  extractDelegationIdFromSourceTurnId,
  inboxItemToDecisionCard,
  type CaptainBootstrapResponse,
  type CaptainInboxItem,
  type CaptainProjectionResponse,
  type CaptainStatusResponse,
} from '../src/index.ts';
import { TriageTestAdapter, startCaptainV2Hub, waitForCondition } from './helpers.ts';

function makeInboxItem(overrides: Partial<CaptainInboxItem> = {}): CaptainInboxItem {
  const now = '2026-12-30T10:00:00.000Z';
  return {
    id: 'item-1',
    captainId: 'cap-1',
    ownerId: 'admin',
    matterId: 'm-1',
    matterTitle: '网关治理',
    sessionId: 'codex.src.lead-1',
    sourceTurnId: 'turn-1',
    bucket: 'action_needed',
    priority: 'high',
    severity: 'decision',
    sourceKind: 'triage',
    verdict: 'decision',
    summary: '请确认是否合并？',
    state: 'open',
    version: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeDetail(overrides: Partial<Detail> = {}): Detail {
  return {
    session: {
      id: 'codex.src.lead-1',
      agent: 'codex',
      nativeId: 'lead-1',
      title: '网关主控',
      cwd: '/workspace/demo',
      updatedAt: '2026-12-30T10:00:00.000Z',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [
      {
        id: 'm-1',
        role: 'assistant',
        text: '请确认是否合并？',
        turnId: 'turn-1',
        at: '2026-12-30T10:00:00.000Z',
      },
    ],
    turns: [{ id: 'turn-1', status: 'completed' }],
    approvals: [],
    pendingQuestions: [],
    ...overrides,
  };
}

test('cleanMarkdownText strips raw Markdown markers and inboxItemToDecisionCard cleans stored card fields', () => {
  const raw =
    'MR **[!12345](https://example.org/org/repo/merge_requests/12345)** (`origin/main@abc1234`) 已完成复审，结论 **`PASS`**（**未 `git push`，且未合入…';
  const cleaned = cleanMarkdownText(raw);
  assert.ok(cleaned.includes('!12345'));
  assert.ok(cleaned.includes('origin/main@abc1234'));
  assert.ok(cleaned.includes('PASS'));
  assert.ok(cleaned.includes('未 git push'));
  assert.ok(!cleaned.includes('**'), `must strip bold markers: ${cleaned}`);
  assert.ok(!cleaned.includes('`'), `must strip backticks: ${cleaned}`);
  assert.ok(!cleaned.includes('https://'), `must strip link URLs: ${cleaned}`);
  assert.ok(!cleaned.includes('[!12345]('), `must strip markdown link syntax: ${cleaned}`);

  const multiLine = [
    '### 变更摘要',
    '> 请确认 `origin_session_id` 策略',
    '- **选项 A**：保留 `legacy_mode`',
    '- ![架构图](https://example.org/arch.png) 详见 [文档](https://example.org/doc)',
    '| 模块 | 状态 |',
    '| --- | --- |',
    '| daemon | PASS |',
    '```ts',
    'const ok = true;',
    '```',
  ].join('\n');
  const cleanedMulti = cleanMarkdownText(multiLine);
  assert.ok(cleanedMulti.includes('变更摘要'));
  assert.ok(cleanedMulti.includes('origin_session_id'), 'underscores in identifiers must survive');
  assert.ok(cleanedMulti.includes('legacy_mode'));
  assert.ok(cleanedMulti.includes('daemon · PASS'));
  assert.ok(!cleanedMulti.includes('###'));
  assert.ok(!cleanedMulti.includes('```'));
  assert.ok(!cleanedMulti.includes('https://'));

  const truncatedLink = '请确认 **[!999](https://example.org/org/repo/merge_requests/999';
  const cleanedTrunc = cleanMarkdownText(truncatedLink);
  assert.equal(cleanedTrunc, '请确认 !999');

  // Linear-time O(n) guard: adversarial unclosed links/brackets must complete in milliseconds.
  const t0 = Date.now();
  const adversarial = `[label](${'a'.repeat(4000)} ${'['.repeat(4000)} ${'`'.repeat(2000)}`;
  const cleanedAdv = cleanMarkdownText(adversarial);
  assert.ok(cleanedAdv.includes('[label]('));
  assert.ok(Date.now() - t0 < 500, 'cleanMarkdownText must stay strictly linear-time O(n)');

  const card = inboxItemToDecisionCard(
    makeInboxItem({
      question: '是否合并 **[!2048](https://example.org/mr/2048)** (`main`)？',
      whyNeedsUser: '涉及 **`prod`** 配置，请确认。',
      evidence: ['> 已通过 **`PASS`** 检查，分支 `release/v2`'],
      options: [
        {
          id: 'opt-a',
          label: '**批准** `merge`',
          effect: '合入 [主分支](https://example.org/main)',
          recommended: true,
        },
      ],
    }),
  );
  assert.ok(!card.question.includes('**') && !card.question.includes('`'));
  assert.ok(card.question.includes('!2048'));
  assert.ok(!card.whyNeedsUser.includes('**') && !card.whyNeedsUser.includes('`'));
  assert.ok(!card.evidence[0]!.includes('**') && !card.evidence[0]!.includes('`'));
  assert.equal(card.options[0]!.label, '批准 merge');
  assert.equal(card.options[0]!.effect, '合入 主分支');
});

test('evaluateOpenItemExternalResolution handles user reply, superseding, approval/input, delegation, and in-flight claims', () => {
  assert.equal(extractDelegationIdFromSourceTurnId('escalation:del-42:3'), 'del-42');
  assert.equal(extractDelegationIdFromSourceTurnId('escalation:matter:1'), undefined);
  assert.equal(extractDelegationIdFromSourceTurnId('turn-1'), undefined);

  // 1. Latest turn with no subsequent user message stays open
  assert.equal(
    evaluateOpenItemExternalResolution({ item: makeInboxItem(), detail: makeDetail() }),
    undefined,
  );

  // 2. Subsequent user reply closes as resolved_externally
  const afterUserReply = evaluateOpenItemExternalResolution({
    item: makeInboxItem(),
    detail: makeDetail({
      messages: [
        {
          id: 'm-1',
          role: 'assistant',
          text: '请确认是否合并？',
          turnId: 'turn-1',
          at: '2026-12-30T10:00:00.000Z',
        },
        {
          id: 'm-2',
          role: 'user',
          text: '已合并',
          turnId: 'turn-2',
          at: '2026-12-30T10:01:00.000Z',
        },
      ],
      turns: [
        { id: 'turn-1', status: 'completed' },
        { id: 'turn-2', status: 'completed' },
      ],
    }),
  });
  assert.equal(afterUserReply?.state, 'resolved_externally');
  assert.equal(afterUserReply?.reason, 'auto_close:user_replied_in_origin');

  // 3. Newer turn without user message closes as superseded
  const afterNewerTurn = evaluateOpenItemExternalResolution({
    item: makeInboxItem(),
    detail: makeDetail({
      turns: [
        { id: 'turn-1', status: 'completed' },
        { id: 'turn-2', status: 'completed' },
      ],
    }),
  });
  assert.equal(afterNewerTurn?.state, 'superseded');

  // 4. Older turn scrolled outside recent window when adapter omits per-message timestamps
  const scrolledOutNoTimestamps = evaluateOpenItemExternalResolution({
    item: makeInboxItem({ sourceTurnId: 'turn-old', createdAt: '2026-12-30T09:00:00.000Z' }),
    detail: makeDetail({
      session: {
        ...makeDetail().session,
        updatedAt: '2026-12-30T10:05:00.000Z',
      },
      messages: [
        { id: 'm-99', role: 'user', text: '继续下一步', turnId: 'turn-99' },
        { id: 'm-100', role: 'assistant', text: '已完成', turnId: 'turn-99' },
      ],
      turns: [{ id: 'turn-99', status: 'completed' }],
    }),
  });
  assert.equal(scrolledOutNoTimestamps?.state, 'resolved_externally');

  // 5. Waiting approval / input gates stay open while active, close once cleared
  const approvalItem = makeInboxItem({
    sourceKind: 'approval',
    sourceTurnId: 'approval:appr-1',
  });
  assert.equal(
    evaluateOpenItemExternalResolution({
      item: approvalItem,
      detail: makeDetail({
        session: { ...makeDetail().session, activity: { state: 'waiting-approval' } },
        approvals: [{ key: 'appr-1', title: '执行脚本', description: '', choices: ['accept'] }],
      }),
    }),
    undefined,
  );
  assert.equal(
    evaluateOpenItemExternalResolution({
      item: approvalItem,
      detail: makeDetail(),
    })?.state,
    'resolved_externally',
  );

  // 6. Linked delegation terminal state closes escalation item; active state keeps it open
  const escItem = makeInboxItem({
    sourceKind: 'escalation',
    sourceTurnId: 'escalation:del-9:1',
  });
  assert.equal(
    evaluateOpenItemExternalResolution({ item: escItem, delegationStatus: 'needs-human' }),
    undefined,
  );
  assert.equal(
    evaluateOpenItemExternalResolution({ item: escItem, delegationStatus: 'completed' })?.state,
    'resolved_externally',
  );
  assert.equal(
    evaluateOpenItemExternalResolution({ item: escItem, delegationStatus: 'cancelled' })?.state,
    'resolved_externally',
  );

  // 7. In-flight reply claim must never be auto-closed
  assert.equal(
    evaluateOpenItemExternalResolution({
      item: makeInboxItem({ replyRequestId: 'req-lock-1' }),
      detail: makeDetail({ session: { ...makeDetail().session, archived: true } }),
      delegationStatus: 'completed',
    }),
    undefined,
  );

  // 8. Archived origin session closes open item
  assert.equal(
    evaluateOpenItemExternalResolution({
      item: makeInboxItem(),
      detail: makeDetail({ session: { ...makeDetail().session, archived: true } }),
    })?.state,
    'resolved_externally',
  );
});

async function runRealtimeAutoCloseSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-ext-live-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const lead = adapter.addSession('发布审批主控', dir);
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
      payload: { title: '发布审批', summary: '合并前确认', coordinatorSessionId: pubLead },
    });
    assert.equal(mRes.statusCode, 200, mRes.body);
    const matterId = (mRes.json() as { matter: { id: string } }).matter.id;

    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-live',
        name: '实时收口船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);

    // 1. Markdown-rich L0 escalation surfaces cleanly without raw `**` / backticks / URL syntax.
    const t1 = adapter.completeTurn(
      lead.id,
      'MR **[!2048](https://example.org/org/repo/merge_requests/2048)** (`main@deadbeef`) 复审 **`PASS`**，请确认是否合并？',
      'turn-mr-1',
    );
    await hub.events.publishPluginEvent('matters', {
      type: 'matter.escalated',
      resourceId: matterId,
      sessionId: pubLead,
      ownerId: 'admin',
      payload: {
        matterId,
        matterTitle: '实时收口测试事项',
        reason:
          'MR **[!2048](https://example.org/org/repo/merge_requests/2048)** (`main@deadbeef`) 复审 **`PASS`**，请确认是否合并？',
        turnId: t1,
      },
    });

    const boot1 = await waitForCondition(async () => {
      const res = await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-live',
        headers: hub.adminHeaders,
      });
      const body = res.json<CaptainBootstrapResponse>();
      return body.decisions.length === 1 ? body : undefined;
    });
    const card1 = boot1.decisions[0]!;
    assert.ok(card1.question.includes('!2048'));
    assert.ok(!card1.question.includes('**') && !card1.question.includes('`'));
    assert.ok(!card1.question.includes('https://'));

    // 2. User replies directly in origin session -> EventStore.detail emits message.added /
    //    session.updated and open Captain card auto-closes as resolved_externally.
    await adapter.send(lead.id, '已手动合并，关闭待办。');
    const dAfterReply = await adapter.read(lead.id);
    dAfterReply.session.id = pubLead;
    await hub.events.detail(dAfterReply);

    await waitForCondition(async () => {
      const status = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/status',
          headers: hub.adminHeaders,
        })
      ).json<CaptainStatusResponse>();
      return status.pendingCount === 0 ? status : undefined;
    });

    const [bootAfterReply, projAfterReply, resolvedList] = await Promise.all([
      hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-live',
        headers: hub.adminHeaders,
      }),
      hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/projection?captainId=cap-live',
        headers: hub.adminHeaders,
      }),
      hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/inbox?captainId=cap-live&state=resolved_externally',
        headers: hub.adminHeaders,
      }),
    ]);
    assert.equal(bootAfterReply.json<CaptainBootstrapResponse>().decisions.length, 0);
    assert.equal(projAfterReply.json<CaptainProjectionResponse>().pendingItems.length, 0);
    assert.equal(
      resolvedList.json<{ items: CaptainInboxItem[] }>().items.some((i) => i.id === card1.id),
      true,
    );

    // 3. Approval card auto-closes when approval.resolved fires and approval is cleared.
    adapter.setWaitingApproval(lead.id, {
      key: 'appr-live-1',
      title: '执行发布检查',
      description: 'pnpm verify',
      choices: ['accept', 'decline'],
    });
    const dAppr = await adapter.read(lead.id);
    dAppr.session.id = pubLead;
    await hub.events.detail(dAppr);

    await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-live',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.some((d) => d.sourceKind === 'approval') ? body : undefined;
    });

    adapter.clearWaiting(lead.id);
    const dAfterClear = await adapter.read(lead.id);
    dAfterClear.session.id = pubLead;
    await hub.events.detail(dAfterClear);

    await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-live',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.length === 0 ? body : undefined;
    });

    // 4. Delegation escalation auto-closes when delegation.completed / delegation.cancelled fires.
    for (const [delId, termType] of [
      ['del-auto-done', 'delegation.completed'],
      ['del-auto-cancel', 'delegation.cancelled'],
    ] as const) {
      await hub.events.publishPluginEvent('matters', {
        type: 'delegation.escalated',
        resourceId: delId,
        sessionId: 'codex.child-x',
        ownerId: 'admin',
        payload: {
          matterId,
          delegationId: delId,
          supervisorSessionId: pubLead,
          escalationRevision: 1,
        },
      });
      await waitForCondition(async () => {
        const body = (
          await hub.app.inject({
            method: 'GET',
            url: '/api/plugins/captain/bootstrap?captainId=cap-live',
            headers: hub.adminHeaders,
          })
        ).json<CaptainBootstrapResponse>();
        return body.decisions.length === 1 ? body : undefined;
      });

      await hub.events.publishPluginEvent('matters', {
        type: termType,
        resourceId: delId,
        sessionId: 'codex.child-x',
        ownerId: 'admin',
        payload: { matterId, delegationId: delId },
      });
      await waitForCondition(async () => {
        const body = (
          await hub.app.inject({
            method: 'GET',
            url: '/api/plugins/captain/bootstrap?captainId=cap-live',
            headers: hub.adminHeaders,
          })
        ).json<CaptainBootstrapResponse>();
        return body.decisions.length === 0 ? body : undefined;
      });
    }

    // 5. A newer routine non-decision turn WITHOUT a real human reply must NOT falsely
    //    auto-close an unanswered open L0 decision card, while still recording clean digest text.
    //    Once the user genuinely replies in origin, the decision card resolves cleanly.
    const tDec = adapter.failTurn(
      lead.id,
      '发布脚本执行失败中断，请确认是否重试。',
      'turn-dec-sup',
      { kind: 'unknown', detail: 'release check failed', retryable: true },
    );
    await hub.events.queueNative(pubLead, { type: 'turn.failed', turnId: tDec });
    await hub.events.publishNative();

    const bootDec = await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-live',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.length === 1 ? body : undefined;
    });
    const oldDecisionId = bootDec.decisions[0]!.id;

    const tDone = adapter.completeTurn(
      lead.id,
      '已完成 **[!2049](https://example.org/mr/2049)** 发布，所有回归测试通过。',
      'turn-routine-next',
    );
    await hub.events.queueNative(pubLead, { type: 'turn.completed', turnId: tDone });
    await hub.events.publishNative();

    const bootAfterRoutine = await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-live',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.digest.entries.some((entry) => entry.summary.includes('!2049'))
        ? body
        : undefined;
    });
    assert.equal(
      bootAfterRoutine.decisions.some((d) => d.id === oldDecisionId),
      true,
      'routine non-decision turn without human reply must preserve unanswered decision card',
    );
    const latestDigest = bootAfterRoutine.digest.entries.find((entry) =>
      entry.summary.includes('!2049'),
    )!;
    assert.ok(!latestDigest.summary.includes('**') && !latestDigest.summary.includes('https://'));

    await adapter.send(lead.id, '确认选方案 A，按灰度 10% 推进。');
    const dAfterHuman = await adapter.read(lead.id);
    dAfterHuman.session.id = pubLead;
    await hub.events.detail(dAfterHuman);

    await waitForCondition(async () => {
      const body = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-live',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return body.decisions.length === 0 ? body : undefined;
    });

    const resolvedAfterHumanList = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/inbox?captainId=cap-live&state=resolved_externally',
      headers: hub.adminHeaders,
    });
    assert.equal(
      resolvedAfterHumanList
        .json<{ items: CaptainInboxItem[] }>()
        .items.some((i) => i.id === oldDecisionId),
      true,
    );
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain v2 real-time external resolution, delegation auto-close, superseding & Markdown cleanup (SQLite)', async () => {
  await runRealtimeAutoCloseSuite('sqlite');
});

test('Captain v2 real-time external resolution, delegation auto-close, superseding & Markdown cleanup (PostgreSQL / PGlite)', async () => {
  await runRealtimeAutoCloseSuite('postgres');
});

async function runStartupOriginReconcileSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-ext-boot-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const leadHandled = adapter.addSession('已人工处理主控', dir);
  const leadSuperseded = adapter.addSession('已推进新轮次主控', dir);
  const leadActive = adapter.addSession('真实待拍板主控', dir);

  const captainId = 'cap-boot-reconcile';
  let pubHandled = '';
  let pubSuperseded = '';
  let pubActive = '';
  let matterId = '';

  const hub1 = await startCaptainV2Hub({ dir, adapter, pglite });
  try {
    const catalog = (
      await hub1.app.inject({ method: 'GET', url: '/api/sessions', headers: hub1.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    pubHandled = catalog.find((s) => s.nativeId === leadHandled.id)!.id;
    pubSuperseded = catalog.find((s) => s.nativeId === leadSuperseded.id)!.id;
    pubActive = catalog.find((s) => s.nativeId === leadActive.id)!.id;

    const mRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub1.adminHeaders,
      payload: {
        title: '跨重启对账事项',
        summary: '启动对账回归',
        coordinatorSessionId: pubHandled,
      },
    });
    assert.equal(mRes.statusCode, 200, mRes.body);
    matterId = (mRes.json() as { matter: { id: string } }).matter.id;

    for (const sid of [pubSuperseded, pubActive]) {
      const res = await hub1.app.inject({
        method: 'POST',
        url: `/api/matters/${matterId}/sessions`,
        headers: hub1.adminHeaders,
        payload: { sessionId: sid },
      });
      assert.equal(res.statusCode, 200, res.body);
    }

    const startRes = await hub1.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub1.adminHeaders,
      payload: {
        id: captainId,
        name: '重启对账船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
  } finally {
    await hub1.close();
  }

  // Advance origin transcripts while daemon is stopped (simulating historical handled items):
  // 1) leadHandled: old decision turn + subsequent direct user reply
  adapter.completeTurn(leadHandled.id, '请确认是否合并旧 MR？', 'turn-handled-1');
  await adapter.send(leadHandled.id, '已在原会话直接批准合入。');

  // 2) leadSuperseded: old decision turn + newer completion turn
  adapter.completeTurn(leadSuperseded.id, '请确认是否发布旧版本？', 'turn-sup-1');
  adapter.completeTurn(leadSuperseded.id, '已完成新版本发布。', 'turn-sup-2');

  // 3) leadActive: genuinely still waiting on its latest decision turn
  adapter.completeTurn(
    leadActive.id,
    'MR **[!777](https://example.org/mr/777)** (`main@1234567`) 请确认是否执行切换？',
    'turn-active-1',
  );

  // Seed persisted open decision rows directly in DB before fresh daemon restart.
  const rows = [
    {
      id: 'boot-stale-replied',
      sessionId: pubHandled,
      sourceTurnId: 'turn-handled-1',
      question: '请确认是否合并旧 MR？',
      summary: '请确认是否合并旧 MR？',
      createdAt: '2026-12-30T08:00:00.000Z',
    },
    {
      id: 'boot-stale-superseded',
      sessionId: pubSuperseded,
      sourceTurnId: 'turn-sup-1',
      question: '请确认是否发布旧版本？',
      summary: '请确认是否发布旧版本？',
      createdAt: '2026-12-30T08:05:00.000Z',
    },
    {
      id: 'boot-still-active',
      sessionId: pubActive,
      sourceTurnId: 'turn-active-1',
      question: 'MR **[!777](https://example.org/mr/777)** (`main@1234567`) 请确认是否执行切换？',
      summary: 'MR **[!777](https://example.org/mr/777)** (`main@1234567`) 请确认是否执行切换？',
      createdAt: '2026-12-30T08:10:00.000Z',
    },
  ];

  if (backend === 'sqlite') {
    const db = new DatabaseSync(join(dir, 'plugins', 'captain', 'captain.sqlite'));
    const ins = db.prepare(
      `INSERT INTO captain_inbox (
         id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
         event_cursor, bucket, priority, severity, source_kind, question, why_needs_user,
         evidence_json, options_json, triage_reason, verdict, summary, detail_ref,
         state, snooze_until, reply_request_id, version, created_at, updated_at
       ) VALUES (?, ?, 'admin', ?, '跨重启对账事项', ?, ?, 1, 'action_needed', 'high', 'decision', 'triage',
         ?, '需要你确认。', '[]', NULL, 'l1_decision', 'decision', ?, NULL,
         'open', NULL, NULL, 1, ?, ?)`,
    );
    for (const r of rows) {
      ins.run(
        r.id,
        captainId,
        matterId,
        r.sessionId,
        r.sourceTurnId,
        r.question,
        r.summary,
        r.createdAt,
        r.createdAt,
      );
    }
    db.close();
  } else {
    for (const r of rows) {
      await pglite!.query(
        `INSERT INTO public.pier_captain_inbox (
           id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
           event_cursor, bucket, priority, severity, source_kind, question, why_needs_user,
           evidence_json, options_json, triage_reason, verdict, summary, detail_ref,
           state, snooze_until, reply_request_id, version, created_at, updated_at
         ) VALUES ($1, $2, 'admin', $3, '跨重启对账事项', $4, $5, 1, 'action_needed', 'high', 'decision', 'triage',
           $6, '需要你确认。', '[]', NULL, 'l1_decision', 'decision', $7, NULL,
           'open', NULL, NULL, 1, $8, $9)`,
        [
          r.id,
          captainId,
          matterId,
          r.sessionId,
          r.sourceTurnId,
          r.question,
          r.summary,
          r.createdAt,
          r.createdAt,
        ],
      );
    }
  }

  // Fresh daemon startup must reconcile open items against origin sessions automatically.
  const hub2 = await startCaptainV2Hub({ dir, adapter, pglite });
  try {
    const [statusRes, bootRes, projRes, openInboxRes] = await Promise.all([
      hub2.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/status',
        headers: hub2.adminHeaders,
      }),
      hub2.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/bootstrap?captainId=${captainId}`,
        headers: hub2.adminHeaders,
      }),
      hub2.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/projection?captainId=${captainId}`,
        headers: hub2.adminHeaders,
      }),
      hub2.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/inbox?captainId=${captainId}&state=open`,
        headers: hub2.adminHeaders,
      }),
    ]);

    const [resolvedInboxRes, supersededInboxRes] = await Promise.all([
      hub2.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/inbox?captainId=${captainId}&state=resolved_externally`,
        headers: hub2.adminHeaders,
      }),
      hub2.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/inbox?captainId=${captainId}&state=superseded`,
        headers: hub2.adminHeaders,
      }),
    ]);

    const status = statusRes.json<CaptainStatusResponse>();
    const boot = bootRes.json<CaptainBootstrapResponse>();
    const proj = projRes.json<CaptainProjectionResponse>();
    const openItems = openInboxRes.json<{ items: CaptainInboxItem[] }>().items;
    const resolvedItems = resolvedInboxRes.json<{ items: CaptainInboxItem[] }>().items;
    const supersededItems = supersededInboxRes.json<{ items: CaptainInboxItem[] }>().items;

    assert.equal(status.pendingCount, 1, `${backend}: only active item remains pending`);
    assert.equal(boot.decisions.length, 1);
    assert.equal(boot.decisions[0]!.id, 'boot-still-active');
    assert.ok(boot.decisions[0]!.question.includes('!777'));
    assert.ok(!boot.decisions[0]!.question.includes('**'));
    assert.ok(!boot.decisions[0]!.question.includes('`'));
    assert.equal(proj.pendingItems.length, 1);
    assert.deepEqual(
      openItems.map((i) => i.id),
      ['boot-still-active'],
    );
    assert.deepEqual(
      resolvedItems.map((i) => i.id),
      ['boot-stale-replied'],
    );
    assert.deepEqual(
      supersededItems.map((i) => i.id),
      ['boot-stale-superseded'],
    );
  } finally {
    await hub2.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain v2 startup/restart origin reconciliation closes already-handled items symmetrically (SQLite)', async () => {
  await runStartupOriginReconcileSuite('sqlite');
});

test('Captain v2 startup/restart origin reconciliation closes already-handled items symmetrically (PostgreSQL / PGlite)', async () => {
  await runStartupOriginReconcileSuite('postgres');
});
