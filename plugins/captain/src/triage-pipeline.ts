import type { Detail, PierEvent } from '@ai-pier/core';
import {
  classifyDiscourseAnalysis,
  inferTurnCategory,
  inferTurnCategoryFromAnalysis,
  stripPoliteClosingQuestions,
  type CaptainTurnCategory,
} from './inbox-rules.ts';
import { cleanMarkdownPreservingLinks, cleanMarkdownText } from './markdown-text.ts';
import type {
  CaptainDecisionCard,
  CaptainDecisionOption,
  CaptainDecisionSeverity,
  CaptainDecisionSourceKind,
  CaptainDigestEntryKind,
  CaptainInboxBucket,
  CaptainInboxItem,
  CaptainInboxPriority,
  CaptainTriagePolicy,
} from './model.ts';
import { sanitizeProjectionText, sanitizeRichCardText } from './redaction.ts';
import { analyzeTurnDiscourse, type TurnDiscourseAnalysis } from './triage-analyzer.ts';

export interface TriagePipelineInput {
  event: PierEvent;
  captainId: string;
  matterId: string;
  matterTitle: string;
  sessionId: string;
  sessionTitle?: string;
  assistantText: string;
  detail?: Detail;
  policies: readonly CaptainTriagePolicy[];
  /** Optional lineage hint: this turn directly acknowledges a Captain reply (`operationId === replyRequestId`). */
  isReplyEcho?: boolean;
  /** Optional lineage hint: normalized question fingerprint of the inbox item that was just replied to. */
  repliedQuestionFingerprint?: string;
  /** Optional lineage hint: an ancestor matter has an active lead managed by the same captain. */
  hasManagedParentLead?: boolean;
}

export interface TriageDecisionOutcome {
  verdict: 'decision';
  bucket: CaptainInboxBucket;
  priority: CaptainInboxPriority;
  severity: CaptainDecisionSeverity;
  sourceKind: CaptainDecisionSourceKind;
  question: string;
  whyNeedsUser: string;
  evidence: string[];
  options: CaptainDecisionOption[];
  triageReason: string;
  summary: string;
}

export interface TriageDigestOutcome {
  verdict: 'digest' | 'ignore';
  title: string;
  summary: string;
  kind: CaptainDigestEntryKind;
  needsLook: boolean;
  triageReason: string;
  matchedPolicyId?: string;
}

export type TriagePipelineOutcome = TriageDecisionOutcome | TriageDigestOutcome;

export const MAX_PERSISTED_INBOX_SUMMARY_CHARS = 16_000;

const ESCALATION_EVENT_TYPES = new Set([
  'matter.escalated',
  'delegation.escalated',
  'plugin.matters.matter.escalated',
  'plugin.matters.delegation.escalated',
]);

export function isEscalationEventType(eventType: string): boolean {
  return ESCALATION_EVENT_TYPES.has(eventType);
}

interface L0Match {
  sourceKind: Exclude<CaptainDecisionSourceKind, 'triage' | 'captain'>;
  severity: CaptainDecisionSeverity;
  priority: CaptainInboxPriority;
  triageReason: string;
}

function l0Urgent(
  sourceKind: Exclude<CaptainDecisionSourceKind, 'triage' | 'captain'>,
  triageReason: string,
): L0Match {
  return { sourceKind, severity: 'urgent', priority: 'urgent', triageReason };
}

export function evaluateL0HardGate(event: PierEvent, detail?: Detail): L0Match | undefined {
  const activityState = event.activity?.state ?? detail?.session?.activity?.state;
  const unresolvedApprovals = detail?.approvals?.filter((a) => !a.outcome) ?? [];

  if (
    event.type === 'approval.requested' ||
    activityState === 'waiting-approval' ||
    unresolvedApprovals.length > 0
  ) {
    return l0Urgent('approval', 'l0_waiting_approval');
  }
  if (activityState === 'waiting-input' || (detail?.pendingQuestions?.length ?? 0) > 0) {
    return l0Urgent('input', 'l0_waiting_input');
  }
  if (isEscalationEventType(event.type)) {
    return l0Urgent('escalation', 'l0_matter_escalated');
  }
  if (event.type === 'turn.failed' || event.type === 'session.failed') {
    return l0Urgent('failed', 'l0_turn_failed');
  }
  return undefined;
}

