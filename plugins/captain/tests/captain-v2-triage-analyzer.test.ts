import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import type { PierEvent } from '../../../packages/core/src/index.ts';
import { extractAssistantTextForTurn } from '../src/collector-host-reads.ts';
import {
  PostgresCaptainStore,
  SqliteCaptainStore,
  classifyUpstreamTurn,
  extractFirstCleanLine,
  isActionableOpenDecision,
  normalizeQuestionFingerprint,
  runCaptainTriagePipeline,
  stripPoliteClosingQuestions,
  type CaptainStore,
} from '../src/index.ts';
import { createPgliteContext } from './helpers.ts';

function makeTurnEvent(overrides: Partial<PierEvent> = {}): PierEvent {
  return {
    cursor: 100,
    source: 'snapshot',
    sessionId: 'agy.dev.lead-1',
    agent: 'agy',
    type: 'turn.completed',
    observedAt: '2027-01-01T01:24:00.000Z',
    ...overrides,
  };
}

function runL1(
  assistantText: string,
  extra?: Partial<Parameters<typeof runCaptainTriagePipeline>[0]>,
) {
  return runCaptainTriagePipeline({
    event: makeTurnEvent(),
    captainId: 'cap-1',
    matterId: 'matter-child',
    matterTitle: 'Platform Daily',
    sessionId: 'agy.dev.lead-1',
    assistantText,
    policies: [],
    ...extra,
  });
}

test('live production golden samples: zero regex-guessed direct popups; all non-L0 prose routes to digest for Captain semantic review', () => {
  const samples = [
    // Sample 1: d6dece03 — execution receipt mentioning single "方案 A" + colon header
    [
      '已立即落实全部 3 项安排：',
      '1. 派发任务进行中。',
      '2. **Track B #2（热点拆表 Prod TCC 方案 A）18:02 CST 一次性 Pier Cron 已挂载**：',
      '3. 已获 Approve 正在推进。待回调后简报确认。',
    ].join('\n'),
    // Sample 2: 0f01385f — confirmation acknowledgment echoing "方案 A"
    '收到确认，继续按当前方案推进：Track B #2 方案 A 已挂定时，回调后即刻核销并简报。',
    // Sample 3: a75a9d62 — child unilateral handoff to parent coordinator
    '核查结果已完成：已确认命中管控窗口并单向汇报父主控（推荐方案 A）。',
    // Sample 4: future-plan sign-off receipt that previously caused regex false positive
    '收到，正在推进中，待完工后再请你拍板发版。',
    // Sample 5: 0e975036 — multi-option prose (A vs B) MUST NOT bypass Captain via regex
    [
      '主控汇报核查结果：',
      '- 请你拍板选哪条路：',
      '- **方案 A（推荐）**：今晚自动灰度；',
      '- **方案 B**：提前执行切换。',
      '选 **方案 A** 还是 **方案 B**？',
    ].join('\n'),
    // Sample 6: explicit confirmation question prose MUST NOT bypass Captain via regex
    '综合两边进展：是否开启 Phase 1 本人单人狗粮白名单？（推荐开启）',
    // Sample 7: English high-risk prose MUST NOT bypass Captain via regex
    'All staging checks passed. Please confirm production release? Let me know.',
    // Sample 8: MR review bang syntax prose MUST NOT bypass Captain via regex
    'MR **[!2048](https://example.org/org/repo/merge_requests/2048)** (`main@deadbeef`) 复审 **`PASS`**，请确认是否合并？',
    // Sample 9: fenced code block with option/confirmation text
    '已完成单测补充：\n```ts\nconst p = "请拍板：方案 A / 方案 B";\n```\n所有测试通过。',
  ];

  for (const sample of samples) {
    const res = runL1(sample);
    assert.equal(
      res.verdict,
      'digest',
      `non-L0 prose must NEVER directly trigger decision card via regex: ${sample.slice(0, 60)}`,
    );
    const ruleRes = classifyUpstreamTurn({ eventType: 'turn.completed', text: sample });
    assert.equal(ruleRes.verdict, 'digest');
    assert.equal(ruleRes.shouldSurface, false);
  }
});

