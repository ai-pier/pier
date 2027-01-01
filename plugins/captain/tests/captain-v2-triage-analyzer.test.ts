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
  analyzeTurnDiscourse,
  classifyUpstreamTurn,
  isActionableOpenDecision,
  normalizeQuestionFingerprint,
  runCaptainTriagePipeline,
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

test('live production golden samples (d6dece03, 0f01385f, a75a9d62, e876fab2, 7172e2bc, 0e975036, 697a7321, 95999d86)', () => {
  // Sample 1: d6dece03 — execution receipt mentioning single "方案 A" + colon header
  const sampleD6dece03 = [
    '已立即落实全部 3 项安排：',
    '1. 派发任务进行中。',
    '2. **Track B #2（热点拆表 Prod TCC 方案 A）18:02 CST 一次性 Pier Cron 已挂载**：',
    '   - 任务 ID：`9f3d9756`',
    '   - 执行时间：2027-01-01 18:02:00 CST',
    '3. 已获 Approve 正在推进。',
    '',
    '待 cd3f5f2b 与 e2120342 回调后即分别简报确认。',
  ].join('\n');
  const analysisD6 = analyzeTurnDiscourse(sampleD6dece03);
  assert.deepEqual(analysisD6.distinctOptionKeys, ['A']);
  assert.equal(analysisD6.speechAct.isAcknowledgmentOrReceipt, true);
  assert.equal(analysisD6.extractedQuestion, undefined);
  const resD6 = runL1(sampleD6dece03);
  assert.equal(resD6.verdict, 'digest');

  // Sample 2: 0f01385f — confirmation acknowledgment echoing "方案 A" + colon lead-in (echo-loop root cause)
  const sample0f01385f = [
    '收到确认，继续按当前方案推进，目前各项运行均正常：',
    '',
    '- Track A：执行中',
    '- **Track B #2 方案 A（9f3d9756）**：已挂 2027-01-01 18:02:00 CST 一次性定时',
    '',
    '两路在途回调后即刻核销并简报。',
  ].join('\n');
  const analysis0f = analyzeTurnDiscourse(sample0f01385f);
  assert.deepEqual(analysis0f.distinctOptionKeys, ['A']);
  assert.equal(analysis0f.speechAct.isAcknowledgmentOrReceipt, true);
  assert.equal(analysis0f.extractedQuestion, undefined);
  const res0f = runL1(sample0f01385f);
  assert.equal(res0f.verdict, 'digest');
  const res0fEcho = runL1(sample0f01385f, { isReplyEcho: true });
  assert.equal(res0fEcho.verdict, 'digest');
  assert.equal(res0fEcho.triageReason, 'echo_receipt_after_reply');

  // Sample 3: a75a9d62 — child unilateral handoff to parent coordinator mentioning "推荐方案 A" + indirect "核查是否"
  const sampleA75a9d62 = [
    '核查结果已完成：',
    '- 核查是否命中周五管控：已确认命中（18:00 CST 解封）。',
    '- 记忆与上报：已沉淀共享记忆 trackb2-rollout-gate-0101 并单向汇报父主控 9fc6aeb7（推荐方案 A：18:00:01 CST 自然解封后 0 审批自动接续两阶段灰度）。',
  ].join('\n');
  const analysisA7 = analyzeTurnDiscourse(sampleA75a9d62);
  assert.deepEqual(analysisA7.distinctOptionKeys, ['A']);
  assert.equal(analysisA7.speechAct.isUnilateralParentHandoff, true);
  assert.equal(analysisA7.speechAct.hasUserConfirmPrompt, false);
  assert.equal(analysisA7.extractedQuestion, undefined);
  assert.equal(runL1(sampleA75a9d62).verdict, 'digest');
  const resA7Child = runL1(sampleA75a9d62, { hasManagedParentLead: true });
  assert.equal(resA7Child.verdict, 'digest');
  assert.equal(resA7Child.triageReason, 'child_handoff_to_parent');

  // Samples 4 & 5: e876fab2 / 7172e2bc — declarative broadcast mentioning single "方案 A"
  const sampleE876fab2 =
    '进展同步：Track B #2 方案 A 定时已挂好，18:02 CST 自动执行，目前无需额外操作。';
  const sample7172e2bc =
    '已同步父事项：Track B #2 方案 A 定时已挂好，待今晚窗口解封后自动推进，无需回复。';
  assert.equal(runL1(sampleE876fab2).verdict, 'digest');
  assert.equal(runL1(sample7172e2bc).verdict, 'digest');

  // Sample 6: 0e975036 — genuine parent decision card with Markdown-bold options A/B + mid-line question
  const sample0e975036 = [
    'Platform Daily主控刚汇报了 Track B #2 的周五管控核查结果：',
    '- 请你拍板选哪条路：',
    '- **方案 A（推荐 · 0 审批不打扰人）**：让 Platform Lead挂一个今晚 18:02 CST 的一次性定时，周五窗口一解除（svc.core.infra 免审）就自动跑完 dual_write（观察 10–15 分钟验绿）→ split_primary → T+0/T+10min 金丝雀全量实证；',
    '- **方案 B（18:00 前提前切）**：需要审批人确认后提前执行切换。',
    '',
    '选 **方案 A**（18:02 自动无审批灰度）还是 **方案 B**？回复一声我就转给 Platform Lead。',
  ].join('\n');
  const res0e = runL1(sample0e975036, {
    matterId: 'matter-parent',
    matterTitle: 'Platform × Gateway',
  });
  assert.equal(res0e.verdict, 'decision');
  assert.equal(res0e.triageReason, 'option_tradeoff');
  assert.equal(res0e.question, '选 方案 A（18:02 自动无审批灰度）还是 方案 B？');
  assert.ok(!res0e.question.includes('**'), 'question must not contain raw Markdown bold');
  assert.equal(res0e.options.length, 2);
  assert.equal(res0e.options[0]!.id, 'option-a');
  assert.ok(res0e.options[0]!.label.includes('方案 A'));
  assert.equal(res0e.options[0]!.recommended, true);
  assert.equal(res0e.options[1]!.id, 'option-b');
  assert.ok(res0e.options[1]!.label.includes('方案 B'));
  assert.equal(res0e.options[1]!.recommended, undefined);

  // Bonus Sample 7: 697a7321 — single "方案 A" + explicit user confirmation question -> explicit_confirmation (NOT option_tradeoff)
  const sample697a7321 =
    '综合两边进展：\n所以 Track B #2 设 18:02 自动无审批跑（方案 A）+ Track 10 现在先开你的单人狗粮白名单，可以按这个来吗？';
  const res697 = runL1(sample697a7321);
  assert.equal(res697.verdict, 'decision');
  assert.equal(res697.triageReason, 'explicit_confirmation');
  assert.equal(
    res697.question,
    '所以 Track B #2 设 18:02 自动无审批跑（方案 A）+ Track 10 现在先开你的单人狗粮白名单，可以按这个来吗？',
  );

  // Bonus Sample 8: 95999d86 — question with trailing parenthetical recommendation hint
  const sample959 =
    'Track 10（Runtime Core）：是否开启 Phase 1 本人单人狗粮白名单（仅对自己生效）？（推荐开启）';
  const res959 = runL1(sample959);
  assert.equal(res959.verdict, 'decision');
  assert.equal(res959.triageReason, 'explicit_confirmation');
  assert.equal(res959.question, sample959);

  // Bonus Sample 9: ce81931a (10:57 live incident) — declarative release-dispatch receipt referencing chosen "方案 A" + "Prod"
  const sampleCe81931a = [
    '已全部放行下发：',
    '1. Platform Lead：正常推进既定巡检与收尾。',
    '2. Gateway 主控（325df75a）· 方案 A：立即趁此刻 Prod 低峰执行热点拆表并验证。',
    '3. 503 根修小 MR：等待 CI 通过后自动合入。',
    '两项收官后第一时间同步收据给你。',
  ].join('\n');
  const analyzedCe81 = analyzeTurnDiscourse(sampleCe81931a);
  assert.equal(analyzedCe81.options.length, 0);
  assert.equal(analyzedCe81.extractedQuestion, undefined);
  const resCe81 = runL1(sampleCe81931a, {
    matterId: 'matter-parent',
    matterTitle: 'Platform × Gateway',
  });
  assert.equal(resCe81.verdict, 'digest');
  assert.equal(resCe81.triageReason, 'completed_progress_digest');

  // Bonus Sample 10: 8ab7e4fc (10:57 live incident) — confirmation ack referencing scheduled "方案 A" cron
  const sample8ab7e4fc = [
    '收到确认，当前全部状态均已核实就位、平稳待命：',
    '- Task B #2 方案 A 定时任务已挂载就绪；',
    '- 其余各项巡检均正常，按计划静默执行。',
  ].join('\n');
  const res8ab7 = runL1(sample8ab7e4fc);
  assert.equal(res8ab7.verdict, 'digest');
  assert.equal(res8ab7.triageReason, 'routine_progress_digest');
});