function policyMatches(
  policy: CaptainTriagePolicy,
  ctx: {
    captainId: string;
    matterId: string;
    textLower: string;
    category: CaptainTurnCategory;
    sourceKind: CaptainDecisionSourceKind;
  },
): boolean {
  if (policy.captainId && policy.captainId !== ctx.captainId) return false;
  if (policy.matterId && policy.matterId !== ctx.matterId) return false;
  switch (policy.patternKind) {
    case 'matter':
      return policy.patternValue === ctx.matterId;
    case 'category':
      return policy.patternValue === ctx.category || policy.patternValue === 'all';
    case 'keyword': {
      const needle = policy.patternValue.trim().toLowerCase();
      return needle.length > 0 && ctx.textLower.includes(needle);
    }
    case 'source_kind':
      return policy.patternValue === ctx.sourceKind;
    default:
      return false;
  }
}

export function matchTriagePolicy(
  policies: readonly CaptainTriagePolicy[],
  ctx: {
    captainId: string;
    matterId: string;
    text: string;
    category: CaptainTurnCategory;
    sourceKind: CaptainDecisionSourceKind;
  },
): CaptainTriagePolicy | undefined {
  const textLower = ctx.text.toLowerCase();
  const matched = policies.filter((p) => policyMatches(p, { ...ctx, textLower }));
  if (!matched.length) return undefined;
  const rank = (p: CaptainTriagePolicy): number =>
    p.patternKind === 'matter' ? 3 : p.matterId ? 2 : 1;
  matched.sort((a, b) => rank(b) - rank(a) || b.createdAt.localeCompare(a.createdAt));
  return matched[0];
}

function extractL0Question(
  sourceKind: Exclude<CaptainDecisionSourceKind, 'triage' | 'captain'>,
  matterTitle: string,
  analysis: TurnDiscourseAnalysis,
  detail?: Detail,
  failureDetail?: string,
): string {
  if (sourceKind === 'approval') {
    const approval = detail?.approvals?.find((a) => !a.outcome) ?? detail?.approvals?.[0];
    const desc = approval?.title.trim() || approval?.description.trim() || '';
    const prompt = desc
      ? `是否批准「${matterTitle}」执行：${desc}`
      : `「${matterTitle}」正在等待你的审批确认。`;
    return sanitizeProjectionText(prompt, 180, '任务正在等待审批确认。');
  }
  if (sourceKind === 'input') {
    const qText = detail?.pendingQuestions?.[0]?.questions?.[0]?.title.trim() ?? '';
    if (qText)
      return sanitizeProjectionText(qText, 180, `「${matterTitle}」需要你的输入才能继续。`);
  }
  if (sourceKind === 'failed') {
    const shortFailure = sanitizeProjectionText(failureDetail, 90, '');
    const prompt = shortFailure
      ? `「${matterTitle}」执行异常中断（${shortFailure}），需要确认下一步处理方式。`
      : `「${matterTitle}」执行异常中断，需要确认下一步处理方式。`;
    return sanitizeProjectionText(prompt, 180, '任务执行异常中断，需要确认下一步处理方式。');
  }
  if (analysis.extractedQuestion) return analysis.extractedQuestion;
  return sanitizeProjectionText(
    `「${matterTitle}」已上报待拍板事项，请确认处理方向。`,
    180,
    '事项已上报，需要你的确认。',
  );
}

function buildWhyNeedsUser(
  sourceKind: CaptainDecisionSourceKind,
  category: CaptainTurnCategory,
): string {
  switch (sourceKind) {
    case 'approval':
      return '主控会话正在等待你的操作审批，审批前无法继续执行。';
    case 'input':
      return '主控会话已暂停并等待你的补充信息，回复后即可继续推进。';
    case 'escalation':
      return '该事项已显式上报至船长待拍板队列，需要你的最终裁决。';
    case 'failed':
      return '主控轮次执行失败中断，需要确认重试或改为人工介入。';
    case 'captain':
      return '船长主动提请确认或查看。';
    case 'triage':
      if (category === 'high_risk_confirmation') {
        return '涉及高风险或不可逆操作，需经你明确确认后才能继续。';
      }
      if (category === 'option_choice') return '存在未决方案取舍，需要你选定执行方向。';
      if (category === 'blocker') return '当前推进存在阻塞或歧义，需要你提供决策或关键信息。';
      return '事项主控发起了明确确认请求，需要你拍板。';
  }
}

