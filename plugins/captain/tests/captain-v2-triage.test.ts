import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import type { HubAuthPolicy } from '../../../apps/daemon/src/hub-policy.ts';
import {
  PostgresCaptainStore,
  SqliteCaptainStore,
  inboxItemToDecisionCard,
  type CaptainBootstrapResponse,
  type CaptainStore,
  type CaptainTriagePolicy,
} from '../src/index.ts';
import {
  TriageTestAdapter,
  createPgliteContext,
  startCaptainV2Hub,
  waitForCondition,
} from './helpers.ts';

test('v1 -> v2 auto-migration symmetry (SQLite + PGlite): legacy inbox upgrades cleanly alongside triage_policies and digest_archive', async () => {
  // 1. SQLite legacy v1 DB -> v2 auto-migration
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-v2-mig-'));
  const sqlitePath = join(dir, 'plugins', 'captain', 'captain.sqlite');
  mkdirSync(join(dir, 'plugins', 'captain'), { recursive: true });
  const rawDb = new DatabaseSync(sqlitePath);
  rawDb.exec(`
    CREATE TABLE captain_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO captain_meta (key, value) VALUES ('revision', '5');
    CREATE TABLE captain_inbox (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      matter_id TEXT NOT NULL,
      matter_title TEXT NOT NULL,
      session_id TEXT NOT NULL,
      source_turn_id TEXT NOT NULL,
      event_cursor INTEGER,
      bucket TEXT NOT NULL,
      priority TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail_ref TEXT,
      state TEXT NOT NULL,
      snooze_until TEXT,
      reply_request_id TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (captain_id, session_id, source_turn_id)
    );
    INSERT INTO captain_inbox (
      id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
      event_cursor, bucket, priority, summary, detail_ref, state, snooze_until,
      reply_request_id, version, created_at, updated_at
    ) VALUES (
      'legacy-1', 'cap-1', 'admin', 'm-1', '旧事项', 'codex.s1', 'escalation:legacy-deploy',
      1, 'action_needed', 'high', '请确认是否继续部署？', NULL, 'open', NULL,
      NULL, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
    );
  `);
  rawDb.close();

  const sqliteStore = new SqliteCaptainStore(dir);
  try {
    const legacy = sqliteStore.getInboxItem('legacy-1');
    assert.ok(legacy);
    const card = inboxItemToDecisionCard(legacy);
    assert.equal(card.id, 'legacy-1');
    assert.equal(card.sourceKind, 'escalation');
    assert.ok(card.question.includes('部署'));
    assert.ok(card.options.length >= 2);

    const { policy, created } = sqliteStore.createTriagePolicy({
      id: randomUUID(),
      ownerSubject: 'admin',
      captainId: 'cap-1',
      matterId: 'm-1',
      patternKind: 'matter',
      patternValue: 'm-1',
      action: 'digest',
      note: '归档常规汇报',
    });
    assert.equal(created, true);
    assert.equal(sqliteStore.listTriagePolicies({ ownerSubject: 'admin' }).length, 1);
    assert.equal(sqliteStore.deleteTriagePolicy('other-user', policy.id), false);
    assert.equal(sqliteStore.deleteTriagePolicy('admin', policy.id), true);

    const { entry } = sqliteStore.createDigestEntry({
      id: randomUUID(),
      captainId: 'cap-1',
      ownerId: 'admin',
      matterId: 'm-1',
      matterTitle: '旧事项',
      sessionId: 'codex.s1',
      sourceTurnId: 'turn-d1',
      title: '旧事项',
      summary: '单测通过',
      kind: 'completed',
      needsLook: false,
    });
    assert.equal(sqliteStore.listDigestEntries({ ownerId: 'admin' }).length, 1);
    assert.equal(entry.kind, 'completed');
  } finally {
    sqliteStore.close();
    await rm(dir, { recursive: true, force: true });
  }

  // 2. PGlite legacy v1 DB -> v2 auto-migration
  const pglite = new PGlite();
  await pglite.waitReady;
  const pgCtx = createPgliteContext(pglite);
  await pglite.exec(`
    CREATE TABLE public.pier_plugin_migrations (
      plugin_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (plugin_id, version)
    );
    INSERT INTO public.pier_plugin_migrations (plugin_id, version, name)
    VALUES ('captain', 1, '001_captain_initial');
    CREATE TABLE public.pier_captain_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO public.pier_captain_meta (key, value) VALUES ('revision', '5');
    CREATE TABLE public.pier_captain_captains (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE public.pier_captain_generations (
      captain_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (captain_id, generation)
    );
    CREATE TABLE public.pier_captain_routes (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      source_turn_id TEXT NOT NULL,
      item_key TEXT NOT NULL,
      action TEXT NOT NULL,
      state TEXT NOT NULL,
      intent_ref TEXT NOT NULL,
      target_matter_id TEXT,
      target_session_id TEXT,
      request_id TEXT UNIQUE,
      receipt_json TEXT,
      error_code TEXT,
      error_message TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE public.pier_captain_inbox (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      matter_id TEXT NOT NULL,
      matter_title TEXT NOT NULL,
      session_id TEXT NOT NULL,
      source_turn_id TEXT NOT NULL,
      event_cursor BIGINT,
      bucket TEXT NOT NULL,
      priority TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail_ref TEXT,
      state TEXT NOT NULL,
      snooze_until TEXT,
      reply_request_id TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (captain_id, session_id, source_turn_id)
    );
    INSERT INTO public.pier_captain_inbox (
      id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
      event_cursor, bucket, priority, summary, detail_ref, state, snooze_until,
      reply_request_id, version, created_at, updated_at
    ) VALUES (
      'legacy-pg-1', 'cap-1', 'admin', 'm-1', '旧事项PG', 'codex.s1', 'escalation:legacy-deploy',
      1, 'action_needed', 'high', '请确认是否继续部署？', NULL, 'open', NULL,
      NULL, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
    );
  `);

  const pgStore = new PostgresCaptainStore(pgCtx);
  await pgStore.init();
  try {
    const legacy = await pgStore.getInboxItem('legacy-pg-1');
    assert.ok(legacy);
    assert.equal(inboxItemToDecisionCard(legacy).id, 'legacy-pg-1');

    const { policy, created } = await pgStore.createTriagePolicy({
      id: randomUUID(),
      ownerSubject: 'admin',
      captainId: 'cap-1',
      matterId: 'm-1',
      patternKind: 'matter',
      patternValue: 'm-1',
      action: 'digest',
      note: 'PG归档策略',
    });
    assert.equal(created, true);
    assert.equal((await pgStore.listTriagePolicies({ ownerSubject: 'admin' })).length, 1);
    assert.equal(await pgStore.deleteTriagePolicy('other-user', policy.id), false);
    assert.equal(await pgStore.deleteTriagePolicy('admin', policy.id), true);

    await pgStore.createDigestEntry({
      id: randomUUID(),
      captainId: 'cap-1',
      ownerId: 'admin',
      matterId: 'm-1',
      matterTitle: '旧事项PG',
      sessionId: 'codex.s1',
      sourceTurnId: 'turn-d1',
      title: '旧事项PG',
      summary: '构建通过',
      kind: 'completed',
      needsLook: false,
    });
    assert.equal((await pgStore.listDigestEntries({ ownerId: 'admin' })).length, 1);
  } finally {
    pgStore.close();
    await pglite.close();
  }
});