test('triage pipeline SSOT: only L0 physical blockers & explicit whitelist policies enter decision; text helpers strip markdown/polite closings', () => {
  // 1. Clean text helpers
  assert.equal(
    stripPoliteClosingQuestions('全部回归通过。还有什么需要我帮忙的吗？'),
    '全部回归通过。',
  );
  assert.equal(
    extractFirstCleanLine('```ts\nconst ignored = true;\n```\n**MR !2048** 复审 `PASS`，待确认。'),
    'MR !2048 复审 PASS，待确认。',
  );
  assert.equal(
    normalizeQuestionFingerprint('是否开启白名单？（推荐开启）'),
    normalizeQuestionFingerprint('是否开启白名单？'),
  );

  // 2. All 4 deterministic L0 physical blockers ALWAYS enter `decision` directly
  const l0Approval = runCaptainTriagePipeline({
    event: makeTurnEvent({ type: 'approval.requested', activity: { state: 'waiting-approval' } }),
    captainId: 'cap-1',
    matterId: 'm-1',
    matterTitle: 'Platform Daily',
    sessionId: 'agy.dev.lead-1',
    assistantText: '收到确认，目前正常：',
    policies: [],
  });
  assert.equal(l0Approval.verdict, 'decision');
  assert.equal(l0Approval.sourceKind, 'approval');
  assert.equal(l0Approval.triageReason, 'l0_waiting_approval');

  const l0Input = runCaptainTriagePipeline({
    event: makeTurnEvent({ type: 'session.activity', activity: { state: 'waiting-input' } }),
    captainId: 'cap-1',
    matterId: 'm-1',
    matterTitle: 'Platform Daily',
    sessionId: 'agy.dev.lead-1',
    assistantText: '',
    policies: [],
  });
  assert.equal(l0Input.verdict, 'decision');
  assert.equal(l0Input.sourceKind, 'input');
  assert.equal(l0Input.triageReason, 'l0_waiting_input');

  const l0Escalation = runCaptainTriagePipeline({
    event: makeTurnEvent({ type: 'plugin.matters.delegation.escalated' }),
    captainId: 'cap-1',
    matterId: 'm-1',
    matterTitle: 'Platform Daily',
    sessionId: 'agy.dev.lead-1',
    assistantText: '显式上报：请拍板发布窗口。',
    policies: [],
  });
  assert.equal(l0Escalation.verdict, 'decision');
  assert.equal(l0Escalation.sourceKind, 'escalation');
  assert.equal(l0Escalation.triageReason, 'l0_matter_escalated');

  const l0Failed = runCaptainTriagePipeline({
    event: makeTurnEvent({ type: 'turn.failed' }),
    captainId: 'cap-1',
    matterId: 'm-1',
    matterTitle: 'Platform Daily',
    sessionId: 'agy.dev.lead-1',
    assistantText: '请确认：',
    policies: [],
  });
  assert.equal(l0Failed.verdict, 'decision');
  assert.equal(l0Failed.sourceKind, 'failed');
  assert.equal(l0Failed.triageReason, 'l0_turn_failed');

  // 3. Explicit user whitelist policy (`action: 'decision'`) still surfaces cleanly
  const whitelisted = runL1('自定义白名单关键字命中：发布窗口变更通知', {
    policies: [
      {
        id: 'pol-allow-1',
        ownerSubject: 'admin',
        captainId: 'cap-1',
        patternKind: 'keyword',
        patternValue: '发布窗口变更',
        action: 'decision',
        createdAt: '2027-01-01T00:00:00.000Z',
      },
    ],
  });
  assert.equal(whitelisted.verdict, 'decision');
  assert.equal(whitelisted.sourceKind, 'triage');
  assert.equal(whitelisted.triageReason, 'policy:pol-allow-1');
});

