import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { HubAuthPolicy } from '../../../apps/daemon/src/hub-policy.ts';
import type { SessionMcpCredentials } from '../../../apps/daemon/src/storage/session-mcp-credentials.ts';
import {
  PostgresCaptainStore,
  SqliteCaptainStore,
  type CaptainBootstrapResponse,
  type CaptainStore,
} from '../src/index.ts';
import {
  TriageTestAdapter,
  V2_TEST_SOURCE,
  createPgliteContext,
  startCaptainV2Hub,
  waitForCondition,
} from './helpers.ts';

async function runDigestLedgerDualDbSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-digest-ledger-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const leadA = adapter.addSession('支付网关主控', dir);
  const leadB = adapter.addSession('数据对账主控', dir);
  const isolatedLead = adapter.addSession('隔离项目主控', dir);
  const bobLead = adapter.addSession('协作用户主控', dir);

  const bobToken = `bob-token-${randomUUID()}`;
  let bobCaptainSessionId = '';
  const policy: HubAuthPolicy = {
    async resolvePrincipal(req) {
      if (req.headers.authorization === `Bearer ${bobToken}`) {
        return { id: 'bob', role: 'user' };
      }
      return undefined;
    },
    async authorizeSession(principal, _action, ctx) {
      if (principal.role === 'admin') return true;
      return (
        ctx.sessionId.endsWith(`:${bobLead.id}`) ||
        ctx.sessionId.endsWith(`.${bobLead.id}`) ||
        ctx.sessionId === bobCaptainSessionId
      );
    },
    async authorizeResource(principal, _action, ctx) {
      return principal.role === 'admin' || ctx.pluginId === 'captain' || ctx.pluginId === 'matters';
    },
  };

  const hub = await startCaptainV2Hub({ dir, adapter, pglite, policy });

  try {
    const catalog = (
      (
        await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
      ).json() as { sessions: Array<{ id: string; nativeId: string }> }
    ).sessions;
    const leadAPubId = catalog.find((s) => s.nativeId === leadA.id)!.id;
    const leadBPubId = catalog.find((s) => s.nativeId === leadB.id)!.id;
    const isolatedPubId = catalog.find((s) => s.nativeId === isolatedLead.id)!.id;
    const bobPubId = catalog.find((s) => s.nativeId === bobLead.id)!.id;

    const createMatter = async (
      headers: Record<string, string>,
      title: string,
      coordinatorSessionId: string,
    ): Promise<string> => {
      const res = await hub.app.inject({
        method: 'POST',
        url: '/api/matters/bootstrap',
        headers,
        payload: { title, summary: `${title}概要`, coordinatorSessionId },
      });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json() as { matter: { id: string } }).matter.id;
    };

    const matterA = await createMatter(hub.adminHeaders, '支付网关升级', leadAPubId);
    const matterB = await createMatter(hub.adminHeaders, '日终对账治理', leadBPubId);
    const isolatedMatter = await createMatter(hub.adminHeaders, '隔离保密事项', isolatedPubId);

    const startReqId = randomUUID();
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-ledger',
        name: '账本船长',
        agent: 'codex',
        cwd: dir,
        requestId: startReqId,
        scope: {
          kind: 'all',
          includeDescendants: true,
          excludeGroupIds: [],
          isolatedGroupIds: [isolatedMatter],
        },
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
    const callCaptainTool = async (name: string, args: Record<string, unknown>) => {
      const res = await hub.app.inject({
        method: 'POST',
        url: `/api/agent/tools/${name}`,
        headers: {
          'x-pier-mcp-session-credential': capRwCred,
          'content-type': 'application/json',
        },
        payload: args,
      });
      return { status: res.statusCode, body: res.json() as Record<string, unknown> };
    };

    const store: CaptainStore = pglite
      ? new PostgresCaptainStore(createPgliteContext(pglite))
      : new SqliteCaptainStore(dir);
    await store.init?.();
    const todayBase = new Date();
    todayBase.setHours(0, 0, 0, 0);
    try {
      // -------------------------------------------------------------------------
      // 1. Migration v8 backward-compat: legacy rows with 4 NULL columns fallback
      // -------------------------------------------------------------------------
      const legacyProgressId = 'legacy-null-progress';
      const legacyCompletedId = 'legacy-null-completed';
      const legacyCreatedAt = new Date(todayBase.getTime() + 1_000).toISOString();
      if (backend === 'sqlite') {
        const db = (
          store as unknown as {
            db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } };
          }
        ).db;
        const insertSql = `INSERT INTO captain_digest_archive (
        id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
        title, summary, kind, actor, action, basis, outcome, needs_look, seen, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 0, 0, ?)`;
        db.prepare(insertSql).run(
          legacyProgressId,
          'cap-ledger',
          'admin',
          matterA,
          '支付网关升级',
          leadAPubId,
          'legacy-turn-1',
          '支付网关升级',
          '老库进展记录',
          'progress',
          legacyCreatedAt,
        );
        db.prepare(insertSql).run(
          legacyCompletedId,
          'cap-ledger',
          'admin',
          matterA,
          '支付网关升级',
          leadAPubId,
          'legacy-turn-2',
          '支付网关升级',
          '老库完成记录',
          'completed',
          legacyCreatedAt,
        );
      } else {
        await pglite!.query(
          `INSERT INTO public.pier_captain_digest_archive (
          id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
          title, summary, kind, actor, action, basis, outcome, needs_look, seen, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, NULL, NULL, NULL, FALSE, FALSE, $11)`,
          [
            legacyProgressId,
            'cap-ledger',
            'admin',
            matterA,
            '支付网关升级',
            leadAPubId,
            'legacy-turn-1',
            '支付网关升级',
            '老库进展记录',
            'progress',
            legacyCreatedAt,
          ],
        );
        await pglite!.query(
          `INSERT INTO public.pier_captain_digest_archive (
          id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
          title, summary, kind, actor, action, basis, outcome, needs_look, seen, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, NULL, NULL, NULL, FALSE, FALSE, $11)`,
          [
            legacyCompletedId,
            'cap-ledger',
            'admin',
            matterA,
            '支付网关升级',
            leadAPubId,
            'legacy-turn-2',
            '支付网关升级',
            '老库完成记录',
            'completed',
            legacyCreatedAt,
          ],
        );
      }

      const allAfterLegacy = await store.listDigestEntries({
        ownerId: 'admin',
        captainId: 'cap-ledger',
        since: todayBase.toISOString(),
      });
      const legacyProg = allAfterLegacy.find((e) => e.id === legacyProgressId);
      const legacyComp = allAfterLegacy.find((e) => e.id === legacyCompletedId);
      assert.ok(legacyProg, 'legacy progress row must be readable');
      assert.equal(legacyProg.actor, 'auto');
      assert.equal(legacyProg.action, 'progress');
      assert.ok(legacyComp, 'legacy completed row must be readable');
      assert.equal(legacyComp.actor, 'auto');
      assert.equal(legacyComp.action, 'completed');

      const autoFiltered = await store.listDigestEntries({
        ownerId: 'admin',
        captainId: 'cap-ledger',
        actors: ['auto'],
      });
      assert.equal(autoFiltered.length, 2, 'actors=["auto"] must match NULL legacy rows');
      const actionFilteredInitial = await store.listDigestEntries({
        ownerId: 'admin',
        captainId: 'cap-ledger',
        actors: ['user', 'captain'],
      });
      assert.equal(actionFilteredInitial.length, 0, 'legacy NULL rows must NOT appear in actions');

      // -------------------------------------------------------------------------
      // 2. Cover all 5 write points + same-session multi-disposal non-swallowing
      // -------------------------------------------------------------------------
      const seedOpenInbox = async (opts: {
        id: string;
        matterId: string;
        matterTitle: string;
        sessionId: string;
        turnId: string;
        question: string;
        sourceKind?: 'triage' | 'failed';
      }) => {
        const { item } = await store.createInboxItem({
          id: opts.id,
          captainId: 'cap-ledger',
          ownerId: 'admin',
          matterId: opts.matterId,
          matterTitle: opts.matterTitle,
          sessionId: opts.sessionId,
          sourceTurnId: opts.turnId,
          bucket: 'action_needed',
          priority: 'high',
          severity: 'decision',
          sourceKind: opts.sourceKind ?? 'triage',
          question: opts.question,
          whyNeedsUser: '需要确认方案方向',
          options: [
            { id: 'opt-go', label: '按灰度方案推进', action: 'reply', recommended: true },
            { id: 'opt-close', label: '暂不需要处理', action: 'dismiss' },
          ],
          verdict: 'decision',
          summary: opts.question,
        });
        return item;
      };

      // (1) User disposals on the SAME session (leadAPubId) with SAME turnId to prove no dedupe swallowing!
      const uDecideItem = await seedOpenInbox({
        id: 'inbox-u-decide',
        matterId: matterA,
        matterTitle: '支付网关升级',
        sessionId: leadAPubId,
        turnId: 'same-turn-multi',
        question: '是否开启 10% 灰度流量？参考 https://example.com/gray-plan',
      });
      const resDecide = await hub.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/inbox/${uDecideItem.id}/decide`,
        headers: hub.adminHeaders,
        payload: { optionId: 'opt-go', replyText: '按 10% 灰度推进并观察 30 分钟' },
      });
      assert.equal(resDecide.statusCode, 200, resDecide.body);

      const uDismissItem = await seedOpenInbox({
        id: 'inbox-u-dismiss',
        matterId: matterA,
        matterTitle: '支付网关升级',
        sessionId: leadAPubId,
        turnId: 'same-turn-multi-2',
        question: '重复告警确认：是否关闭本条提示？',
      });
      const resDismiss = await hub.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/inbox/${uDismissItem.id}/dismiss`,
        headers: hub.adminHeaders,
        payload: { reason: '线下已核实为历史抖动，忽略即可' },
      });
      assert.equal(resDismiss.statusCode, 200, resDismiss.body);

      const uArchiveItem = await seedOpenInbox({
        id: 'inbox-u-archive',
        matterId: matterA,
        matterTitle: '支付网关升级',
        sessionId: leadAPubId,
        turnId: 'same-turn-multi-3',
        question: '每日构建状态汇报：全量回归通过',
      });
      const resLearn = await hub.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/inbox/${uArchiveItem.id}/learn-progress`,
        headers: hub.adminHeaders,
        payload: { scope: 'matter', note: '构建回报以后自动归档' },
      });
      assert.equal(resLearn.statusCode, 200, resLearn.body);

      // (2) Captain route dispatch (existing matter)
      const routeRes = await callCaptainTool('captain_route', {
        action: 'dispatch_existing',
        itemKey: 'route-item-1',
        matterId: matterA,
        intent: '补充支付回调超时边界单测并回归验证',
      });
      assert.equal(routeRes.status, 200, JSON.stringify(routeRes.body));

      // (3) Captain inbox_create + inbox_resolve (snooze/reopen/archive_progress/dismiss/reply) + handoff
      const raiseRes = await callCaptainTool('captain_inbox_create', {
        question: '请确认发布窗口与回滚预案 [预案文档](https://docs.example.org/rollback)',
        whyNeedsUser: '涉及生产变更窗口审批',
        matterId: matterA,
        severity: 'decision',
        dedupeKey: 'ledger-raise-1',
      });
      assert.equal(raiseRes.status, 200, JSON.stringify(raiseRes.body));

      const capSnoozeItem = await seedOpenInbox({
        id: 'inbox-cap-snooze-reopen',
        matterId: matterA,
        matterTitle: '支付网关升级',
        sessionId: leadAPubId,
        turnId: 'cap-turn-1',
        question: '压测环境扩容审批确认',
      });
      const snoozeRes = await callCaptainTool('captain_inbox_resolve', {
        action: 'snooze',
        itemId: capSnoozeItem.id,
        durationMinutes: 60,
        reason: '等待压测峰值数据稳定后再提醒',
      });
      assert.equal(snoozeRes.status, 200, JSON.stringify(snoozeRes.body));

      const reopenRes = await callCaptainTool('captain_inbox_resolve', {
        action: 'reopen',
        itemId: capSnoozeItem.id,
        note: '压测数据已出炉，需用户拍板是否扩容',
      });
      assert.equal(reopenRes.status, 200, JSON.stringify(reopenRes.body));

      const archiveCapRes = await callCaptainTool('captain_inbox_resolve', {
        action: 'archive_progress',
        itemId: capSnoozeItem.id,
        learnScope: 'none',
        reason: '已核查实为常规进度同步，归入航志',
      });
      assert.equal(archiveCapRes.status, 200, JSON.stringify(archiveCapRes.body));

      const capDismissItem = await seedOpenInbox({
        id: 'inbox-cap-dismiss',
        matterId: matterA,
        matterTitle: '支付网关升级',
        sessionId: leadAPubId,
        turnId: 'cap-turn-2',
        question: '核实是否还需人工介入',
      });
      const capDismissRes = await callCaptainTool('captain_inbox_resolve', {
        action: 'dismiss',
        itemId: capDismissItem.id,
        reason: '原会话已自行修复并通过单测',
      });
      assert.equal(capDismissRes.status, 200, JSON.stringify(capDismissRes.body));

      const capReplyItem = await seedOpenInbox({
        id: 'inbox-cap-reply',
        matterId: matterA,
        matterTitle: '支付网关升级',
        sessionId: leadAPubId,
        turnId: 'cap-turn-3',
        question: '是否保留旧兼容接口一个版本？',
      });
      const capReplyRes = await callCaptainTool('captain_inbox_resolve', {
        action: 'reply',
        itemId: capReplyItem.id,
        replyText: '保留旧兼容接口至下个次版本，注意勿泄漏 sk-secret1234567890abcd',
        authorizationBasis: '用户明确授权按兼容策略回复',
      });
      assert.equal(capReplyRes.status, 200, JSON.stringify(capReplyRes.body));

      const capHandoffItem = await seedOpenInbox({
        id: 'inbox-cap-handoff',
        matterId: matterA,
        matterTitle: '支付网关升级',
        sessionId: leadAPubId,
        turnId: 'cap-turn-4',
        question: '账务对账字段不一致需对账组核查',
      });
      const capHandoffRes = await callCaptainTool('captain_inbox_handoff', {
        itemId: capHandoffItem.id,
        target: 'matter',
        targetMatterId: matterB,
        note: '请日终对账主控优先核查字段口径',
      });
      assert.equal(capHandoffRes.status, 200, JSON.stringify(capHandoffRes.body));

      // (4) Captain matter_ops (pause_retries)
      await seedOpenInbox({
        id: 'inbox-fail-ops',
        matterId: matterA,
        matterTitle: '支付网关升级',
        sessionId: leadAPubId,
        turnId: 'cap-turn-fail',
        question: '上游超时重试失败',
        sourceKind: 'failed',
      });
      const opsRes = await callCaptainTool('captain_matter_ops', {
        action: 'pause_retries',
        matterId: matterA,
        durationMinutes: 45,
        reason: '避免上游限流雪崩，先暂缓失败重试',
      });
      assert.equal(opsRes.status, 200, JSON.stringify(opsRes.body));

      // (5) Auto collector progress entry + dedupe still intact for auto rows
      adapter.completeTurn(leadA.id, '已完成 36/36 条边界单测，流水线全绿。', 'auto-turn-1');
      await hub.events.queueNative(leadAPubId, { type: 'turn.completed', turnId: 'auto-turn-1' });
      await hub.events.publishNative();

      const autoCollected = await waitForCondition(async () => {
        const rows = await store.listDigestEntries({
          ownerId: 'admin',
          captainId: 'cap-ledger',
          actors: ['auto'],
          limit: 50,
        });
        return rows.find((e) => e.sourceTurnId === 'auto-turn-1');
      });
      assert.equal(autoCollected.actor, 'auto');
      assert.ok(autoCollected.action === 'progress' || autoCollected.action === 'completed');

      // Re-inserting same (captainId, sessionId, sourceTurnId) for auto entry must still dedupe
      const dupAuto = await store.createDigestEntry({
        id: randomUUID(),
        captainId: 'cap-ledger',
        ownerId: 'admin',
        matterId: matterA,
        matterTitle: '支付网关升级',
        sessionId: leadAPubId,
        sourceTurnId: 'auto-turn-1',
        title: '支付网关升级',
        summary: '重复轮次不应重复写入',
        kind: 'progress',
        actor: 'auto',
        action: 'progress',
      });
      assert.equal(dupAuto.created, false, 'auto digest rows must keep turn-level dedupe');

      // Verify all 5 categories are recorded cleanly with zero silent drops and zero secret leaks
      const actionEntries = await store.listDigestEntries({
        ownerId: 'admin',
        captainId: 'cap-ledger',
        actors: ['user', 'captain'],
        limit: 100,
      });
      const hasAction = (actor: 'user' | 'captain', action: string) =>
        actionEntries.some((e) => e.actor === actor && e.action === action);

      assert.ok(hasAction('user', 'decided'), 'missing user/decided');
      assert.ok(hasAction('user', 'dismissed'), 'missing user/dismissed');
      assert.ok(hasAction('user', 'archived'), 'missing user/archived');
      assert.ok(hasAction('captain', 'dispatched'), 'missing captain/dispatched');
      assert.ok(hasAction('captain', 'raised'), 'missing captain/raised');
      assert.ok(hasAction('captain', 'snoozed'), 'missing captain/snoozed');
      assert.ok(hasAction('captain', 'archived'), 'missing captain/archived');
      assert.ok(hasAction('captain', 'dismissed'), 'missing captain/dismissed');
      assert.ok(hasAction('captain', 'decided'), 'missing captain/decided');
      assert.ok(hasAction('captain', 'handed_off'), 'missing captain/handed_off');
      assert.ok(hasAction('captain', 'ops'), 'missing captain/ops');

      // Verify archive_progress produced exactly ONE entry for uArchiveItem and ONE for capSnoozeItem (no double write)
      const userArchivedRows = actionEntries.filter(
        (e) => e.actor === 'user' && e.action === 'archived',
      );
      assert.equal(
        userArchivedRows.length,
        1,
        'user learn-progress must produce exactly 1 ledger row',
      );
      const capArchivedRows = actionEntries.filter(
        (e) => e.actor === 'captain' && e.action === 'archived',
      );
      assert.equal(
        capArchivedRows.length,
        1,
        'captain archive_progress must produce exactly 1 ledger row',
      );

      // Verify secret token redaction on captain reply outcome
      const capDecidedRow = actionEntries.find(
        (e) => e.actor === 'captain' && e.action === 'decided',
      );
      assert.ok(capDecidedRow);
      assert.equal(
        (capDecidedRow.outcome ?? '').includes('sk-secret1234567890abcd'),
        false,
        'sensitive token must never be persisted into ledger outcome',
      );

      const expectedActionCount = actionEntries.length;
      assert.ok(
        expectedActionCount >= 12,
        `expected >= 12 action rows, got ${expectedActionCount}`,
      );

      // -------------------------------------------------------------------------
      // 3. Pitfall #2: 80 newer 'auto' rows must NOT push disposals out of bootstrap
      //    + isolated matter ACL filtering stays exact on both all & action lists
      // -------------------------------------------------------------------------
      const burstBaseMs = Date.now() + 5_000;
      for (let i = 0; i < 80; i += 1) {
        await store.createDigestEntry({
          id: `auto-burst-${i}`,
          captainId: 'cap-ledger',
          ownerId: 'admin',
          matterId: matterA,
          matterTitle: '支付网关升级',
          sessionId: leadAPubId,
          sourceTurnId: `burst-turn-${i}`,
          title: '支付网关升级',
          summary: `自动巡检流水 #${i + 1}`,
          kind: i % 3 === 0 ? 'completed' : 'progress',
          actor: 'auto',
          action: i % 3 === 0 ? 'completed' : 'progress',
          createdAt: new Date(burstBaseMs + i * 100).toISOString(),
        });
      }

      // Also seed an isolated-matter disposal entry + isolated auto entry -> must be stripped by ACL!
      await store.createDigestEntry({
        id: 'isolated-action-secret',
        captainId: 'cap-ledger',
        ownerId: 'admin',
        matterId: isolatedMatter,
        matterTitle: '隔离保密事项',
        sessionId: isolatedPubId,
        title: '隔离保密事项',
        summary: '不应对外展示的隔离处置',
        kind: 'progress',
        actor: 'captain',
        action: 'dispatched',
        basis: '隔离依据',
        outcome: '隔离处置结论',
        createdAt: new Date(burstBaseMs + 9_999).toISOString(),
      });

      const bootRes = await hub.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/bootstrap?captainId=cap-ledger&digestSince=${encodeURIComponent(todayBase.toISOString())}&digestLimit=50`,
        headers: hub.adminHeaders,
      });
      assert.equal(bootRes.statusCode, 200, bootRes.body);
      const boot = bootRes.json() as CaptainBootstrapResponse;

      assert.equal(boot.digest.entries.length, 50, 'all stream page should respect digestLimit=50');
      assert.ok(
        boot.digest.todayCount >= 80 + expectedActionCount,
        `todayCount (${boot.digest.todayCount}) must include all authorized auto + action rows`,
      );
      assert.equal(
        boot.digest.actionCount,
        expectedActionCount,
        'actionCount must match exact authorized disposal count (excluding isolated matter)',
      );
      assert.equal(
        boot.digest.actionEntries.length,
        expectedActionCount,
        '80 newer auto rows must NOT push earlier user/captain disposals out of actionEntries',
      );
      assert.ok(
        boot.digest.actionEntries.every((e) => e.actor === 'user' || e.actor === 'captain'),
        'actionEntries must only contain user/captain disposals',
      );
      assert.equal(
        boot.digest.actionEntries.some((e) => e.id === 'isolated-action-secret'),
        false,
        'isolated matter disposal must be filtered out by ACL',
      );
      assert.equal(
        boot.digest.entries.some((e) => e.id === 'isolated-action-secret'),
        false,
        'isolated matter entry must be filtered out of all stream too',
      );

      // Non-admin ACL isolation check: bob has own captain and cannot see unauthorized disposals
      const bobHeaders = { authorization: `Bearer ${bobToken}` };
      const bobMatter = await createMatter(bobHeaders, 'Bob 事项', bobPubId);
      const adminCaptain = (await store.listCaptains({ ownerId: 'admin' }))[0]!;
      await store.createCaptain({
        workspaceId: adminCaptain.workspaceId,
        ownerId: 'bob',
        id: 'cap-bob',
        name: 'Bob 船长',
        agent: 'codex',
        cwd: dir,
        sessionId: bobPubId,
      });
      bobCaptainSessionId = bobPubId;
      // Seed 1 authorized bob disposal + 1 unauthorized matterA disposal under bob's ownerId
      // Plus 60 auto entries so restricted keyset pagination is exercised too!
      for (let i = 0; i < 60; i += 1) {
        await store.createDigestEntry({
          id: `bob-auto-${i}`,
          captainId: 'cap-bob',
          ownerId: 'bob',
          matterId: i % 2 === 0 ? bobMatter : matterA,
          matterTitle: i % 2 === 0 ? 'Bob 事项' : '支付网关升级',
          sessionId: i % 2 === 0 ? bobPubId : leadAPubId,
          sourceTurnId: `bob-auto-turn-${i}`,
          title: i % 2 === 0 ? 'Bob 事项' : '支付网关升级',
          summary: `Bob 自动流水 #${i + 1}`,
          kind: 'progress',
          actor: 'auto',
          action: 'progress',
          createdAt: new Date(burstBaseMs + 10_000 + i * 100).toISOString(),
        });
      }
      await store.createDigestEntry({
        id: 'bob-own-action',
        captainId: 'cap-bob',
        ownerId: 'bob',
        matterId: bobMatter,
        matterTitle: 'Bob 事项',
        sessionId: bobPubId,
        title: 'Bob 事项',
        summary: 'Bob 自己的拍板',
        kind: 'progress',
        actor: 'user',
        action: 'decided',
        basis: 'Bob 的问题',
        outcome: 'Bob 同意发布',
        createdAt: new Date(burstBaseMs + 500).toISOString(),
      });
      await store.createDigestEntry({
        id: 'bob-unauthorized-session-action',
        captainId: 'cap-bob',
        ownerId: 'bob',
        matterId: matterA,
        matterTitle: '支付网关升级',
        sessionId: leadAPubId,
        title: '支付网关升级',
        summary: '无权会话处置',
        kind: 'progress',
        actor: 'captain',
        action: 'dispatched',
        basis: '越权依据',
        outcome: '越权结论',
        createdAt: new Date(burstBaseMs + 600).toISOString(),
      });

      const bobBootRes = await hub.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/bootstrap?captainId=cap-bob&digestSince=${encodeURIComponent(todayBase.toISOString())}&digestLimit=50`,
        headers: bobHeaders,
      });
      assert.equal(bobBootRes.statusCode, 200, bobBootRes.body);
      const bobBoot = bobBootRes.json() as CaptainBootstrapResponse;
      assert.equal(bobBoot.digest.actionCount, 1);
      assert.equal(
        bobBoot.digest.todayCount,
        31,
        'bob must see only 30 authorized auto + 1 own action',
      );
      assert.deepEqual(
        bobBoot.digest.actionEntries.map((e) => e.id),
        ['bob-own-action'],
      );
    } finally {
      await store.close();
    }
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test(
  'Captain digest disposal ledger dual-db (SQLite): Migration v8, 5 write points, multi-disposal non-swallowing, >80 auto non-eviction & ACL',
  { timeout: 60_000 },
  async () => {
    await runDigestLedgerDualDbSuite('sqlite');
  },
);

test(
  'Captain digest disposal ledger dual-db (PostgreSQL / PGlite): Migration v8, 5 write points, multi-disposal non-swallowing, >80 auto non-eviction & ACL',
  { timeout: 60_000 },
  async () => {
    await runDigestLedgerDualDbSuite('postgres');
  },
);