function extractFailedTriggerTaskContext(event: PierEvent, detail?: Detail): string | undefined {
  const messages = detail?.messages;
  if (!messages?.length) return undefined;
  const turnId = event.turnId ?? detail?.turns?.at(-1)?.id;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.provisional || msg.role !== 'user') continue;
    if (turnId && msg.turnId && msg.turnId !== turnId) continue;
    const trimmed = typeof msg.text === 'string' ? msg.text.trim() : '';
    if (!trimmed || /^\s*<pier-/i.test(trimmed)) continue;
    const firstLine =
      trimmed
        .split(/\r?\n/)
        .find((l) => l.trim())
        ?.trim() ?? '';
    const clean = sanitizeProjectionText(firstLine, 140, '');
    if (clean) return clean;
  }
  return undefined;
}

function extractEvidence(
  text: string,
  event: PierEvent,
  detail?: Detail,
  sourceKind?: CaptainDecisionSourceKind,
): string[] {
  const out: string[] = [];
  const pushUnique = (raw: string | undefined) => {
    const clean = sanitizeProjectionText(raw, 200, '');
    if (clean && !out.includes(clean) && out.length < 4) out.push(clean);
  };
  const failureDetail = event.lastFailure?.detail ?? detail?.lastFailure?.detail;
  if (failureDetail) pushUnique(`异常信息：${failureDetail}`);
  if (sourceKind === 'failed' && !text.trim()) {
    const taskCtx = extractFailedTriggerTaskContext(event, detail);
    if (taskCtx) pushUnique(`触发任务：${taskCtx}`);
  }
  for (const app of (detail?.approvals ?? []).filter((a) => !a.outcome).slice(0, 2)) {
    pushUnique(app.description || app.title || '待审批操作');
  }
  for (const pq of (detail?.pendingQuestions ?? []).slice(0, 2)) {
    for (const q of pq.questions.slice(0, 2)) pushUnique(q.title);
  }
  for (const line of stripPoliteClosingQuestions(text).split(/\r?\n/)) {
    if (out.length >= 4) break;
    if (line.trim()) pushUnique(line.trim());
  }
  return out;
}

function resolveDecisionOptions(
  sourceKind: CaptainDecisionSourceKind,
  analysis: TurnDiscourseAnalysis,
  detail?: Detail,
): CaptainDecisionOption[] {
  if (sourceKind === 'captain') {
    return [];
  }
  if (sourceKind === 'approval') {
    return [
      {
        id: 'approve',
        label: '批准执行',
        effect: '放行当前待审批操作并继续推进',
        recommended: true,
      },
      { id: 'reject', label: '拒绝并暂缓', effect: '阻止该操作并要求调整方案' },
    ];
  }
  if (sourceKind === 'input') {
    const qOpts = detail?.pendingQuestions?.[0]?.questions?.[0]?.options;
    if (qOpts?.length) {
      return qOpts.slice(0, 4).map((opt, idx) => ({
        id: opt.value || `option-${idx + 1}`,
        label: sanitizeProjectionText(opt.label, 80, `选项 ${idx + 1}`),
        ...(opt.description && { effect: sanitizeProjectionText(opt.description, 120, '') }),
        ...(idx === 0 && { recommended: true }),
      }));
    }
  }
  if (sourceKind === 'failed') {
    return [
      {
        id: 'retry',
        label: '重试并排查根因',
        effect: '让主控重新尝试并定位报错原因',
        recommended: true,
      },
      { id: 'pause', label: '先暂停，稍后人工介入', effect: '停止自动重试，等待人工查看' },
    ];
  }
  if (analysis.options.length >= 2) return analysis.options;
  return [
    {
      id: 'confirm',
      label: '确认按建议执行',
      effect: '授权主控按当前建议继续推进',
      recommended: true,
    },
    { id: 'hold', label: '暂缓，先不执行', effect: '暂停当前变更，等待进一步说明' },
  ];
}