async function runCaptainV2E2ESuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-v2-e2e-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const lead1 = adapter.addSession('网关重构主控', dir);
  const lead2 = adapter.addSession('支付对账主控', dir);

  const hub = await startCaptainV2Hub({ dir, adapter, pglite });

  try {
    // Discover public session IDs
    const catalogRes = await hub.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: hub.adminHeaders,
    });
    const catalog = catalogRes.json<{ sessions: Array<{ id: string; nativeId: string }> }>()
      .sessions;
    const pub1 = catalog.find((s) => s.nativeId === lead1.id)!.id;
    const pub2 = catalog.find((s) => s.nativeId === lead2.id)!.id;

    // Create two Matters
    const m1Res = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: { title: '网关重构', summary: '重试与超时治理', coordinatorSessionId: pub1 },
    });
    assert.equal(m1Res.statusCode, 200, m1Res.body);
    const m1 = (m1Res.json() as { matter: { id: string } }).matter.id;

    const m2Res = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: { title: '支付对账', summary: '对账链路改造', coordinatorSessionId: pub2 },
    });
    assert.equal(m2Res.statusCode, 200, m2Res.body);
    const m2 = (m2Res.json() as { matter: { id: string } }).matter.id;

    // Start Captain
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-v2',
        name: '二号船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const capSessionId = (startRes.json() as { sessionId: string }).sessionId;
    const capNativeId = [...adapter.sessions.values()].find((s) =>
      capSessionId.endsWith(`.${s.id}`),
    )!.id;

    // 1. Routine completion, progress sync, test pass, and polite closing questions -> NEVER enter decisions, ALWAYS enter digest
    const routineMessages = [
      '已完成代码修改，所有单元测试通过并已提交。',
      '进展同步：网关限流逻辑已完成 70%，还有什么需要我帮忙的吗？',
      'All tests passed and PR merged to main. Let me know if you need anything else?',
    ];
    for (let i = 0; i < routineMessages.length; i++) {
      const turnId = adapter.completeTurn(lead1.id, routineMessages[i]!, `routine-${i}`);
      await hub.events.queueNative(pub1, { type: 'turn.completed', turnId });
      await hub.events.publishNative();
    }

    const bootAfterRoutine = await waitForCondition(async () => {
      const res = await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-v2',
        headers: hub.adminHeaders,
      });
      const body = res.json<CaptainBootstrapResponse>();
      return body.digest.entries.length >= 3 ? { res, body } : undefined;
    });
    assert.equal(
      bootAfterRoutine.body.decisions.length,
      0,
      'routine progress/completion/polite replies MUST NEVER enter open decisions',
    );
    assert.equal(bootAfterRoutine.body.digest.entries.length, 3);
    assert.equal(bootAfterRoutine.body.managedMatterCount, 2);
    assert.equal(
      bootAfterRoutine.body.runningMatters.length,
      0,
      'idle managed matters must never be reported as runningMatters',
    );
    assert.equal(bootAfterRoutine.body.captain?.id, 'cap-v2');

    // Verify ETag / If-None-Match 304 behavior
    const etag1 = bootAfterRoutine.res.headers.etag as string;
    assert.ok(etag1, 'bootstrap must return an ETag header');
    const cached304 = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/bootstrap?captainId=cap-v2',
      headers: { ...hub.adminHeaders, 'if-none-match': etag1 },
    });
    assert.equal(cached304.statusCode, 304, 'unchanged bootstrap must return 304 Not Modified');

    // 2. L0 Hard Gate fast-track: waiting-approval, waiting-input, matter.escalated, turn.failed
    adapter.setWaitingApproval(lead1.id, {
      key: 'appr-1',
      title: '执行数据库迁移脚本',
      description: 'pnpm db:migrate --prod',
      choices: ['accept', 'decline'],
    });
    adapter.setWaitingInput(lead2.id, {
      key: 'q-1',
      turnId: 'turn-q-1',
      blocking: true,
      skip: 'none',
      questions: [
        {
          id: 'env',
          title: '请选择目标对账环境',
          allowCustom: false,
          options: [
            { label: '预发环境', value: 'staging', description: '先在预发验证' },
            { label: '生产环境', value: 'prod', description: '直接跑生产对账' },
          ],
        },
      ],
    });
    // Trigger real daemon detail observation with the public session IDs to emit `session.activity` (`waiting-approval` & `waiting-input`)
    const d1 = await adapter.read(lead1.id);
    d1.session.id = pub1;
    await hub.events.detail(d1);
    const d2 = await adapter.read(lead2.id);
    d2.session.id = pub2;
    await hub.events.detail(d2);

    await waitForCondition(async () => {
      const res = await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-v2',
        headers: hub.adminHeaders,
      });
      const body = res.json<CaptainBootstrapResponse>();
      const kinds = new Set(body.decisions.map((d) => d.sourceKind));
      return kinds.has('approval') && kinds.has('input') ? body : undefined;
    });

    // Explicit matter.escalated (plugin.matters.delegation.escalated)
    adapter.clearWaiting(lead1.id);
    adapter.completeTurn(lead1.id, '子任务多次失败已上报主控。', 'esc-turn-1');
    await hub.events.publishPluginEvent('matters', {
      type: 'delegation.escalated',
      resourceId: 'del-1',
      sessionId: 'codex.child-1',
      ownerId: 'admin',
      payload: {
        matterId: m1,
        delegationId: 'del-1',
        childSessionId: 'codex.child-1',
        supervisorSessionId: pub1,
        escalationRevision: 1,
      },
    });

    // Fatal turn.failed
    const failedTurnId = adapter.failTurn(lead2.id, '数据库连接超时导致任务失败', 'fail-turn-1', {
      kind: 'unknown',
      detail: 'ECONNREFUSED 127.0.0.1:5432',
      retryable: true,
    });
    await hub.events.queueNative(pub2, {
      type: 'turn.failed',
      turnId: failedTurnId,
    });
    await hub.events.publishNative();

    const bootAfterL0 = await waitForCondition(async () => {
      const res = await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-v2',
        headers: { ...hub.adminHeaders, 'if-none-match': etag1 },
      });
      if (res.statusCode !== 200) return undefined;
      const body = res.json<CaptainBootstrapResponse>();
      return body.decisions.length >= 4 ? { res, body } : undefined;
    });

    const sourceKinds = new Set(bootAfterL0.body.decisions.map((d) => d.sourceKind));
    assert.ok(sourceKinds.has('approval'), 'waiting-approval must fast-track via L0');
    assert.ok(sourceKinds.has('input'), 'waiting-input must fast-track via L0');
    assert.ok(sourceKinds.has('escalation'), 'matter.escalated must fast-track via L0');
    assert.ok(sourceKinds.has('failed'), 'turn.failed must fast-track via L0');
    for (const card of bootAfterL0.body.decisions) {
      assert.equal(card.severity, 'urgent');
      assert.ok(card.question.length > 0);
      assert.ok(card.whyNeedsUser.length > 0);
      assert.ok(card.options.length >= 2);
      assert.ok(card.options.some((o) => o.recommended === true));
    }

    // 3. POST /inbox/:id/decide (optionId, replyText, delegateToCaptain)
    const approvalCard = bootAfterL0.body.decisions.find((d) => d.sourceKind === 'approval')!;
    const inputCard = bootAfterL0.body.decisions.find((d) => d.sourceKind === 'input')!;
    const failedCard = bootAfterL0.body.decisions.find((d) => d.sourceKind === 'failed')!;
    const escalationCard = bootAfterL0.body.decisions.find((d) => d.sourceKind === 'escalation')!;

    const lead1Before = adapter.sentFor(lead1.id).length;
    const capBefore = adapter.sentFor(capNativeId).length;
    const decideOptRes = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${approvalCard.id}/decide`,
      headers: hub.adminHeaders,
      payload: { optionId: approvalCard.options[0]!.id },
    });
    assert.equal(decideOptRes.statusCode, 200, decideOptRes.body);
    const decideOptBody = decideOptRes.json<{ ok: boolean; receiptNote: string }>();
    assert.equal(decideOptBody.ok, true);
    assert.ok(decideOptBody.receiptNote.includes('批准执行'));
    assert.equal(adapter.sentFor(lead1.id).length, lead1Before + 1);
    assert.equal(
      adapter.sentFor(capNativeId).length,
      capBefore,
      'option decide uses 0 Captain turns',
    );

    const lead2Before = adapter.sentFor(lead2.id).length;
    const decideTextRes = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${inputCard.id}/decide`,
      headers: hub.adminHeaders,
      payload: { replyText: '先用预发环境执行完整对账。' },
    });
    assert.equal(decideTextRes.statusCode, 200, decideTextRes.body);
    assert.equal(adapter.sentFor(lead2.id).length, lead2Before + 1);
    assert.ok(adapter.sentFor(lead2.id).at(-1)!.includes('先用预发环境'));

    const lead2BeforeDelegate = adapter.sentFor(lead2.id).length;
    const decideDelegateRes = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${failedCard.id}/decide`,
      headers: hub.adminHeaders,
      payload: { delegateToCaptain: true, replyText: '优先排查连接池配置' },
    });
    assert.equal(decideDelegateRes.statusCode, 200, decideDelegateRes.body);
    const decideDelegateBody = decideDelegateRes.json<{
      ok: boolean;
      receiptNote: string;
      item: { state: string };
    }>();
    assert.equal(decideDelegateBody.ok, true);
    assert.equal(
      decideDelegateBody.item.state,
      'delegated',
      'delegateToCaptain must transition item to delegated (not replied)',
    );
    assert.equal(
      adapter.sentFor(capNativeId).length,
      capBefore + 1,
      'delegateToCaptain notifies Captain',
    );
    assert.equal(
      adapter.sentFor(lead2.id).length,
      lead2BeforeDelegate,
      'delegateToCaptain must NOT send any message to origin Matter lead',
    );
    const delegatePrompt = adapter.sentFor(capNativeId).at(-1)!;
    assert.ok(delegatePrompt.includes('优先排查连接池配置'));
    assert.ok(delegatePrompt.includes(failedCard.id));
    assert.equal(delegatePrompt.includes('向原主控回复最终决定'), false);

    // Dismiss the escalation card via decide
    const decideEscRes = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${escalationCard.id}/decide`,
      headers: hub.adminHeaders,
      payload: { optionId: escalationCard.options[0]!.id },
    });
    assert.equal(decideEscRes.statusCode, 200, decideEscRes.body);

    // 4. Non-L0 tradeoff prose NEVER directly pops Needs Me (archives into digest for Captain review);
    //    L0 failure -> learn-progress creates policy -> subsequent non-L0 turn marked filtered -> DELETE policy restores clean state
    const digestBeforeProse = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-v2',
        headers: hub.adminHeaders,
      })
    ).json<CaptainBootstrapResponse>().digest.entries.length;
    const tradeoffTurn = adapter.completeTurn(
      lead1.id,
      '请拍板选择缓存实现方案：\n方案 A：引入本地 LRU 缓存\n方案 B：每次直接查询数据库',
      'tradeoff-1',
    );
    await hub.events.queueNative(pub1, { type: 'turn.completed', turnId: tradeoffTurn });
    await hub.events.publishNative();

    const bootAfterProse = await waitForCondition(async () => {
      const res = await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-v2',
        headers: hub.adminHeaders,
      });
      const body = res.json<CaptainBootstrapResponse>();
      return body.digest.entries.length > digestBeforeProse ? body : undefined;
    });
    assert.equal(
      bootAfterProse.decisions.length,
      0,
      'non-L0 tradeoff prose must NEVER bypass Captain directly into decisions',
    );

    const failForLearn = adapter.failTurn(lead1.id, '构建检查失败中断，需确认。', 'learn-fail-1', {
      kind: 'unknown',
      detail: 'check failed',
      retryable: true,
    });
    await hub.events.queueNative(pub1, { type: 'turn.failed', turnId: failForLearn });
    await hub.events.publishNative();

    const bootWithFail = await waitForCondition(async () => {
      const res = await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-v2',
        headers: hub.adminHeaders,
      });
      const body = res.json<CaptainBootstrapResponse>();
      return body.decisions.length === 1 ? body : undefined;
    });
    const learnCard = bootWithFail.decisions[0]!;
    assert.equal(learnCard.sourceKind, 'failed');

    // Learn progress on this matter -> creates policy & moves item into digest_archive
    const learnRes = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${learnCard.id}/learn-progress`,
      headers: hub.adminHeaders,
      payload: { scope: 'matter', note: '网关重构的常规方案汇报归入航志' },
    });
    assert.equal(learnRes.statusCode, 200, learnRes.body);
    const learnBody = learnRes.json<{ ok: boolean; policy: CaptainTriagePolicy }>();
    assert.equal(learnBody.ok, true);
    assert.equal(learnBody.policy.action, 'digest');
    assert.equal(learnBody.policy.matterId, m1);

    // Verify GET /policies returns it and decisions is now empty
    const polListRes = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/policies?captainId=cap-v2',
      headers: hub.adminHeaders,
    });
    assert.equal(polListRes.statusCode, 200);
    assert.equal(polListRes.json<{ policies: CaptainTriagePolicy[] }>().policies.length, 1);

    // Subsequent message from m1 is automatically tagged filtered by policy!
    const digestCountBefore = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-v2',
        headers: hub.adminHeaders,
      })
    ).json<CaptainBootstrapResponse>().digest.entries.length;

    const autoSuppressedTurn = adapter.completeTurn(
      lead1.id,
      '请确认是否继续调整超时参数？',
      'auto-suppressed-1',
    );
    await hub.events.queueNative(pub1, { type: 'turn.completed', turnId: autoSuppressedTurn });
    await hub.events.publishNative();

    const bootAfterLearned = await waitForCondition(async () => {
      const res = await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-v2',
        headers: hub.adminHeaders,
      });
      const body = res.json<CaptainBootstrapResponse>();
      return body.digest.entries.length > digestCountBefore ? body : undefined;
    });
    assert.equal(
      bootAfterLearned.decisions.length,
      0,
      'learned triage policy must auto-archive future similar turns without entering decisions',
    );
    assert.equal(bootAfterLearned.digest.entries[0]!.kind, 'filtered');

    // Delete policy -> new L0 failure from m1 surfaces cleanly and policies list is empty
    const delPolRes = await hub.app.inject({
      method: 'DELETE',
      url: `/api/plugins/captain/policies/${learnBody.policy.id}`,
      headers: hub.adminHeaders,
    });
    assert.equal(delPolRes.statusCode, 200, delPolRes.body);

    const afterDeleteTurn = adapter.failTurn(
      lead1.id,
      '生产索引迁移失败中断，需人工确认。',
      'after-policy-delete-1',
      { kind: 'unknown', detail: 'index migration aborted', retryable: false },
    );
    await hub.events.queueNative(pub1, { type: 'turn.failed', turnId: afterDeleteTurn });
    await hub.events.publishNative();

    const bootAfterDelete = await waitForCondition(async () => {
      const res = await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-v2',
        headers: hub.adminHeaders,
      });
      const body = res.json<CaptainBootstrapResponse>();
      return body.decisions.length === 1 ? body : undefined;
    });
    assert.equal(bootAfterDelete.decisions[0]!.severity, 'urgent');
    assert.equal(bootAfterDelete.policies.length, 0);
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain v2 L0/L1 triage, /bootstrap ETag 304, /decide, /learn-progress, /policies E2E (SQLite)', async () => {
  await runCaptainV2E2ESuite('sqlite');
});

test('Captain v2 L0/L1 triage, /bootstrap ETag 304, /decide, /learn-progress, /policies E2E (PGlite / PostgreSQL)', async () => {
  await runCaptainV2E2ESuite('postgres');
});

async function runCrossUserAclSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-v2-acl-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const leadA = adapter.addSession('用户A私密事项', dir);
  const leadB = adapter.addSession('用户B协作事项', dir);
  const sessionOwner = new Map<string, string>();
  let revokeB = false;

  // Provision valid per-user Captains cleanly in storage BEFORE starting the Hub
  // (non-admin users are denied hub-local session creation without leaving zombie DB rows).
  const seedStore: CaptainStore = pglite
    ? new PostgresCaptainStore(createPgliteContext(pglite))
    : new SqliteCaptainStore(dir);
  await seedStore.init?.();
  const wsId = hostname();
  await seedStore.createCaptain({
    workspaceId: wsId,
    ownerId: 'user-a',
    id: 'cap-user-a',
    name: '船长A',
    agent: 'codex',
    cwd: dir,
    sessionId: 'codex.seeded-cap-user-a',
  });
  await seedStore.saveSubject('cap-user-a', { id: 'user-a', role: 'user' });
  await seedStore.createCaptain({
    workspaceId: wsId,
    ownerId: 'user-b',
    id: 'cap-user-b',
    name: '船长B',
    agent: 'codex',
    cwd: dir,
    sessionId: 'codex.seeded-cap-user-b',
  });
  await seedStore.saveSubject('cap-user-b', { id: 'user-b', role: 'user' });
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

    const catalogRes = await hub.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: hub.adminHeaders,
    });
    const catalog = catalogRes.json<{ sessions: Array<{ id: string; nativeId: string }> }>()
      .sessions;
    const pubA = catalog.find((s) => s.nativeId === leadA.id)!.id;
    const pubB = catalog.find((s) => s.nativeId === leadB.id)!.id;
    sessionOwner.set(pubA, 'user-a');
    sessionOwner.set(pubB, 'user-b');

    await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: headersA,
      payload: { title: 'A机密研发', summary: '仅A可见', coordinatorSessionId: pubA },
    });
    await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: headersB,
      payload: { title: 'B协作项目', summary: '仅B可见', coordinatorSessionId: pubB },
    });

    // Non-admin user cannot spawn hub-local Captain session and must leave ZERO zombie rows.
    const deniedStart = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: headersA,
      payload: {
        id: 'cap-user-a-denied',
        name: '被拒船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(deniedStart.statusCode, 403);
    const listAfterDenied = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/captains',
      headers: headersA,
    });
    assert.deepEqual(
      (listAfterDenied.json() as { captains: Array<{ id: string }> }).captains.map((c) => c.id),
      ['cap-user-a'],
    );

    // User A gets 1 routine digest + 1 open decision
    const tA1 = adapter.completeTurn(leadA.id, 'A秘密模块单测已完成并通过。', 'a-digest-1');
    await hub.events.queueNative(pubA, { type: 'turn.completed', turnId: tA1 });
    await hub.events.publishNative();

    const tA2 = adapter.failTurn(leadA.id, 'A核心发布脚本失败中断，请确认。', 'a-dec-1', {
      kind: 'unknown',
      detail: 'tenant A release failed',
      retryable: true,
    });
    await hub.events.queueNative(pubA, { type: 'turn.failed', turnId: tA2 });
    await hub.events.publishNative();

    const bootA = await waitForCondition(async () => {
      const res = await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap',
        headers: headersA,
      });
      const body = res.json<CaptainBootstrapResponse>();
      return body.decisions.length === 1 && body.digest.entries.length === 1 ? body : undefined;
    });
    const itemA = bootA.decisions[0]!;

    // User B tries to read User A's captain bootstrap -> 404
    const crossBoot = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/bootstrap?captainId=cap-user-a',
      headers: headersB,
    });
    assert.equal(crossBoot.statusCode, 404);

    // User B's own bootstrap sees ZERO of User A's data
    const bootB = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap',
        headers: headersB,
      })
    ).json<CaptainBootstrapResponse>();
    assert.equal(bootB.decisions.length, 0);
    assert.equal(bootB.digest.entries.length, 0);
    assert.equal(bootB.policies.length, 0);

    // User B cannot decide or learn-progress on User A's item
    const crossDecide = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${itemA.id}/decide`,
      headers: headersB,
      payload: { replyText: '越权回复' },
    });
    assert.equal(crossDecide.statusCode, 404);
    assert.equal(adapter.sentFor(leadA.id).length, 0);

    const crossLearn = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${itemA.id}/learn-progress`,
      headers: headersB,
      payload: { scope: 'matter' },
    });
    assert.equal(crossLearn.statusCode, 404);

    // User A creates a triage policy via learn-progress -> User B cannot see or delete it
    const learnA = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${itemA.id}/learn-progress`,
      headers: headersA,
      payload: { scope: 'matter' },
    });
    assert.equal(learnA.statusCode, 200);
    const policyAId = learnA.json<{ policy: CaptainTriagePolicy }>().policy.id;

    const polB = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/policies',
      headers: headersB,
    });
    assert.equal(polB.json<{ policies: unknown[] }>().policies.length, 0);

    const crossDelPol = await hub.app.inject({
      method: 'DELETE',
      url: `/api/plugins/captain/policies/${policyAId}`,
      headers: headersB,
    });
    assert.equal(crossDelPol.statusCode, 404);

    // User B collects own L0 failure item, then loses ACL -> bootstrap & decide fail closed
    const tB1 = adapter.failTurn(leadB.id, 'B 协作发布执行失败中断，请确认。', 'b-dec-1', {
      kind: 'unknown',
      detail: 'tenant B failure',
      retryable: true,
    });
    await hub.events.queueNative(pubB, { type: 'turn.failed', turnId: tB1 });
    await hub.events.publishNative();

    const bootBWithItem = await waitForCondition(async () => {
      const res = await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap',
        headers: headersB,
      });
      const body = res.json<CaptainBootstrapResponse>();
      return body.decisions.length === 1 ? body : undefined;
    });
    const itemB = bootBWithItem.decisions[0]!;

    revokeB = true;
    const bootBAfterRevoke = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap',
        headers: headersB,
      })
    ).json<CaptainBootstrapResponse>();
    assert.equal(bootBAfterRevoke.decisions.length, 0);

    const decideRevoked = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${itemB.id}/decide`,
      headers: headersB,
      payload: { replyText: '失权后尝试回复' },
    });
    assert.equal(decideRevoked.statusCode, 403);
    assert.equal(adapter.sentFor(leadB.id).length, 0);
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain v2 strict cross-user & live-revocation Owner ACL (SQLite)', async () => {
  await runCrossUserAclSuite('sqlite');
});

test('Captain v2 strict cross-user & live-revocation Owner ACL (PGlite / PostgreSQL)', async () => {
  await runCrossUserAclSuite('postgres');
});