test('triage analyzer edge cases: recommended option B, colon lead-ins, no_actionable_question_downgraded, indirect clauses, English high-risk, code fences, and L0 immunity', () => {
  // 1. Numbered Markdown options where Option B is explicitly marked recommended
  const recBText = [
    '请你拍板缓存策略：',
    '1. **方案 A**：保留旧逻辑',
    '2. **方案 B（推荐）**：切换到异步双写',
  ].join('\n');
  const recB = runL1(recBText);
  assert.equal(recB.verdict, 'decision');
  assert.equal(recB.triageReason, 'option_tradeoff');
  assert.equal(recB.options.length, 2);
  assert.equal(recB.options[0]!.recommended, undefined);
  assert.equal(recB.options[1]!.recommended, true);
  assert.ok(!recB.question.endsWith('：'), `question must strip dangling colon: ${recB.question}`);
  assert.ok(recB.question.includes('方案 A / 方案 B'));

  // 2. Colon lead-ins NEVER become question; bare imperative without substantive question downgrades cleanly
  for (const leadIn of [
    '目前正常：\n- 各项指标均绿\n- 无告警',
    '以下进展：\n- 模块 A 已合入\n- 模块 B 构建中',
    'Track B #2 已挂载：\n- 18:02 CST 执行',
  ]) {
    const analyzed = analyzeTurnDiscourse(leadIn);
    assert.equal(
      analyzed.extractedQuestion,
      undefined,
      `must not extract colon lead-in: ${leadIn}`,
    );
    assert.equal(runL1(leadIn).verdict, 'digest');
  }

  const bareImperativeOnly = '请确认：\n- Track A 正常运行\n- Track B 正常运行';
  const bareAnalyzed = analyzeTurnDiscourse(bareImperativeOnly);
  assert.equal(bareAnalyzed.speechAct.hasUserConfirmPrompt, true);
  assert.equal(bareAnalyzed.extractedQuestion, undefined);
  const bareOutcome = runL1(bareImperativeOnly);
  assert.equal(bareOutcome.verdict, 'digest');
  assert.equal(bareOutcome.triageReason, 'no_actionable_question_downgraded');

  // 3. Receipt mentioning two options without any choice prompt -> digest (never option_tradeoff)
  const receiptTwoOptions = [
    '已立即落实全部安排：',
    '- 方案 A：已挂载定时任务',
    '- 方案 B：已归档放弃',
    '无需回复。',
  ].join('\n');
  assert.equal(
    classifyUpstreamTurn({ eventType: 'turn.completed', text: receiptTwoOptions }).verdict,
    'digest',
  );
  assert.equal(runL1(receiptTwoOptions).verdict, 'digest');

  // 4. Chinese indirect declarative clauses vs real confirmation questions
  for (const indirect of [
    '已完成核查：核查是否命中周五管控，结论为已命中。',
    '排查是否还有遗留连接句柄，目前全部正常释放。',
    '确认已合入主干并验证是否生效，回归全部通过。',
  ]) {
    assert.equal(
      runL1(indirect).verdict,
      'digest',
      `indirect clause must stay digest: ${indirect}`,
    );
  }

  // 5. English completed high-risk broadcast vs genuine confirmation request
  for (const completedEn of [
    'Completed production release cleanly; all health checks are green.',
    'Production release completed and deployed to production with zero errors.',
    'Finished database migration and verified metrics.',
  ]) {
    assert.equal(
      runL1(completedEn).verdict,
      'digest',
      `completed broadcast must stay digest: ${completedEn}`,
    );
  }

  const enHighRisk = runL1(
    'All staging checks passed. Please confirm production release? Let me know.',
  );
  assert.equal(enHighRisk.verdict, 'decision');
  assert.equal(enHighRisk.triageReason, 'high_risk_confirmation');
  assert.equal(enHighRisk.severity, 'urgent');
  assert.equal(enHighRisk.question, 'Please confirm production release?');

  // 6. Fenced code block containing option/confirmation words must NOT cause false positive
  const codeBlockReport = [
    '已完成单测补充，示例用例如下：',
    '```ts',
    'const prompt = "请拍板：\\n方案 A：测试\\n方案 B：对照\\nPlease confirm production release?";',
    '```',
    '所有测试通过。',
  ].join('\n');
  assert.equal(runL1(codeBlockReport).verdict, 'digest');

  // 6b. GitLab MR bang syntax `!2048` must NOT be split as an exclamation sentence boundary
  const mrDecision = runL1(
    'MR **[!2048](https://example.org/org/repo/merge_requests/2048)** (`main@deadbeef`) 复审 **`PASS`**，请确认是否合并？',
  );
  assert.equal(mrDecision.verdict, 'decision');
  assert.ok(mrDecision.question.includes('!2048'));
  assert.ok(!mrDecision.question.includes('**') && !mrDecision.question.includes('https://'));

  // 7. Echo suppression breaks repeated question fingerprint, but allows a genuinely new question
  const fp = normalizeQuestionFingerprint('是否开启 Phase 1 单人狗粮白名单？（推荐开启）');
  const repeatedEcho = runL1('是否开启 Phase 1 单人狗粮白名单？', {
    isReplyEcho: true,
    repliedQuestionFingerprint: fp,
  });
  assert.equal(repeatedEcho.verdict, 'digest');
  assert.equal(repeatedEcho.triageReason, 'echo_receipt_after_reply');

  const newQuestionAfterReply = runL1('收到确认，已开始执行；另外请确认是否同步通知测试环境？', {
    isReplyEcho: true,
    repliedQuestionFingerprint: fp,
  });
  assert.equal(newQuestionAfterReply.verdict, 'decision');
  assert.equal(newQuestionAfterReply.triageReason, 'explicit_confirmation');

  // 8. L0 Hard Gates (approval / input / escalation / failed) are NEVER suppressed by L1 gates
  const l0Approval = runCaptainTriagePipeline({
    event: makeTurnEvent({ type: 'approval.requested', activity: { state: 'waiting-approval' } }),
    captainId: 'cap-1',
    matterId: 'm-1',
    matterTitle: 'Platform Daily',
    sessionId: 'agy.dev.lead-1',
    assistantText: '收到确认，目前正常：',
    policies: [],
    isReplyEcho: true,
    hasManagedParentLead: true,
  });
  assert.equal(l0Approval.verdict, 'decision');
  assert.equal(l0Approval.sourceKind, 'approval');

  const l0Failed = runCaptainTriagePipeline({
    event: makeTurnEvent({ type: 'turn.failed' }),
    captainId: 'cap-1',
    matterId: 'm-1',
    matterTitle: 'Platform Daily',
    sessionId: 'agy.dev.lead-1',
    assistantText: '请确认：',
    policies: [],
    isReplyEcho: true,
    hasManagedParentLead: true,
  });
  assert.equal(l0Failed.verdict, 'decision');
  assert.equal(l0Failed.sourceKind, 'failed');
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