async function runV4StoreSymmetryChecks(store: CaptainStore, label: string): Promise<void> {
  const capId = 'cap-v4';
  const ownerId = 'admin';
  const parentMatterId = 'matter-parent';
  const childMatterId = 'matter-child';
  const siblingMatterId = 'matter-sibling';
  const parentSession = 'agy-app.dev.parent-lead';
  const childSession = 'agy.dev.child-lead';
  const siblingSession = 'agy.dev.sibling-lead';

  // 1. Existing v3 row survives migration with original triage_reason intact
  const legacyV3 = await store.getInboxItem('v3-existing-item');
  assert.ok(legacyV3, `${label}: v3 row must survive migration`);
  assert.equal(legacyV3.triageReason, 'option_tradeoff');
  assert.equal(legacyV3.closeReason, undefined);

  // 2. resolveInboxExternally writes close_reason WITHOUT overwriting original triage_reason
  //    (verified for both new `closeReason` and legacy `triageReason` alias)
  const resolvedLegacyAlias = await store.resolveInboxExternally(
    legacyV3.id,
    legacyV3.captainId,
    legacyV3.version,
    {
      state: 'resolved_externally',
      triageReason: 'auto_close:user_replied_in_origin',
    },
  );
  assert.ok(resolvedLegacyAlias, `${label}: resolveInboxExternally should succeed`);
  assert.equal(resolvedLegacyAlias.state, 'resolved_externally');
  assert.equal(
    resolvedLegacyAlias.triageReason,
    'option_tradeoff',
    `${label}: original triageReason MUST NOT be overwritten`,
  );
  assert.equal(resolvedLegacyAlias.closeReason, 'auto_close:user_replied_in_origin');

  // 3. Create L1 + L0 items on child session and sibling session
  const { item: childL1 } = await store.createInboxItem({
    id: 'child-l1-item',
    captainId: capId,
    ownerId,
    matterId: childMatterId,
    matterTitle: 'Platform Daily',
    sessionId: childSession,
    sourceTurnId: 'turn-child-1',
    bucket: 'action_needed',
    priority: 'high',
    severity: 'decision',
    sourceKind: 'triage',
    question: '选方案 A 还是方案 B？',
    triageReason: 'option_tradeoff',
    verdict: 'decision',
    summary: '子事项 L1 决策',
  });

  const { item: childL0Approval } = await store.createInboxItem({
    id: 'child-l0-approval',
    captainId: capId,
    ownerId,
    matterId: childMatterId,
    matterTitle: 'Platform Daily',
    sessionId: childSession,
    sourceTurnId: 'approval:appr-child-1',
    bucket: 'action_needed',
    priority: 'urgent',
    severity: 'urgent',
    sourceKind: 'approval',
    question: '是否批准执行脚本？',
    triageReason: 'l0_waiting_approval',
    verdict: 'decision',
    summary: '审批请求',
  });

  const { item: childClaimed } = await store.createInboxItem({
    id: 'child-claimed-l1',
    captainId: capId,
    ownerId,
    matterId: childMatterId,
    matterTitle: 'Platform Daily',
    sessionId: childSession,
    sourceTurnId: 'turn-child-claimed',
    bucket: 'action_needed',
    priority: 'high',
    severity: 'decision',
    sourceKind: 'triage',
    question: '请确认是否发布？',
    triageReason: 'explicit_confirmation',
    verdict: 'decision',
    summary: '已在途回复的条目',
  });
  const claimedChild = await store.claimInboxReply(
    childClaimed.id,
    capId,
    childClaimed.version,
    'req-inflight-child',
  );
  assert.ok(claimedChild);

  const { item: siblingL1 } = await store.createInboxItem({
    id: 'sibling-l1-item',
    captainId: capId,
    ownerId,
    matterId: siblingMatterId,
    matterTitle: 'Gateway',
    sessionId: siblingSession,
    sourceTurnId: 'turn-sib-1',
    bucket: 'action_needed',
    priority: 'high',
    severity: 'decision',
    sourceKind: 'triage',
    question: '兄弟事项独立问题？',
    triageReason: 'explicit_confirmation',
    verdict: 'decision',
    summary: '兄弟事项独立决策',
  });

  // 4. Create parent decision card recording peerSourceSessionId = childSession
  const { item: parentCard } = await store.createInboxItem({
    id: 'parent-card-1',
    captainId: capId,
    ownerId,
    matterId: parentMatterId,
    matterTitle: 'Platform × Gateway',
    sessionId: parentSession,
    sourceTurnId: 'turn-parent-1',
    bucket: 'action_needed',
    priority: 'high',
    severity: 'decision',
    sourceKind: 'triage',
    question: '选方案 A 还是方案 B？',
    triageReason: 'option_tradeoff',
    verdict: 'decision',
    summary: '父事项汇总决策',
    peerSourceSessionId: childSession,
  });
  assert.equal(parentCard.peerSourceSessionId, childSession);

  // 5. findRecentParentDecisionByPeerSource (out-of-order parent -> child protection)
  const sinceWindow = new Date(Date.now() - 10 * 60_000).toISOString();
  const futureWindow = new Date(Date.now() + 60_000).toISOString();
  const foundParent = await store.findRecentParentDecisionByPeerSource({
    captainId: capId,
    peerSourceSessionId: childSession,
    parentMatterIds: [parentMatterId],
    sinceIso: sinceWindow,
  });
  assert.equal(foundParent?.id, parentCard.id, `${label}: must find recent parent card`);
  assert.equal(
    await store.findRecentParentDecisionByPeerSource({
      captainId: capId,
      peerSourceSessionId: childSession,
      parentMatterIds: [],
      sinceIso: sinceWindow,
    }),
    undefined,
    `${label}: empty parentMatterIds must fail closed`,
  );
  assert.equal(
    await store.findRecentParentDecisionByPeerSource({
      captainId: capId,
      peerSourceSessionId: childSession,
      parentMatterIds: [parentMatterId],
      sinceIso: futureWindow,
    }),
    undefined,
    `${label}: out-of-window query must return undefined`,
  );

  // 6. supersedeOpenL1InboxBySessions (forward child -> parent consolidation)
  const superseded = await store.supersedeOpenL1InboxBySessions({
    captainId: capId,
    sessionIds: [childSession],
    sinceIso: sinceWindow,
    supersededByItemId: parentCard.id,
    closeReason: 'auto_close:consolidated_into_parent',
  });
  assert.deepEqual(
    superseded.map((i) => i.id),
    [childL1.id],
    `${label}: must supersede ONLY unclaimed open L1 triage card of targeted childSession`,
  );
  assert.equal(superseded[0]!.state, 'superseded');
  assert.equal(superseded[0]!.supersededByItemId, parentCard.id);
  assert.equal(superseded[0]!.closeReason, 'auto_close:consolidated_into_parent');
  assert.equal(
    superseded[0]!.triageReason,
    'option_tradeoff',
    `${label}: supersede must preserve original triageReason`,
  );

  // Idempotent second call supersedes 0 rows
  const supersededAgain = await store.supersedeOpenL1InboxBySessions({
    captainId: capId,
    sessionIds: [childSession],
    sinceIso: sinceWindow,
    supersededByItemId: parentCard.id,
    closeReason: 'auto_close:consolidated_into_parent',
  });
  assert.equal(supersededAgain.length, 0, `${label}: second supersede must be idempotent`);

  // Verify L0 approval, claimed child item, and sibling L1 were untouched!
  assert.equal((await store.getInboxItem(childL0Approval.id))?.state, 'open');
  assert.equal((await store.getInboxItem(childClaimed.id))?.state, 'open');
  assert.equal((await store.getInboxItem(siblingL1.id))?.state, 'open');

  // 7. Reply echo lookup by replyRequestId (with & without sessionId filter)
  const foundEcho = await store.findInboxByReplyRequestId(
    capId,
    'req-inflight-child',
    childSession,
  );
  assert.equal(foundEcho?.id, childClaimed.id);
  assert.equal(
    await store.findInboxByReplyRequestId(capId, 'req-inflight-child', siblingSession),
    undefined,
  );
  assert.equal(
    (await store.findInboxByReplyRequestId(capId, 'req-inflight-child'))?.id,
    childClaimed.id,
  );

  // 8. 'delegated' state lifecycle + closeReason + reopen + listInboxItems(states/peerSourceSessionId)
  const delegated = await store.updateInboxState(parentCard.id, capId, parentCard.version, {
    state: 'delegated',
    replyRequestId: 'req-delegate-1',
  });
  assert.ok(delegated);
  assert.equal(delegated.state, 'delegated');
  assert.equal(isActionableOpenDecision(delegated), false);
  assert.equal(delegated.triageReason, 'option_tradeoff');

  // Delegated parent still counts as active parent decision for out-of-order suppression
  assert.equal(
    (
      await store.findRecentParentDecisionByPeerSource({
        captainId: capId,
        peerSourceSessionId: childSession,
        parentMatterIds: [parentMatterId],
        sinceIso: sinceWindow,
      })
    )?.id,
    parentCard.id,
  );

  const openOrDelegated = await store.listInboxItems({
    captainId: capId,
    states: ['open', 'delegated'],
  });
  assert.ok(openOrDelegated.some((i) => i.id === parentCard.id));
  assert.ok(openOrDelegated.some((i) => i.id === siblingL1.id));
  assert.equal(
    openOrDelegated.some((i) => i.id === childL1.id),
    false,
  );
  assert.deepEqual(await store.listInboxItems({ captainId: capId, states: [] }), []);
  assert.deepEqual(
    (await store.listInboxItems({ captainId: capId, peerSourceSessionId: childSession })).map(
      (i) => i.id,
    ),
    [parentCard.id],
  );

  // Reopen delegated card with clarified question, then dismiss with closeReason (preserving triageReason!)
  const reopened = await store.updateInboxState(delegated.id, capId, delegated.version, {
    state: 'open',
    replyRequestId: null,
    closeReason: null,
    question: '澄清后的问题：选方案 A 还是方案 B？',
  });
  assert.ok(reopened);
  assert.equal(reopened.state, 'open');
  assert.equal(reopened.replyRequestId, undefined);
  assert.equal(reopened.question, '澄清后的问题：选方案 A 还是方案 B？');
  assert.equal(reopened.triageReason, 'option_tradeoff');

  const dismissed = await store.updateInboxState(reopened.id, capId, reopened.version, {
    state: 'dismissed',
    closeReason: 'captain_dismiss:false_positive_verified',
  });
  assert.ok(dismissed);
  assert.equal(dismissed.state, 'dismissed');
  assert.equal(dismissed.closeReason, 'captain_dismiss:false_positive_verified');
  assert.equal(dismissed.triageReason, 'option_tradeoff');
}

