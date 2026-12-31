import type { Detail, PierEvent } from '@ai-pier/core';
import {
  classifyUpstreamTurn,
  inferTurnCategory,
  stripPoliteClosingQuestions,
  type CaptainTurnCategory,
} from './inbox-rules.ts';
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
  CaptainTriageVerdict,
} from './model.ts';
import { cleanMarkdownText } from './markdown-text.ts';
import { sanitizeProjectionText } from './redaction.ts';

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
  sourceKind: Exclude<CaptainDecisionSourceKind, 'triage'>;
  severity: CaptainDecisionSeverity;
  priority: CaptainInboxPriority;
  triageReason: string;
}

export function evaluateL0HardGate(event: PierEvent, detail?: Detail): L0Match | undefined {
  const activityState = event.activity?.state ?? detail?.session?.activity?.state;
  const unresolvedApprovals = detail?.approvals?.filter((a) => !a.outcome) ?? [];

  if (
    event.type === 'approval.requested' ||
    activityState === 'waiting-approval' ||
    unresolvedApprovals.length > 0
  ) {
    return {
      sourceKind: 'approval',
      severity: 'urgent',
      priority: 'urgent',
      triageReason: 'l0_waiting_approval',
    };
  }

  if (
    activityState === 'waiting-input' ||
    (detail?.pendingQuestions && detail.pendingQuestions.length > 0)
  ) {
    return {
      sourceKind: 'input',
      severity: 'urgent',
      priority: 'urgent',
      triageReason: 'l0_waiting_input',
    };
  }

  if (isEscalationEventType(event.type)) {
    return {
      sourceKind: 'escalation',
      severity: 'urgent',
      priority: 'urgent',
      triageReason: 'l0_matter_escalated',
    };
  }

  if (event.type === 'turn.failed' || event.type === 'session.failed') {
    return {
      sourceKind: 'failed',
      severity: 'urgent',
      priority: 'urgent',
      triageReason: 'l0_turn_failed',
    };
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
  const matched = policies.filter((p) =>
    policyMatches(p, {
      captainId: ctx.captainId,
      matterId: ctx.matterId,
      textLower,
      category: ctx.category,
      sourceKind: ctx.sourceKind,
    }),
  );
  if (!matched.length) return undefined;

  const rank = (p: CaptainTriagePolicy): number => {
    if (p.patternKind === 'matter') return 3;
    if (p.matterId) return 2;
    return 1;
  };
  matched.sort((a, b) => {
    const diff = rank(b) - rank(a);
    if (diff !== 0) return diff;
    return b.createdAt.localeCompare(a.createdAt);
  });
  return matched[0];
}

function extractQuestion(
  sourceKind: CaptainDecisionSourceKind,
  matterTitle: string,
  text: string,
  detail?: Detail,
): string {
  if (sourceKind === 'approval') {
    const approval = detail?.approvals?.find((a) => !a.outcome) ?? detail?.approvals?.[0];
    const approvalDesc =
      approval && approval.title.trim()
        ? approval.title.trim()
        : approval && approval.description.trim()
          ? approval.description.trim()
          : '';
    if (approvalDesc) {
      return sanitizeProjectionText(
        `是否批准「${matterTitle}」执行：${approvalDesc}`,
        180,
        `「${matterTitle}」等待你的审批确认。`,
      );
    }
    return sanitizeProjectionText(
      `「${matterTitle}」正在等待你的审批确认。`,
      180,
      '任务正在等待审批确认。',
    );
  }

  if (sourceKind === 'input') {
    const q = detail?.pendingQuestions?.[0]?.questions?.[0];
    const qText = q && q.title.trim() ? q.title.trim() : '';
    if (qText) {
      return sanitizeProjectionText(qText, 180, `「${matterTitle}」需要你的输入才能继续。`);
    }
  }

  const core = stripPoliteClosingQuestions(text);
  const lines = core
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(Boolean);

  const decisionLine =
    lines.find((line) => /[？?]$/.test(line)) ??
    lines.find((line) =>
      /请确认|请拍板|请决定|是否|方案|选项|confirm|approve|choose|option|blocked/i.test(line),
    ) ??
    lines[0];

  if (decisionLine) {
    return sanitizeProjectionText(decisionLine, 180, `「${matterTitle}」需要你的确认。`);
  }

  if (sourceKind === 'failed') {
    return sanitizeProjectionText(
      `「${matterTitle}」执行异常中断，需要确认下一步处理方式。`,
      180,
      '任务执行异常中断，需要确认下一步处理方式。',
    );
  }
  if (sourceKind === 'escalation') {
    return sanitizeProjectionText(
      `「${matterTitle}」已上报待拍板事项，请确认处理方向。`,
      180,
      '事项已上报，需要你的确认。',
    );
  }
  return sanitizeProjectionText(`「${matterTitle}」需要你的确认。`, 180, '需要你的确认。');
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
    case 'triage':
      if (category === 'high_risk_confirmation') {
        return '涉及高风险或不可逆操作，需经你明确确认后才能继续。';
      }
      if (category === 'option_choice') {
        return '存在未决方案取舍，需要你选定执行方向。';
      }
      if (category === 'blocker') {
        return '当前推进存在阻塞或歧义，需要你提供决策或关键信息。';
      }
      return '事项主控发起了明确确认请求，需要你拍板。';
  }
}