export function runCaptainTriagePipeline(input: TriagePipelineInput): TriagePipelineOutcome {
  const {
    event,
    captainId,
    matterId,
    matterTitle,
    assistantText,
    detail,
    policies,
    isReplyEcho,
    repliedQuestionFingerprint,
    hasManagedParentLead,
  } = input;

  const analysis = analyzeTurnDiscourse(assistantText);
  const digest = (
    verdict: 'digest' | 'ignore',
    kind: CaptainDigestEntryKind,
    triageReason: string,
    fallbackSummary: string,
    needsLook = false,
    matchedPolicyId?: string,
  ): TriageDigestOutcome => ({
    verdict,
    title: sanitizeProjectionText(matterTitle, 80, '事项进展'),
    summary: sanitizeProjectionText(
      stripPoliteClosingQuestions(assistantText),
      280,
      fallbackSummary,
    ),
    kind,
    needsLook,
    triageReason,
    ...(matchedPolicyId && { matchedPolicyId }),
  });

  // 1. L0 Hard Gate (0-Token, synchronous): approval / input / escalation / fatal failure.
  //    Never suppressed by L1 echo, parent-handoff, or no-actionable-question downgrade gates.
  const l0 = evaluateL0HardGate(event, detail);
  if (l0) {
    const category = inferTurnCategoryFromAnalysis(analysis);
    const failureDetail = sanitizeProjectionText(
      event.lastFailure?.detail ?? detail?.lastFailure?.detail,
      240,
      '',
    );
    const question = extractL0Question(l0.sourceKind, matterTitle, analysis, detail, failureDetail);
    const rawSummary =
      l0.sourceKind === 'failed'
        ? assistantText
          ? failureDetail
            ? `异常信息：${failureDetail}\n${assistantText}`
            : assistantText
          : failureDetail
            ? `「${matterTitle}」本轮执行异常中断：${failureDetail}`
            : question
        : assistantText || question;
    const summary =
      rawSummary.length > MAX_PERSISTED_INBOX_SUMMARY_CHARS
        ? rawSummary.slice(0, MAX_PERSISTED_INBOX_SUMMARY_CHARS - 1) + '…'
        : rawSummary;
    return {
      verdict: 'decision',
      bucket: 'action_needed',
      priority: l0.priority,
      severity: l0.severity,
      sourceKind: l0.sourceKind,
      question,
      whyNeedsUser: buildWhyNeedsUser(l0.sourceKind, category),
      evidence: extractEvidence(assistantText, event, detail, l0.sourceKind),
      options: resolveDecisionOptions(l0.sourceKind, analysis, detail),
      triageReason: l0.triageReason,
      summary,
    };
  }

  const rule = classifyDiscourseAnalysis({ eventType: event.type, analysis });

  // 2. L1 Step 1: Match persisted triage policies first (0 tokens, zero interruption).
  const matchedPolicy = matchTriagePolicy(policies, {
    captainId,
    matterId,
    text: assistantText,
    category: rule.category,
    sourceKind: 'triage',
  });
  if (matchedPolicy && (matchedPolicy.action === 'digest' || matchedPolicy.action === 'ignore')) {
    return digest(
      matchedPolicy.action,
      'filtered',
      `policy:${matchedPolicy.id}`,
      `${matterTitle} 有一条进展更新。`,
      false,
      matchedPolicy.id,
    );
  }

  // 3. L1 Step 2: Reply-echo strict gate (breaks confirmation -> acknowledgment echo loops).
  if (isReplyEcho && matchedPolicy?.action !== 'decision') {
    const sameQuestionEcho =
      Boolean(repliedQuestionFingerprint) &&
      Boolean(analysis.questionFingerprint) &&
      analysis.questionFingerprint === repliedQuestionFingerprint;
    const pureEchoReceipt =
      analysis.speechAct.isAcknowledgmentOrReceipt &&
      !analysis.speechAct.hasUserChoicePrompt &&
      !analysis.speechAct.hasUserConfirmPrompt;
    if (sameQuestionEcho || pureEchoReceipt) {
      return digest(
        'digest',
        'progress',
        'echo_receipt_after_reply',
        `${matterTitle} 已确认回执并继续推进。`,
      );
    }
  }

  // 4. L1 Step 3: Child unilateral handoff to a co-managed parent lead -> silent digest.
  if (
    hasManagedParentLead &&
    matchedPolicy?.action !== 'decision' &&
    analysis.speechAct.isUnilateralParentHandoff &&
    !analysis.speechAct.hasUserChoicePrompt &&
    !analysis.speechAct.hasUserConfirmPrompt
  ) {
    return digest(
      'digest',
      'progress',
      'child_handoff_to_parent',
      `${matterTitle} 已单向汇报父主控。`,
    );
  }

  // 5. L1 Step 4: Deterministic progress/completion/receipt/polite replies -> digest_archive.
  if (rule.verdict !== 'decision' && matchedPolicy?.action !== 'decision') {
    return digest(
      rule.verdict,
      rule.digestKind ?? 'progress',
      rule.reason,
      `${matterTitle} 进展已归档。`,
      Boolean(rule.notableMilestone),
    );
  }

  // 6. L1 Hard Invariant: never surface an L1 decision card without a substantive question
  //    (no `lines[0]` or colon lead-in fallback). Force downgrade to digest instead.
  if (!analysis.extractedQuestion && matchedPolicy?.action !== 'decision') {
    return digest(
      'digest',
      'progress',
      'no_actionable_question_downgraded',
      `${matterTitle} 进展已归档。`,
    );
  }

  // 7. L1 Step 5: Genuine decision candidate -> structured CaptainDecisionCard.
  const severity: CaptainDecisionSeverity =
    rule.category === 'high_risk_confirmation' ? 'urgent' : 'decision';
  const question =
    analysis.extractedQuestion ??
    sanitizeProjectionText(
      `「${matterTitle}」触发了自定义决策策略，请查看原会话确认。`,
      180,
      '请查看原会话确认。',
    );
  const summary =
    assistantText.length > MAX_PERSISTED_INBOX_SUMMARY_CHARS
      ? assistantText.slice(0, MAX_PERSISTED_INBOX_SUMMARY_CHARS - 1) + '…'
      : assistantText || question;

  return {
    verdict: 'decision',
    bucket: 'action_needed',
    priority: severity === 'urgent' ? 'urgent' : 'high',
    severity,
    sourceKind: 'triage',
    question,
    whyNeedsUser: buildWhyNeedsUser('triage', rule.category),
    evidence: extractEvidence(assistantText, event, detail),
    options: resolveDecisionOptions('triage', analysis),
    triageReason: matchedPolicy ? `policy:${matchedPolicy.id}` : rule.reason,
    summary,
  };
}