test('SQLite + PGlite/PostgreSQL v3 -> v4 migration, partial indexes, close_reason preservation, and lineage store methods are 100% symmetric', async () => {
  // --- 1. SQLite: seed v3 schema (without v4 columns) -> auto-migrate to v4 ---
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-v4-mig-'));
  const sqlitePath = join(dir, 'plugins', 'captain', 'captain.sqlite');
  mkdirSync(join(dir, 'plugins', 'captain'), { recursive: true });
  const rawDb = new DatabaseSync(sqlitePath);
  rawDb.exec(`
    CREATE TABLE captain_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO captain_meta (key, value) VALUES ('revision', '10');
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
      session_title TEXT,
      severity TEXT,
      source_kind TEXT,
      question TEXT,
      why_needs_user TEXT,
      evidence_json TEXT,
      options_json TEXT,
      triage_reason TEXT,
      verdict TEXT,
      UNIQUE (captain_id, session_id, source_turn_id)
    );
    INSERT INTO captain_inbox (
      id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
      event_cursor, bucket, priority, summary, detail_ref, state, snooze_until,
      reply_request_id, version, created_at, updated_at,
      severity, source_kind, question, triage_reason, verdict
    ) VALUES (
      'v3-existing-item', 'cap-v4', 'admin', 'm-v3', '旧 v3 事项', 'agy.dev.v3', 'turn-v3',
      1, 'action_needed', 'high', '请拍板选方案 A 还是方案 B？', NULL, 'open', NULL,
      NULL, 1, '2026-12-31T10:00:00.000Z', '2026-12-31T10:00:00.000Z',
      'decision', 'triage', '请拍板选方案 A 还是方案 B？', 'option_tradeoff', 'decision'
    );
  `);
  rawDb.close();

  const sqliteStore = new SqliteCaptainStore(dir);
  try {
    // Verify SQLite v4 columns & partial indexes exist
    const inspectDb = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const cols = new Set(
        (
          inspectDb.prepare('PRAGMA table_info(captain_inbox)').all() as Array<{ name: string }>
        ).map((c) => c.name),
      );
      assert.ok(cols.has('peer_source_session_id'));
      assert.ok(cols.has('superseded_by_item_id'));
      assert.ok(cols.has('close_reason'));
      const indexes = new Set(
        (
          inspectDb
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'captain_inbox'",
            )
            .all() as Array<{ name: string }>
        ).map((r) => r.name),
      );
      assert.ok(indexes.has('idx_captain_inbox_reply_request'));
      assert.ok(indexes.has('idx_captain_inbox_peer_source'));
      assert.ok(indexes.has('idx_captain_inbox_captain_session_state'));
    } finally {
      inspectDb.close();
    }

    await runV4StoreSymmetryChecks(sqliteStore, 'sqlite');
  } finally {
    sqliteStore.close();
    await rm(dir, { recursive: true, force: true });
  }

  // --- 2. PGlite / PostgreSQL: seed v3 schema -> auto-migrate to v4 ---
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
    INSERT INTO public.pier_plugin_migrations (plugin_id, version, name) VALUES
      ('captain', 1, '001_captain_initial'),
      ('captain', 2, '002_captain_v2_triage_and_digest'),
      ('captain', 3, '003_captain_v2_inbox_session_state_idx');
    CREATE TABLE public.pier_captain_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO public.pier_captain_meta (key, value) VALUES ('revision', '10');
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
    CREATE TABLE public.pier_captain_digest_archive (
      id TEXT PRIMARY KEY,
      captain_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      matter_id TEXT,
      matter_title TEXT,
      session_id TEXT,
      source_turn_id TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      kind TEXT NOT NULL,
      needs_look BOOLEAN NOT NULL DEFAULT FALSE,
      seen BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TEXT NOT NULL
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
      session_title TEXT,
      severity TEXT,
      source_kind TEXT,
      question TEXT,
      why_needs_user TEXT,
      evidence_json TEXT,
      options_json TEXT,
      triage_reason TEXT,
      verdict TEXT,
      UNIQUE (captain_id, session_id, source_turn_id)
    );
    INSERT INTO public.pier_captain_inbox (
      id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
      event_cursor, bucket, priority, summary, detail_ref, state, snooze_until,
      reply_request_id, version, created_at, updated_at,
      severity, source_kind, question, triage_reason, verdict
    ) VALUES (
      'v3-existing-item', 'cap-v4', 'admin', 'm-v3', '旧 v3 事项', 'agy.dev.v3', 'turn-v3',
      1, 'action_needed', 'high', '请拍板选方案 A 还是方案 B？', NULL, 'open', NULL,
      NULL, 1, '2026-12-31T10:00:00.000Z', '2026-12-31T10:00:00.000Z',
      'decision', 'triage', '请拍板选方案 A 还是方案 B？', 'option_tradeoff', 'decision'
    );
  `);

  const pgStore = new PostgresCaptainStore(pgCtx);
  await pgStore.init();
  try {
    // Verify PG migration version 4 & partial indexes exist
    const migRes = await pglite.query<{ version: number }>(
      `SELECT version FROM public.pier_plugin_migrations WHERE plugin_id = 'captain' AND version = 4`,
    );
    assert.equal(migRes.rows.length, 1);

    const idxRes = await pglite.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'pier_captain_inbox'`,
    );
    const pgIndexes = new Set(idxRes.rows.map((r) => r.indexname));
    assert.ok(pgIndexes.has('idx_pier_captain_inbox_reply_request'));
    assert.ok(pgIndexes.has('idx_pier_captain_inbox_peer_source'));
    assert.ok(pgIndexes.has('idx_pier_captain_inbox_captain_session_state'));

    await runV4StoreSymmetryChecks(pgStore, 'postgres');
  } finally {
    pgStore.close();
    await pglite.close();
  }
});