function extractEvidence(text: string, event: PierEvent, detail?: Detail): string[] {
  const out: string[] = [];
  const pushUnique = (raw: string | undefined) => {
    const clean = sanitizeProjectionText(raw, 200, '');
    if (clean && !out.includes(clean) && out.length < 4) {
      out.push(clean);
    }
  };

  const failureDetail = event.lastFailure?.detail ?? detail?.lastFailure?.detail;
  if (failureDetail) {
    pushUnique(`异常信息：${failureDetail}`);
  }
  if (detail?.approvals?.length) {
    for (const app of detail.approvals.filter((a) => !a.outcome).slice(0, 2)) {
      pushUnique(app.description || app.title || '待审批操作');
    }
  }
  if (detail?.pendingQuestions?.length) {
    for (const pq of detail.pendingQuestions.slice(0, 2)) {
      for (const q of pq.questions.slice(0, 2)) {
        pushUnique(q.title);
      }
    }
  }

  const lines = stripPoliteClosingQuestions(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (out.length >= 4) break;
    pushUnique(line);
  }
  return out;
}

function extractDecisionOptions(
  sourceKind: CaptainDecisionSourceKind,
  text: string,
  detail?: Detail,
): CaptainDecisionOption[] {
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
    if (qOpts && qOpts.length > 0) {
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

  const extracted: CaptainDecisionOption[] = [];
  const seenLabels = new Set<string>();
  const optionLineRe =
    /^\s*(?:[-*•]\s*)?(?:(方案|选项)\s*([A-Z1-9])|(?:Option)\s*([A-Z1-9]))\s*[:：\-—]?\s*(.*)$/i;
  for (const rawLine of text.split(/\r?\n/)) {
    const match = optionLineRe.exec(rawLine);
    if (!match) continue;
    const key = (match[2] ?? match[3] ?? '').toUpperCase();
    const desc = sanitizeProjectionText(match[4], 64, '');
    const prefix = match[1] ? `${match[1]} ${key}` : `Option ${key}`;
    const label = desc ? `${prefix}：${desc}` : prefix;
    if (seenLabels.has(prefix)) continue;
    seenLabels.add(prefix);
    extracted.push({
      id: `option-${key.toLowerCase()}`,
      label,
      ...(extracted.length === 0 && { recommended: true }),
    });
    if (extracted.length >= 4) break;
  }

  if (extracted.length >= 2) {
    return extracted;
  }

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
  const { event, captainId, matterId, matterTitle, assistantText, detail, policies } = input;

  // 1. L0 Hard Gate (0-Token, synchronous): approval / input / escalation / fatal failure.
  const l0 = evaluateL0HardGate(event, detail);
  if (l0) {
    const category = inferTurnCategory(assistantText);
    const question = extractQuestion(l0.sourceKind, matterTitle, assistantText, detail);
    const whyNeedsUser = buildWhyNeedsUser(l0.sourceKind, category);
    const evidence = extractEvidence(assistantText, event, detail);
    const options = extractDecisionOptions(l0.sourceKind, assistantText, detail);
    const summary =
      assistantText.length > 2000 ? assistantText.slice(0, 1999) + '…' : assistantText || question;
    return {
      verdict: 'decision',
      bucket: 'action_needed',
      priority: l0.priority,
      severity: l0.severity,
      sourceKind: l0.sourceKind,
      question,
      whyNeedsUser,
      evidence,
      options,
      triageReason: l0.triageReason,
      summary,
    };
  }

  const rule = classifyUpstreamTurn({ eventType: event.type, text: assistantText });

  // 2. L1 Step 1: Match persisted triage policies first (0 tokens, zero interruption).
  const matchedPolicy = matchTriagePolicy(policies, {
    captainId,
    matterId,
    text: assistantText,
    category: rule.category,
    sourceKind: 'triage',
  });

  if (matchedPolicy && (matchedPolicy.action === 'digest' || matchedPolicy.action === 'ignore')) {
    const cleanSummary = sanitizeProjectionText(
      stripPoliteClosingQuestions(assistantText),
      280,
      `${matterTitle} 有一条进展更新。`,
    );
    return {
      verdict: matchedPolicy.action,
      title: sanitizeProjectionText(matterTitle, 80, '事项进展'),
      summary: cleanSummary,
      kind: 'filtered',
      needsLook: false,
      triageReason: `policy:${matchedPolicy.id}`,
      matchedPolicyId: matchedPolicy.id,
    };
  }

  // 3. L1 Step 2: Deterministic progress/completion/polite replies -> digest_archive.
  if (rule.verdict !== 'decision' && matchedPolicy?.action !== 'decision') {
    const cleanSummary = sanitizeProjectionText(
      stripPoliteClosingQuestions(assistantText),
      280,
      `${matterTitle} 进展已归档。`,
    );
    return {
      verdict: rule.verdict,
      title: sanitizeProjectionText(matterTitle, 80, '事项进展'),
      summary: cleanSummary,
      kind: rule.digestKind ?? 'progress',
      needsLook: Boolean(rule.notableMilestone),
      triageReason: rule.reason,
    };
  }

  // 4. L1 Step 3: Genuine decision candidate -> structured CaptainDecisionCard.
  const severity: CaptainDecisionSeverity =
    rule.category === 'high_risk_confirmation' ? 'urgent' : 'decision';
  const question = extractQuestion('triage', matterTitle, assistantText, detail);
  const whyNeedsUser = buildWhyNeedsUser('triage', rule.category);
  const evidence = extractEvidence(assistantText, event, detail);
  const options = extractDecisionOptions('triage', assistantText);
  const summary =
    assistantText.length > 2000 ? assistantText.slice(0, 1999) + '…' : assistantText || question;

  return {
    verdict: 'decision',
    bucket: 'action_needed',
    priority: severity === 'urgent' ? 'urgent' : 'high',
    severity,
    sourceKind: 'triage',
    question,
    whyNeedsUser,
    evidence,
    options,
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
  const question = sanitizeProjectionText(
    item.question ?? item.summary,
    180,
    `「${item.matterTitle}」需要你的确认。`,
  );
  const whyNeedsUser = sanitizeProjectionText(
    item.whyNeedsUser ?? buildWhyNeedsUser(sourceKind, inferTurnCategory(item.summary)),
    180,
    buildWhyNeedsUser(sourceKind, inferTurnCategory(item.summary)),
  );
  const rawEvidence =
    item.evidence && item.evidence.length > 0
      ? item.evidence
      : [sanitizeProjectionText(item.summary, 200, '详见原会话上下文。')];
  const evidence = rawEvidence
    .map((line) => cleanMarkdownText(line))
    .filter((line) => line.length > 0);
  const rawOptions =
    item.options && item.options.length > 0
      ? item.options
      : extractDecisionOptions(sourceKind, item.summary);
  const options = rawOptions.map((opt) => ({
    ...opt,
    label: cleanMarkdownText(opt.label) || opt.label,
    ...(opt.effect ? { effect: cleanMarkdownText(opt.effect) || opt.effect } : {}),
  }));

  return {
    id: item.id,
    captainId: item.captainId,
    ...(item.matterId && { matterId: item.matterId }),
    ...(item.matterTitle && { matterTitle: item.matterTitle }),
    sessionId: item.sessionId,
    ...(item.sessionTitle && { sessionTitle: item.sessionTitle }),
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