/**
 * Single source of truth for whether an inbox row counts as an actionable open
 * decision across `/bootstrap`, `/status`, `/projection`, `/inbox`, and the bottom-bar badge.
 * Excludes untriaged legacy rows (`verdict === undefined`), downgraded progress/digest items,
 * and non-actionable legacy buckets (`info` / `filtered`).
 */
export function isActionableOpenDecision(
  item: Pick<CaptainInboxItem, 'state' | 'verdict' | 'bucket'>,
): boolean {
  if (item.state !== 'open') return false;
  if (item.bucket === 'info' || item.bucket === 'filtered') return false;
  return item.verdict === 'decision';
}

export function inboxItemToDecisionCard(item: CaptainInboxItem): CaptainDecisionCard {
  const sourceKind: CaptainDecisionSourceKind = item.sourceKind ?? 'triage';
  const severity: CaptainDecisionSeverity =
    item.severity ??
    (item.priority === 'urgent' ? 'urgent' : item.priority === 'high' ? 'decision' : 'attention');
  const question = sanitizeRichCardText(
    item.question ?? item.summary,
    400,
    `「${item.matterTitle}」需要你的确认。`,
  );
  const fallbackWhy = buildWhyNeedsUser(sourceKind, inferTurnCategory(item.summary));
  const whyNeedsUser =
    sourceKind === 'captain' && !item.whyNeedsUser
      ? ''
      : sanitizeRichCardText(item.whyNeedsUser ?? fallbackWhy, 600, fallbackWhy);
  const rawEvidence =
    sourceKind === 'captain'
      ? (item.evidence ?? [])
      : item.evidence?.length
        ? item.evidence
        : [sanitizeRichCardText(item.summary, 280, '详见原会话上下文。')];
  const evidence = rawEvidence.map((line) => cleanMarkdownPreservingLinks(line)).filter(Boolean);
  const rawOptions =
    sourceKind === 'captain'
      ? (item.options ?? [])
      : item.options?.length
        ? item.options
        : resolveDecisionOptions(sourceKind, analyzeTurnDiscourse(item.summary));
  const options = rawOptions.map((opt) => ({
    ...opt,
    label: cleanMarkdownText(opt.label) || opt.label,
    ...(opt.effect ? { effect: cleanMarkdownText(opt.effect) || opt.effect } : {}),
  }));
  const realSourceTurnId =
    item.sourceTurnId && !item.sourceTurnId.startsWith('captain:') ? item.sourceTurnId : undefined;

  return {
    id: item.id,
    captainId: item.captainId,
    ...(item.matterId && { matterId: item.matterId }),
    ...(item.matterTitle && { matterTitle: item.matterTitle }),
    sessionId: item.sessionId,
    ...(item.sessionTitle && { sessionTitle: item.sessionTitle }),
    ...(realSourceTurnId && { sourceTurnId: realSourceTurnId }),
    ...(item.sourceMessageId && { sourceMessageId: item.sourceMessageId }),
    ...(item.dedupeKey && { dedupeKey: item.dedupeKey }),
    severity,
    sourceKind,
    question,
    whyNeedsUser,
    evidence,
    options,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(item.triageReason && { triageReason: item.triageReason }),
  };
}