test('extractAssistantTextForTurn excludes reasoning/presentation/commentary/provisional and inline think tags without cross-turn fallback on strict failure turns', () => {
  const reasoningDraft =
    'Initial observation suggests a timeout or interruption occurred immediately following the previous delegation action.';
  const messages = [
    {
      id: 'turn-2120/step-2120',
      role: 'user',
      turnId: 'turn-2120',
      text: '完成日常巡检',
    },
    {
      id: 'turn-2120/step-2121',
      role: 'assistant',
      turnId: 'turn-2120',
      text: '上轮已完成巡检，是否需要继续？',
    },
    {
      id: 'turn-2131/step-2131',
      role: 'user',
      turnId: 'turn-2131',
      text: '重试并排查根因',
    },
    {
      id: 'turn-2131/step-2132/reasoning',
      role: 'assistant',
      turnId: 'turn-2131',
      text: reasoningDraft,
      presentation: { kind: 'reasoning' as const },
    },
    {
      id: 'turn-2131/step-2132-commentary',
      role: 'assistant',
      turnId: 'turn-2131',
      text: 'Checking active delegations before continuing...',
      phase: 'commentary',
    },
    {
      id: 'turn-2131/step-2132-provisional',
      role: 'assistant',
      turnId: 'turn-2131',
      text: 'Draft streaming partial text',
      provisional: true,
    },
  ];

  // Strict failure-turn read MUST return empty string (zero reasoning leak, zero stale-turn leak)
  assert.equal(extractAssistantTextForTurn(messages, 'turn-2131', { strictTurn: true }), '');
  // Even without turnId, strictTurn stops at the latest user boundary and skips reasoning
  assert.equal(extractAssistantTextForTurn(messages, undefined, { strictTurn: true }), '');

  // Legacy message without `presentation` but `/reasoning` id suffix is also filtered out
  assert.equal(
    extractAssistantTextForTurn(
      [
        {
          id: 'turn-9/step-2/reasoning',
          role: 'assistant',
          turnId: 'turn-9',
          text: reasoningDraft,
        },
      ],
      'turn-9',
    ),
    '',
  );

  // Inline `<think>...</think>` tags inside visible text are stripped cleanly
  assert.equal(
    extractAssistantTextForTurn(
      [
        {
          id: 'turn-10/step-2',
          role: 'assistant',
          turnId: 'turn-10',
          text: '<think>Internal chain of thought</think>\n已完成灰度核验，请确认是否切流？',
        },
      ],
      'turn-10',
    ),
    '已完成灰度核验，请确认是否切流？',
  );
});

