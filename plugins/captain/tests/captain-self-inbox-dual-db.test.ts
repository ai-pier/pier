import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { HubAuthPolicy } from '../../../apps/daemon/src/hub-policy.ts';
import type { SessionMcpCredentials } from '../../../apps/daemon/src/storage/session-mcp-credentials.ts';
import { cleanMarkdownPreservingLinks, parseSafeRichTextSegments } from '../src/markdown-text.ts';
import type { CaptainBootstrapResponse, CaptainInboxItem } from '../src/index.ts';
import type { CaptainMcpInboxItemView } from '../src/delegate-prompt.ts';
import { TriageTestAdapter, V2_TEST_SOURCE, startCaptainV2Hub } from './helpers.ts';

test('markdown-text safe link parser preserves http/https links and neutralizes XSS schemes', () => {
  const input =
    '请查看 **[晨报文档](https://example.org/docs/morning)** 与 https://example.org/report?day=1 ，忽略 [恶意1](javascript:alert(1))、[恶意2](data:text/html,boom)、[恶意3](vbscript:msgbox(1)) 和裸 javascript:alert(2)';
  const cleaned = cleanMarkdownPreservingLinks(input);
  assert.ok(cleaned.includes('[晨报文档](https://example.org/docs/morning)'));
  assert.ok(cleaned.includes('https://example.org/report?day=1'));
  assert.equal(cleaned.includes('**'), false);
  assert.equal(cleaned.includes('javascript:alert(1)'), false);
  assert.equal(cleaned.includes('data:text/html'), false);
  assert.equal(cleaned.includes('vbscript:'), false);

  const segments = parseSafeRichTextSegments(cleaned);
  const links = segments.filter((s) => s.kind === 'link');
  assert.equal(links.length, 2);
  assert.deepEqual(links[0], {
    kind: 'link',
    label: '晨报文档',
    href: 'https://example.org/docs/morning',
  });
  assert.deepEqual(links[1], {
    kind: 'link',
    label: 'https://example.org/report?day=1',
    href: 'https://example.org/report?day=1',
  });
  assert.ok(
    links.every((l) => l.href.startsWith('https://') || l.href.startsWith('http://')),
    'Only http/https links may ever be emitted',
  );
});

async function runCaptainSelfInboxDualDbSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-self-inbox-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const allowedLead = adapter.addSession('已授权事项主控', dir);
  const isolatedLead = adapter.addSession('隔离事项主控', dir);
  const otherUserLead = adapter.addSession('他人私密事项主控', dir);

  const userToken = `user-token-${randomUUID()}`;
  const policy: HubAuthPolicy = {
    async resolvePrincipal(req) {
      if (req.headers.authorization === `Bearer ${userToken}`) {
        return { id: 'bob', role: 'user' };
      }
      return undefined;
    },
    async authorizeSession(principal, _action, ctx) {
      if (principal.role === 'admin') return true;
      return ctx.sessionId === `${V2_TEST_SOURCE}.${otherUserLead.id}`;
    },
    async authorizeResource(principal, _action, ctx) {
      return principal.role === 'admin' || ctx.pluginId === 'captain' || ctx.pluginId === 'matters';
    },
  };

  let hub = await startCaptainV2Hub({ dir, adapter, pglite, policy });

  try {
    const catalog = (
      (
        await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
      ).json() as { sessions: Array<{ id: string; nativeId: string }> }
    ).sessions;
    const allowedPubId = catalog.find((s) => s.nativeId === allowedLead.id)!.id;
    const isolatedPubId = catalog.find((s) => s.nativeId === isolatedLead.id)!.id;
    const otherUserPubId = catalog.find((s) => s.nativeId === otherUserLead.id)!.id;

    // Bootstrap matters for admin & bob
    const allowedMatterId = (
      (
        await hub.app.inject({
          method: 'POST',
          url: '/api/matters/bootstrap',
          headers: hub.adminHeaders,
          payload: {
            title: '晨报与交付跟进',
            summary: '正常纳管事项',
            coordinatorSessionId: allowedPubId,
          },
        })
      ).json() as { matter: { id: string } }
    ).matter.id;

    const isolatedMatterId = (
      (
        await hub.app.inject({
          method: 'POST',
          url: '/api/matters/bootstrap',
          headers: hub.adminHeaders,
          payload: {
            title: '高度隔离事项',
            summary: '船长不可触达',
            coordinatorSessionId: isolatedPubId,
          },
        })
      ).json() as { matter: { id: string } }
    ).matter.id;

    const bobHeaders = { authorization: `Bearer ${userToken}` };
    const bobMatterRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: bobHeaders,
      payload: {
        title: 'Bob 专属事项',
        summary: '跨用户隔离测试',
        coordinatorSessionId: otherUserPubId,
      },
    });
    const bobMatterId =
      bobMatterRes.statusCode === 200
        ? (bobMatterRes.json() as { matter: { id: string } }).matter.id
        : undefined;

    // Start admin Captain with isolatedMatterId excluded via isolatedGroupIds
    const startReqId = randomUUID();
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-self',
        name: '自提卡船长',
        agent: 'codex',
        cwd: dir,
        requestId: startReqId,
        scope: {
          kind: 'all',
          includeDescendants: true,
          excludeGroupIds: [],
          isolatedGroupIds: [isolatedMatterId],
        },
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const captainSessionId = (startRes.json() as { sessionId: string }).sessionId;
    const captainNativeId = captainSessionId.slice(V2_TEST_SOURCE.length + 1);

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

    const callTool = (toolName: string, payload: Record<string, unknown>) =>
      hub.app.inject({
        method: 'POST',
        url: `/api/agent/tools/${toolName}`,
        headers: rwHeaders,
        payload,
      });

    // 1. Create a self-inbox card with dedupeKey, Markdown & bare links, mixed options, and message anchor
    const create1 = await callTool('captain_inbox_create', {
      question: '今日晨报有 2 项待办请查阅：[晨报文档](https://example.org/docs/brief-1)',
      whyNeedsUser: '包含需确认的发布排期与 [飞书交付清单](https://example.org/docs/checklist)',
      evidence: [
        '文档链接：[06:20 晨报](https://example.org/docs/morning-0620)',
        '巡检面板：https://example.org/dashboard/health',
        '忽略恶意链接：[xss](javascript:alert(1))',
      ],
      severity: 'decision',
      options: [
        { id: 'ack', label: '已阅关闭', action: 'dismiss' },
        {
          id: 'run',
          label: '立即启动发布检查',
          effect: '回流船长会话继续执行',
          recommended: true,
          action: 'reply',
        },
        '稍后提醒我',
      ],
      matterId: allowedMatterId,
      sourceMessageId: 'msg-brief-0620',
      sourceTurnId: 'turn-brief-0620',
      dedupeKey: 'morning-brief:2027-01-02',
    });
    assert.equal(create1.statusCode, 200, create1.body);
    const res1 = create1.json() as {
      ok: true;
      created: boolean;
      updated: boolean;
      item: CaptainMcpInboxItemView;
    };
    assert.equal(res1.created, true);
    assert.equal(res1.updated, false);
    assert.equal(res1.item.sourceKind, 'captain');
    assert.equal(res1.item.sessionId, captainSessionId);
    assert.equal(res1.item.sourceMessageId, 'msg-brief-0620');
    assert.equal(res1.item.sourceTurnId, 'turn-brief-0620');
    assert.equal(res1.item.dedupeKey, 'morning-brief:2027-01-02');
    assert.equal(res1.item.options.length, 3);
    assert.equal(res1.item.options[0]?.action, 'dismiss');
    assert.equal(res1.item.options[1]?.action, 'reply');
    assert.equal(res1.item.options[2]?.label, '稍后提醒我');
    assert.equal(res1.item.options[2]?.action, 'reply');
    assert.ok(
      res1.item.context.some((line) =>
        line.includes('[06:20 晨报](https://example.org/docs/morning-0620)'),
      ),
      'Markdown link target in evidence must survive without being stripped',
    );
    assert.ok(
      res1.item.context.some((line) => line.includes('https://example.org/dashboard/health')),
      'Bare https URL in evidence must survive',
    );
    assert.equal(
      res1.item.context.some((line) => line.includes('javascript:')),
      false,
      'javascript: URL must be neutralized',
    );

    // 2. Same dedupeKey while open -> idempotent in-place update (single item, version bumps 1 -> 2)
    const create2 = await callTool('captain_inbox_create', {
      question: '今日晨报更新（3 项待办）：[晨报 v2](https://example.org/docs/brief-2)',
      whyNeedsUser: '新增紧急线上巡检提醒',
      evidence: ['最新文档：[晨报 v2](https://example.org/docs/brief-2)'],
      severity: 'urgent',
      options: [
        { id: 'ack', label: '已阅关闭', action: 'dismiss' },
        { id: 'run', label: '立即执行巡检', recommended: true, action: 'reply' },
      ],
      matterId: allowedMatterId,
      sourceMessageId: 'msg-brief-0630',
      sourceTurnId: 'turn-brief-0620',
      dedupeKey: 'morning-brief:2027-01-02',
    });
    assert.equal(create2.statusCode, 200, create2.body);
    const res2 = create2.json() as {
      ok: true;
      created: boolean;
      updated: boolean;
      item: CaptainMcpInboxItemView;
    };
    assert.equal(res2.created, false);
    assert.equal(res2.updated, true);
    assert.equal(res2.item.itemId, res1.item.itemId, 'Must update existing open item in place');
    assert.equal(res2.item.version, 2);
    assert.equal(res2.item.severity, 'urgent');
    assert.equal(res2.item.sourceMessageId, 'msg-brief-0630');

    // 3. Same dedupeKey while snoozed -> STILL updates the snoozed item in place without creating duplicates
    const snoozeRes = await callTool('captain_inbox_resolve', {
      action: 'snooze',
      itemId: res1.item.itemId,
      durationMinutes: 30,
    });
    assert.equal(snoozeRes.statusCode, 200, snoozeRes.body);

    const create3 = await callTool('captain_inbox_create', {
      question: '今日晨报再次更新（snoozed 幂等）',
      severity: 'attention',
      dedupeKey: 'morning-brief:2027-01-02',
      options: [{ id: 'ack', label: '已阅关闭', action: 'dismiss' }],
    });
    assert.equal(create3.statusCode, 200, create3.body);
    const res3 = create3.json() as {
      created: boolean;
      updated: boolean;
      item: CaptainMcpInboxItemView;
    };
    assert.equal(res3.created, false);
    assert.equal(res3.updated, true);
    assert.equal(res3.item.itemId, res1.item.itemId);
    assert.equal(res3.item.state, 'snoozed');

    // Reopen it back to open for further checks
    const reopenRes = await callTool('captain_inbox_resolve', {
      action: 'reopen',
      itemId: res1.item.itemId,
    });
    assert.equal(reopenRes.statusCode, 200, reopenRes.body);

    // 4. Two different self-cards anchored to the SAME sourceTurnId must NOT collide
    const secondSameTurn = await callTool('captain_inbox_create', {
      question: '同轮次第二张卡：请扫码确认登录态',
      severity: 'urgent',
      sourceMessageId: 'msg-qr-0620',
      sourceTurnId: 'turn-brief-0620',
      dedupeKey: 'qr-login:2027-01-02',
      options: [
        { id: 'ack', label: '我已扫码，关闭提醒', action: 'dismiss' },
        { id: 'regen', label: '重新生成二维码', action: 'reply', recommended: true },
      ],
    });
    assert.equal(secondSameTurn.statusCode, 200, secondSameTurn.body);
    const secondCard = (secondSameTurn.json() as { item: CaptainMcpInboxItemView }).item;
    assert.notEqual(secondCard.itemId, res1.item.itemId);

    // 5. Ordinary user messages in Captain session must NOT cause reconciler to auto-close self-cards!
    await adapter.send(captainNativeId, '普通对话：今天天气怎么样？');
    adapter.completeTurn(captainNativeId, '今天天气晴朗。', 'turn-unrelated-chat');
    const bootAfterChat = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/bootstrap',
      headers: hub.adminHeaders,
    });
    assert.equal(bootAfterChat.statusCode, 200, bootAfterChat.body);
    const bootJson = bootAfterChat.json() as CaptainBootstrapResponse;
    assert.equal(bootJson.decisions.length, 2, 'Self-cards must stay open across unrelated chats');

    // 6. ACL Fail-Closed checks: isolated matterId, unauthorized cross-user matterId, and cross-user HTTP access
    const isolatedCreate = await callTool('captain_inbox_create', {
      question: '越权关联隔离事项',
      matterId: isolatedMatterId,
    });
    assert.equal(isolatedCreate.statusCode, 403, isolatedCreate.body);

    const unknownMatterCreate = await callTool('captain_inbox_create', {
      question: '越权关联不存在事项',
      matterId: 'matter-does-not-exist',
    });
    assert.equal(unknownMatterCreate.statusCode, 403, unknownMatterCreate.body);

    if (bobMatterId) {
      const crossUserRead = await hub.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/inbox/${encodeURIComponent(res1.item.itemId)}`,
        headers: bobHeaders,
      });
      assert.equal(crossUserRead.statusCode, 404, crossUserRead.body);

      const crossUserDecide = await hub.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/inbox/${encodeURIComponent(res1.item.itemId)}/decide`,
        headers: bobHeaders,
        payload: { optionId: 'ack' },
      });
      assert.equal(crossUserDecide.statusCode, 404, crossUserDecide.body);
    }

    // 7. Self-delegation & learn-progress are cleanly rejected for self-cards
    const delegateSelf = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${encodeURIComponent(secondCard.itemId)}/decide`,
      headers: hub.adminHeaders,
      payload: { delegateToCaptain: true },
    });
    assert.equal(delegateSelf.statusCode, 400, delegateSelf.body);

    const learnSelf = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${encodeURIComponent(secondCard.itemId)}/learn-progress`,
      headers: hub.adminHeaders,
      payload: { scope: 'matter' },
    });
    assert.equal(learnSelf.statusCode, 400, learnSelf.body);

    // 8. Restart persistence recovery: close hub, boot fresh hub against same DB
    await hub.close();
    hub = await startCaptainV2Hub({ dir, adapter, pglite, policy });

    const bootAfterRestart = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/bootstrap',
      headers: hub.adminHeaders,
    });
    assert.equal(bootAfterRestart.statusCode, 200, bootAfterRestart.body);
    const restartedBoot = bootAfterRestart.json() as CaptainBootstrapResponse;
    assert.equal(restartedBoot.decisions.length, 2, 'Both self-cards must persist across restart');
    const restartedQrCard = restartedBoot.decisions.find((d) => d.id === secondCard.itemId);
    assert.ok(restartedQrCard);
    assert.equal(restartedQrCard.sourceKind, 'captain');
    assert.equal(restartedQrCard.sourceMessageId, 'msg-qr-0620');
    assert.equal(restartedQrCard.sourceTurnId, 'turn-brief-0620');
    assert.equal(restartedQrCard.dedupeKey, 'qr-login:2027-01-02');
    assert.equal(restartedQrCard.options.find((o) => o.id === 'ack')?.action, 'dismiss');

    // 9. Silent dismiss option (`action: 'dismiss'`) -> ZERO messages sent to Captain or Matter lead!
    const capSentBeforeDismiss = adapter.sentFor(captainNativeId).length;
    const leadSentBeforeDismiss = adapter.sentFor(allowedLead.id).length;
    const dismissByOpt = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${encodeURIComponent(res1.item.itemId)}/decide`,
      headers: hub.adminHeaders,
      payload: { optionId: 'ack' },
    });
    assert.equal(dismissByOpt.statusCode, 200, dismissByOpt.body);
    assert.equal(
      adapter.sentFor(captainNativeId).length,
      capSentBeforeDismiss,
      'Dismiss option must send 0 messages to Captain',
    );
    assert.equal(
      adapter.sentFor(allowedLead.id).length,
      leadSentBeforeDismiss,
      'Dismiss option must send 0 messages to Matter lead',
    );

    // 10. After dismiss, same dedupeKey creates a FRESH card (never resurrects dismissed history)
    const nextCycleCreate = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/inbox',
      headers: hub.adminHeaders,
      payload: {
        question: '新一期晨报待办（历史已关闭不应复活）',
        severity: 'decision',
        matterId: allowedMatterId,
        dedupeKey: 'morning-brief:2027-01-02',
        options: [{ id: 'go', label: '继续推进', action: 'reply', recommended: true }],
      },
    });
    assert.equal(nextCycleCreate.statusCode, 200, nextCycleCreate.body);
    const nextCycleJson = nextCycleCreate.json() as {
      ok: true;
      created: boolean;
      updated: boolean;
      item: CaptainInboxItem;
    };
    assert.equal(nextCycleJson.created, true);
    assert.equal(nextCycleJson.updated, false);
    assert.notEqual(
      nextCycleJson.item.id,
      res1.item.itemId,
      'Closed item must stay closed; next cycle creates a brand new card',
    );

    // 11. Action option (`action: 'reply'`) & free-text reply route 100% to Captain session (0 to Matter lead!)
    const capSentBeforeReply = adapter.sentFor(captainNativeId).length;
    const leadSentBeforeReply = adapter.sentFor(allowedLead.id).length;

    const replyOptRes = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${encodeURIComponent(nextCycleJson.item.id)}/decide`,
      headers: hub.adminHeaders,
      payload: { optionId: 'go' },
    });
    assert.equal(replyOptRes.statusCode, 200, replyOptRes.body);
    assert.equal(
      adapter.sentFor(captainNativeId).length,
      capSentBeforeReply + 1,
      'Reply option on self-card must deliver directly to Captain session',
    );
    assert.equal(
      adapter.sentFor(allowedLead.id).length,
      leadSentBeforeReply,
      'Reply option on self-card must NEVER deliver to Matter lead',
    );
    assert.ok(
      adapter.sentFor(captainNativeId).at(-1)?.includes('继续推进'),
      'Captain session must receive option label with compact card context',
    );

    const freeTextRes = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${encodeURIComponent(secondCard.itemId)}/decide`,
      headers: hub.adminHeaders,
      payload: { replyText: '请发一个新的二维码链接' },
    });
    assert.equal(freeTextRes.statusCode, 200, freeTextRes.body);
    assert.equal(
      adapter.sentFor(captainNativeId).length,
      capSentBeforeReply + 2,
      'Free-text reply on self-card must deliver directly to Captain session',
    );
    assert.equal(
      adapter.sentFor(allowedLead.id).length,
      leadSentBeforeReply,
      'Free-text reply on self-card must NEVER deliver to Matter lead',
    );
    assert.ok(
      adapter.sentFor(captainNativeId).at(-1)?.includes('请发一个新的二维码链接'),
      'Captain session must receive free-text reply',
    );
  } finally {
    await hub.close();
    await pglite?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test(
  'captain_inbox_create & self-card lifecycle dual-DB regression [SQLite]',
  { timeout: 45_000 },
  async () => {
    await runCaptainSelfInboxDualDbSuite('sqlite');
  },
);

test(
  'captain_inbox_create & self-card lifecycle dual-DB regression [PostgreSQL/PGlite]',
  { timeout: 60_000 },
  async () => {
    await runCaptainSelfInboxDualDbSuite('postgres');
  },
);