test('l0_turn_failed renders human-readable Chinese error reason & trigger task context without leaking reasoning drafts', () => {
  const reasoningDraft =
    'Target verification state confirms zero errors or broken paths, validating the previous interruption hypothesis.';
  const detail = {
    session: {
      id: 'agy.dev.service-alpha',
      agent: 'agy',
      nativeId: 'service-alpha',
      title: 'Service Alpha 主控',
      cwd: '/tmp/service-alpha',
      updatedAt: '2027-01-01T03:54:58.000Z',
      activity: { state: 'failed' as const },
    },
    access: { mode: 'reply' as const },
    acceptsImages: false,
    turns: [{ id: 'turn-2131', status: 'failed' as const }],
    messages: [
      {
        id: 'turn-2131/step-2130',
        role: 'user' as const,
        turnId: 'turn-2131',
        text: '<pier-peer-message replyMode="none">synthetic</pier-peer-message>',
      },
      {
        id: 'turn-2131/step-2131',
        role: 'user' as const,
        turnId: 'turn-2131',
        text: '请继续完成生产低峰切换与回执核对',
      },
      {
        id: 'turn-2131/step-2132/reasoning',
        role: 'assistant' as const,
        turnId: 'turn-2131',
        text: reasoningDraft,
        presentation: { kind: 'reasoning' as const },
      },
    ],
    lastFailure: {
      kind: 'unknown' as const,
      detail: 'Agent execution terminated due to error.',
      retryable: true,
    },
  };

  const assistantText = extractAssistantTextForTurn(detail.messages, 'turn-2131', {
    strictTurn: true,
  });
  assert.equal(assistantText, '');

  const out = runCaptainTriagePipeline({
    event: makeTurnEvent({
      type: 'turn.failed',
      turnId: 'turn-2131',
      lastFailure: detail.lastFailure,
    }),
    captainId: 'cap-1',
    matterId: 'm-alpha',
    matterTitle: 'Service Alpha',
    sessionId: 'agy.dev.service-alpha',
    assistantText,
    detail,
    policies: [],
  });

  assert.equal(out.verdict, 'decision');
  assert.equal(out.sourceKind, 'failed');
  assert.equal(out.triageReason, 'l0_turn_failed');
  assert.ok(out.question.includes('Service Alpha'));
  assert.ok(out.question.includes('Agent execution terminated due to error.'));
  assert.equal(out.question.includes('Initial observation'), false);
  assert.equal(out.question.includes('Target verification'), false);
  assert.equal(out.summary.includes('Target verification'), false);
  assert.ok(out.summary.includes('Agent execution terminated due to error.'));
  assert.ok(
    out.evidence.some((e) => e.includes('异常信息：Agent execution terminated due to error.')),
  );
  assert.ok(out.evidence.some((e) => e.includes('触发任务：请继续完成生产低峰切换与回执核对')));
  assert.equal(
    out.evidence.some((e) => e.includes('Target verification') || e.includes('<pier-peer-message')),
    false,
  );
});
